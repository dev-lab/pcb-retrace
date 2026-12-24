/*
 * Copyright (c) 2025-2026 Taras Greben
 * SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial-pcb-retrace
 * See LICENSE file for details.
 */

/*
 * sync-core.js - Device synchronisation engine (no network, no IndexedDB, no UI).
 *
 * The engine talks to two abstract objects:
 *
 *  target  (a remote folder; Nextcloud/WebDAV, S3, ... implement it; all paths are relative to the sync root)
 *    get(path)                         -> { bytes:Uint8Array, etag } | null            (null = not found)
 *    put(path, bytes, {ifMatch, ifNoneMatch, wantMtime}) -> { etag, mtime }            (throws SyncError 'precondition';
 *                                         mtime = the server's time of the write, only when wantMtime)
 *    putLarge(path, bytes)             -> create-only upload of a big object, chunked if the server needs it
 *                                         (throws SyncError 'precondition' if it exists)
 *    list(dir)                         -> [name]                                       ([] if the folder is missing)
 *    mkdirs(dir)
 *    ping()                            -> true if a tiny request works (used to tell "proxy blocked" from "offline")
 *
 *  store   (the local database)
 *    readLocal(deviceId)               -> snapshot, read in ONE consistent transaction:
 *                                         { device:{id,name,mtime}, boards:{ [id]:{ id, name, sets:{...}, deps:{} } } }
 *    readImage(imageId)                -> Uint8Array
 *    getBase(deviceId) / setBase(deviceId, base)
 *    apply({deviceId, device, boards, images, staged, base, log})
 *                                      -> { ok:true } | { ok:false }  (ok:false = a board changed locally since planning)
 *                                         Must be ONE transaction. Inside it the store re-reads every board listed in
 *                                         payload.boards and compares sync-core's digest with `expect`.
 *    stageImage(sha, bytes)            (optional) stage downloaded photos in IndexedDB instead of RAM
 *    appendLog(deviceId, entries)      (optional) record conflicts that apply() did not see (the local side won)
 *
 * Data model. A board is a set of record maps keyed by id:
 *    sets.meta (one record, id 'meta'), components, nets, overlaps, schemas, schemaComponents, images
 * Image records are { id, name, sha, size, mime }; the bytes live outside the records (images/<sha>.<ext>).
 * Records carry `mtime` (server-corrected ms). mtime and viewport state are NOT part of a record's hash.
 *
 * Merge: per record, three-way against `base` (the record hashes at the last successful sync).
 *   changed on one side only -> that side; changed on both -> newest mtime wins (ties by hash, so every client agrees);
 *   edited on one side, deleted on the other -> the edit wins. Losers are returned in the log.
 *
 * Remote layout:   <deviceId>/manifest.json   the only mutable file, replaced with If-Match (compare-and-swap)
 *                  <deviceId>/boards/<sha256-of-bundle>.json     immutable
 *                  <deviceId>/images/<sha256-of-bytes>.<ext>     immutable, original bytes
 */
(function (root) {
	'use strict';

	const FORMAT = 1;
	const SETS = ['meta', 'components', 'nets', 'overlaps', 'schemas', 'schemaComponents', 'images'];
	const VOLATILE = { '*': ['mtime', 'lastModified'], schemas: ['viewportZoom', 'viewportX', 'viewportY', 'viewportSet', 'created'] };
	const EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
	const enc = new TextEncoder(), dec = new TextDecoder();

	// kinds: precondition (412/423: re-read and retry), auth, network, offline, proxy (upload blocked by a proxy: needs
	// attention, retrying will not help), quota, server, corrupt (remote data fails verification), cancelled
	class SyncError extends Error {
		constructor(kind, message, extra) { super(message || kind); this.name = 'SyncError'; this.kind = kind; Object.assign(this, extra || {}); }
	}

	// For target implementations: HTTP status -> SyncError kind.
	function classifyStatus(status) {
		if (status === 412 || status === 423) return 'precondition';
		if (status === 401 || status === 403) return 'auth';
		if (status === 413) return 'proxy';
		if (status === 507) return 'quota';
		return 'server';
	}

	// ── canonical form and hashes ──────────────────────────────────────
	function canon(v) {
		if (v === null || typeof v !== 'object') return JSON.stringify(v === undefined ? null : v);
		if (Array.isArray(v)) return '[' + v.map(canon).join(',') + ']';
		return '{' + Object.keys(v).filter(k => v[k] !== undefined).sort().map(k => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}';
	}
	async function sha256hex(data) {
		const buf = typeof data === 'string' ? enc.encode(data) : data;
		const d = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', buf));
		let s = '';
		for (const b of d) s += b.toString(16).padStart(2, '0');
		return s;
	}
	function strip(rec, set) {
		const drop = new Set([...VOLATILE['*'], ...(VOLATILE[set] || [])]);
		const o = {};
		for (const k of Object.keys(rec)) if (!drop.has(k)) o[k] = rec[k];
		return o;
	}
	const recHash = (rec, set, sha) => sha(canon(strip(rec, set)));

	// Canonical text of everything that counts as board content. Synchronous on purpose: an IndexedDB transaction cannot
	// wait for crypto, so the store compares fingerprints (not digests) inside its apply transaction.
	function fingerprint(board) {
		const o = {};
		for (const s of SETS) {
			const m = (board.sets && board.sets[s]) || {};
			o[s] = {};
			for (const id of Object.keys(m)) o[s][id] = strip(m[id], s);
		}
		return canon(o);
	}

	// -> { hashes:{set:{id:hash}}, digest }   (symbol dependencies travel with the board but are not part of the digest)
	async function hashBoard(board, sha = sha256hex) {
		const hashes = {};
		for (const s of SETS) {
			const m = (board.sets && board.sets[s]) || {};
			hashes[s] = {};
			for (const id of Object.keys(m).sort()) hashes[s][id] = await recHash(m[id], s, sha);
		}
		return { hashes, digest: await sha(canon(hashes)) };
	}

	// ── merge ──────────────────────────────────────────────────────────
	const mtimeOf = r => Number(r.mtime ?? r.lastModified ?? r.created ?? 0) || 0;
	function newerSide(l, r, hl, hr) {
		const a = mtimeOf(l), b = mtimeOf(r);
		if (a !== b) return a > b ? 'local' : 'remote';
		return hl > hr ? 'local' : 'remote';   // same on every client
	}

	// Field-level three-way merge of one record (BOM rows, nets, layout). Arrays of objects with ids (net nodes) are merged
	// element by element: nodes added in two browsers both survive. A field changed differently on both sides goes to the
	// newer record, and only then is a conflict reported.
	const FIELD_SETS = ['components', 'nets', 'schemaComponents'];
	const recsOf = sets => (sets ? Object.fromEntries(FIELD_SETS.map(s => [s, sets[s] || {}])) : undefined);
	const isIdArr = v => Array.isArray(v) && v.every(x => x && typeof x === 'object' && typeof x.id === 'string');
	function merge3(base, l, r, lNewer) {
		let conflict = false;
		const eq = (a, b) => canon(a) === canon(b), plain = v => v && typeof v === 'object' && !Array.isArray(v);
		const val = (b, x, y) => {
			if (eq(x, y)) return x;
			if (eq(x, b)) return y;
			if (eq(y, b)) return x;
			if (isIdArr(x) && isIdArr(y) && (b === undefined || isIdArr(b))) return arr(b || [], x, y);
			if (plain(x) && plain(y)) return obj(plain(b) ? b : {}, x, y);
			conflict = true;
			return lNewer ? x : y;
		};
		const obj = (b, x, y) => {
			const o = {};
			for (const k of new Set([...Object.keys(x), ...Object.keys(y)])) {
				if (k === 'mtime' || k === 'lastModified') continue;
				const v = val(b[k], x[k], y[k]);
				if (v !== undefined) o[k] = v;
			}
			return o;
		};
		const arr = (b, x, y) => {
			const bm = new Map(b.map(e => [e.id, e])), xm = new Map(x.map(e => [e.id, e])), ym = new Map(y.map(e => [e.id, e])), out = [], seen = new Set();
			for (const e of lNewer ? [...x, ...y] : [...y, ...x]) {
				if (seen.has(e.id)) continue;
				seen.add(e.id);
				const be = bm.get(e.id), ex = xm.get(e.id), ey = ym.get(e.id);
				if (ex && ey) out.push(be ? obj(be, ex, ey) : (lNewer ? ex : ey));
				else if (!be || !eq(e, be)) out.push(e);   // added here, or edited here while the other side deleted it
			}
			return out;
		};
		const rec = obj(base, l, r);
		rec.mtime = Math.max(mtimeOf(l), mtimeOf(r));
		return { rec, conflict };
	}

	function mergeSet(set, B, L, R, hL, hR, log, BR) {
		const out = {};
		const ids = new Set([...Object.keys(L), ...Object.keys(R), ...Object.keys(B)]);
		for (const id of ids) {
			const l = L[id], r = R[id];
			const a = hL[id] ?? null, b = hR[id] ?? null, o = B[id] ?? null;
			if (a === b) { if (l) out[id] = l; continue; }      // already equal (or deleted on both)
			if (a === o) { if (r) out[id] = r; continue; }      // only remote changed (a missing r is a remote delete)
			if (b === o) { if (l) out[id] = l; continue; }      // only local changed
			if (l && r) {                                       // both changed
				const w = newerSide(l, r, a, b), bx = BR && BR[id];
				if (bx && FIELD_SETS.includes(set)) {
					const m = merge3(bx, l, r, w === 'local');
					out[id] = m.rec;
					if (m.conflict) log.push({ kind: 'newest-wins', set, id, winner: w, lost: w === 'local' ? r : l });
				} else {
					out[id] = w === 'local' ? l : r;
					log.push({ kind: 'newest-wins', set, id, winner: w, lost: w === 'local' ? r : l });
				}
			} else {                                            // edited on one side, deleted on the other
				out[id] = l || r;
				log.push({ kind: 'edit-beats-delete', set, id, winner: l ? 'local' : 'remote' });
			}
		}
		return out;
	}

	// Sets that must be merged as ONE unit. None at the moment: with a shared history every set merges record by record,
	// so edits to different components, nets or positions made in two browsers all survive. Two copies WITHOUT a shared
	// history are never mixed at all (see 'first-link').
	const GROUP = [];
	const newerBoard = (L, R, names) => {
		const t = b => Math.max(0, ...names.flatMap(s => Object.values(b.sets[s] || {}).map(mtimeOf)));
		return t(L) !== t(R) ? (t(L) > t(R) ? 'local' : 'remote') : (L.digest > R.digest ? 'local' : 'remote');
	};

	function mergeBoard(id, bl, L, R, log) {
		const sets = {};
		const differs = (a, b) => GROUP.some(s => canon(a[s] || {}) !== canon(b[s] || {}));
		const lCh = differs(L.hashes, bl.hashes), rCh = differs(R.hashes, bl.hashes);
		let side = lCh ? 'local' : 'remote';
		if (lCh && rCh && differs(L.hashes, R.hashes)) {
			side = newerBoard(L, R, GROUP);
			log.push({ board: id, kind: 'newest-wins', set: 'schematic', id, winner: side });
		}
		for (const s of GROUP) sets[s] = (side === 'local' ? L : R).sets[s] || {};
		for (const s of SETS.filter(x => !GROUP.includes(x))) {
			sets[s] = mergeSet(s, (bl && bl.hashes[s]) || {}, L.sets[s] || {}, R.sets[s] || {}, L.hashes[s], R.hashes[s],
				{ push: e => log.push({ board: id, ...e }) }, (bl && bl.recs && bl.recs[s]) || null);
		}
		const name = (sets.meta.meta && sets.meta.meta.name) || L.name;
		return { id, name, sets, deps: { ...(R.deps || {}), ...(L.deps || {}) } };
	}

	// ── planning ───────────────────────────────────────────────────────
	// local / remote boards carry { hashes, digest }. Remote boards that did not change since `base` are not downloaded.
	async function planMerge({ base, local, remote, loadRemoteBoard, sha = sha256hex, prefer }) {
		const log = [], boards = {};
		const bB = (base && base.boards) || {};
		const rEntries = {};
		((remote && remote.boards) || []).forEach(e => { rEntries[e.id] = e; });
		const ids = new Set([...Object.keys(local.boards), ...Object.keys(rEntries), ...Object.keys(bB)]);
		const remoteState = {};   // board id -> { digest, hashes, bundle } as it is on the remote now

		for (const id of ids) {
			const L = local.boards[id] || null, re = rEntries[id] || null, bl = bB[id] || null;
			if (!L && !re) continue;
			const rCh = !!re && (!bl || re.digest !== bl.digest);
			let R = null;
			if (re) {
				R = rCh ? await loadRemoteBoard(re) : { id, digest: re.digest, hashes: bl.hashes };
				remoteState[id] = { digest: re.digest, hashes: R.hashes, bundle: re.bundle, recs: R.sets ? recsOf(R.sets) : bl && bl.recs };
			}
			let result, kind;
			if (L && R) {
				if (L.digest === R.digest) { result = L; kind = 'same'; }
				else if (!rCh) { result = L; kind = 'local'; }
				else if (bl && L.digest === bl.digest) { result = R; kind = 'remote'; }
				else if (!bl) {   // two copies with no common history: take one whole, never mix them
					const side = prefer || newerBoard(L, R, ['components', 'nets', 'images', 'schemaComponents']);
					result = side === 'local' ? L : R; kind = 'first-link';
					log.push({ board: id, kind, set: 'board', id, winner: side });
				}
				else {
					const entries = [];
					result = mergeBoard(id, bl, L, R, { push: e => entries.push(e) });
					entries.forEach(e => log.push({ board: id, ...e }));
					Object.assign(result, await hashBoard(result, sha));
					kind = 'merge';
				}
			} else if (L && !R) {
				if (bl && L.digest === bl.digest) { result = null; kind = 'deleted-remotely'; }
				else { result = L; kind = bl ? 'edit-beats-delete' : 'local-new'; if (bl) log.push({ board: id, kind: 'edit-beats-delete', set: 'board', id, winner: 'local' }); }
			} else {
				if (bl && R.digest === bl.digest) { result = null; kind = 'deleted-locally'; }
				else { result = R; kind = bl ? 'edit-beats-delete' : 'remote-new'; if (bl) log.push({ board: id, kind: 'edit-beats-delete', set: 'board', id, winner: 'remote' }); }
			}
			boards[id] = {
				kind, result, local: L, remote: re,
				applyLocal: result ? (!L || result.digest !== L.digest) : !!L,
				pushRemote: result ? (!re || result.digest !== re.digest) : !!re,
			};
		}

		// device name: three-way on the string
		const ln = local.device && local.device.name, rn = remote && remote.device && remote.device.name, bn = base && base.deviceName;
		let dev;
		if (!remote) dev = { name: ln, applyLocal: false, pushRemote: true };
		else if (ln === rn) dev = { name: ln, applyLocal: false, pushRemote: false };
		else if (ln === bn) dev = { name: rn, applyLocal: true, pushRemote: false };
		else if (rn === bn) dev = { name: ln, applyLocal: false, pushRemote: true };
		else {
			const lm = (local.device && local.device.mtime) || 0, rm = (remote.device && remote.device.mtime) || 0;
			const local_wins = lm !== rm ? lm > rm : String(ln) > String(rn);
			dev = local_wins ? { name: ln, applyLocal: false, pushRemote: true } : { name: rn, applyLocal: true, pushRemote: false };
		}
		dev.mtime = Math.max((local.device && local.device.mtime) || 0, (remote && remote.device && remote.device.mtime) || 0);

		const list = Object.values(boards);
		return {
			boards, device: dev, log,
			needsApply: dev.applyLocal || list.some(b => b.applyLocal),
			needsPush: dev.pushRemote || list.some(b => b.pushRemote),
			baseAfterApply: { rev: remote ? remote.rev : 0, deviceName: remote ? rn : null, boards: remoteState },
		};
	}

	function baseAfterPush(plan, rev, bundles) {
		const boards = {};
		for (const [id, p] of Object.entries(plan.boards)) {
			if (!p.result) continue;
			boards[id] = { digest: p.result.digest, hashes: p.result.hashes, bundle: bundles[id], recs: recsOf(p.result.sets) };
		}
		return { rev, deviceName: plan.device.name, boards };
	}

	// ── helpers ────────────────────────────────────────────────────────
	class SyncClock {
		constructor(now = () => Date.now()) { this.nowFn = now; this.samples = []; this.offset = 0; }
		// serverMs: a server timestamp taken right after a response (getlastmodified has 1 s resolution)
		observe(serverMs) {
			if (!isFinite(serverMs)) return;
			this.samples.push(serverMs - this.nowFn());
			if (this.samples.length > 5) this.samples.shift();
			const s = [...this.samples].sort((a, b) => a - b);
			this.offset = s[s.length >> 1];
		}
		now() { return this.nowFn() + this.offset; }
	}

	const chains = new Map();
	function withLock(key, fn) {
		if (root.navigator && root.navigator.locks) return root.navigator.locks.request(key, fn);
		const run = (chains.get(key) || Promise.resolve()).then(() => fn());
		chains.set(key, run.catch(() => {}));
		return run;
	}

	async function pool(items, limit, fn) {
		let i = 0, failed = null;
		const worker = async () => {
			while (!failed && i < items.length) {
				const item = items[i++];
				try { await fn(item); } catch (e) { failed = failed || e; }
			}
		};
		await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
		if (failed) throw failed;
	}

	const imgPath = (dir, rec) => `${dir}/images/${rec.sha}.${EXT[rec.mime] || 'bin'}`;
	const publicBoard = b => ({ id: b.id, name: b.name, sets: b.sets, deps: b.deps || {} });

	// ── engine ─────────────────────────────────────────────────────────
	class SyncEngine {
		constructor(o) {
			this.target = o.target; this.store = o.store;
			this.clientId = o.clientId || 'client';
			this.sha = o.sha || sha256hex;
			this.clock = o.clock || new SyncClock();
			this.sleep = o.sleep || (ms => new Promise(r => setTimeout(r, ms)));
			this.chunkThreshold = o.chunkThreshold ?? 700 * 1024;
			this.maxAttempts = o.maxAttempts || 6;
			this.concurrency = o.concurrency || 3;
			this.validate = o.validate || null;   // throws on unsafe remote data (assertSafeIds / assertSafeNames)
			this.onEvent = o.onEvent || (() => {});
			this.lockKey = o.lockKey || 'pcb-sync:';   // Web Locks name prefix (tests give every fake client its own)
		}

		// Serialised per device (across tabs when Web Locks exist).
		sync(deviceId, opts) { return withLock(this.lockKey + deviceId, () => this._sync(deviceId, opts || {})); }

		async _sync(deviceId, opts) {
			for (let attempt = 0; attempt < this.maxAttempts; attempt++) {
				const r = await this._once(deviceId, opts);
				if (!r.retry) return r;
				this.onEvent({ type: 'retry', reason: r.retry, attempt });
				await this.sleep(Math.round(100 * Math.pow(2, attempt) * (0.5 + Math.random())));
			}
			throw new SyncError('precondition', 'The remote changed too often during this sync. Try again shortly.');
		}

		async _prepare(snap) {
			const boards = {};
			for (const [id, b] of Object.entries(snap.boards)) boards[id] = { ...publicBoard(b), ...(await hashBoard(b, this.sha)) };
			return { device: snap.device, boards };
		}

		async _loadBundle(dir, entry) {
			const g = await this.target.get(`${dir}/boards/${entry.bundle}.json`);
			if (!g) throw new SyncError('corrupt', `Remote board data ${entry.bundle.slice(0, 8)} is missing`);
			const text = dec.decode(g.bytes);
			if ((await this.sha(text)) !== entry.bundle) throw new SyncError('corrupt', 'Remote board data fails its checksum');
			const j = JSON.parse(text);
			if (this.validate) { try { this.validate(j); } catch (e) { throw new SyncError('corrupt', 'Data on the server was refused: ' + e.message); } }
			const board = { id: j.boardId, name: j.name, sets: j.sets, deps: j.deps || {} };
			const h = await hashBoard(board, this.sha);
			if (h.digest !== entry.digest) throw new SyncError('corrupt', 'Remote board data does not match the manifest');
			return { ...board, ...h };
		}

		_summary(plan) {
			const kinds = {};
			for (const p of Object.values(plan.boards)) kinds[p.kind] = (kinds[p.kind] || 0) + 1;
			return {
				pull: Object.values(plan.boards).filter(b => b.applyLocal).length + (plan.device.applyLocal ? 1 : 0),
				push: Object.values(plan.boards).filter(b => b.pushRemote).length + (plan.device.pushRemote ? 1 : 0),
				kinds, conflicts: plan.log,
			};
		}

		async _once(deviceId, opts) {
			const dir = deviceId, mp = `${dir}/manifest.json`;
			const got = await this.target.get(mp);
			let remote = null;
			if (got) {
				try { remote = JSON.parse(dec.decode(got.bytes)); } catch (e) { throw new SyncError('corrupt', 'manifest.json is not valid JSON'); }
				if (remote.format !== FORMAT) throw new SyncError('corrupt', 'This sync folder was written by a newer version of the app');
			}
			const local = await this._prepare(await this.store.readLocal(deviceId));
			// Never push what the other browsers would refuse to read.
			if (this.validate) for (const b of Object.values(local.boards)) {
				try { this.validate(b); } catch (e) { throw new SyncError('invalid', `This device cannot be synced yet: ${e.message}. Fix it here, then sync again.`); }
			}
			let base = await this.store.getBase(deviceId);
			// an empty or older remote is not "everything was deleted": forget the history and merge afresh
			if (base && (!remote || remote.rev < base.rev)) base = null;
			const plan = await planMerge({ base, local, remote, loadRemoteBoard: e => this._loadBundle(dir, e), sha: this.sha, prefer: opts.prefer });
			if (opts.dryRun) return { action: 'preview', ...this._summary(plan) };

			// 1. bring the remote state into the local database (one transaction)
			if (plan.needsApply) {
				const fetched = await this._fetchImages(dir, plan, local);
				const boards = {};
				for (const [id, p] of Object.entries(plan.boards)) {
					if (p.applyLocal) boards[id] = { board: p.result ? publicBoard(p.result) : null, expect: p.local ? p.local.digest : null };
				}
				const res = await this.store.apply({
					deviceId, device: { name: plan.device.name, mtime: plan.device.mtime }, boards,
					images: fetched.images, staged: fetched.staged, base: plan.baseAfterApply, log: plan.log,
				});
				if (!res.ok) return { retry: 'local-changed' };   // the user edited something meanwhile: plan again
			} else if (!plan.needsPush && canon(base) !== canon(plan.baseAfterApply)) {
				await this.store.setBase(deviceId, plan.baseAfterApply);   // nothing to do except remember "in sync with rev N"
			}
			if (!plan.needsPush) return { action: plan.needsApply ? 'pulled' : 'none', rev: remote ? remote.rev : 0, ...this._summary(plan) };

			// 2. upload what the remote lacks, then swap the manifest
			if (!remote) { await this.target.mkdirs(`${dir}/boards`); await this.target.mkdirs(`${dir}/images`); }
			const entries = [], bundles = {};
			const wantImages = new Map();
			for (const [id, p] of Object.entries(plan.boards)) {
				if (!p.result) continue;
				if (p.pushRemote) {
					const text = canon({ format: FORMAT, boardId: id, name: p.result.name, sets: p.result.sets, deps: p.result.deps || {} });
					const hash = await this.sha(text);
					bundles[id] = hash;
					await this._putObject(`${dir}/boards/${hash}.json`, enc.encode(text));
					entries.push({ id, name: p.result.name, digest: p.result.digest, bundle: hash });
					for (const r of Object.values(p.result.sets.images || {})) wantImages.set(r.sha, r);
				} else {
					bundles[id] = p.remote.bundle;
					entries.push(p.remote);
				}
			}
			if (wantImages.size) {
				const have = new Set((await this.target.list(`${dir}/images`)).map(n => n.split('.')[0]));
				const missing = [...wantImages.values()].filter(r => !have.has(r.sha));
				const idOfSha = new Map();
				for (const p of Object.values(plan.boards)) if (p.result) for (const r of Object.values(p.result.sets.images || {})) idOfSha.set(r.sha, r.id);
				await pool(missing, this.concurrency, async r => this._putObject(imgPath(dir, r), await this.store.readImage(idOfSha.get(r.sha))));
			}
			const rev = (remote ? remote.rev : 0) + 1;
			const manifest = {
				format: FORMAT, app: 'pcb-retrace', rev, parent: remote ? remote.rev : null, clientId: this.clientId, time: this.clock.now(),
				device: { id: deviceId, name: plan.device.name, mtime: plan.device.mtime }, boards: entries,
			};
			const bytes = enc.encode(JSON.stringify(manifest, null, 1));
			let put;
			try {
				put = await this._guard(() => this.target.put(mp, bytes, { ...(got ? { ifMatch: got.etag } : { ifNoneMatch: '*' }), wantMtime: true }), bytes.length);
			} catch (e) {
				if (e.kind === 'precondition') return { retry: 'remote-changed' };   // someone else committed first
				throw e;
			}
			if (put && put.mtime) this.clock.observe(put.mtime);
			await this.store.setBase(deviceId, baseAfterPush(plan, rev, bundles));
			if (rev % 25 === 0) this.gc(deviceId).catch(() => {});   // housekeeping every 25th revision
			// conflicts won by the local side change nothing locally, so apply() never saw them: log them now (after the swap, so a retry cannot log twice)
			if (!plan.needsApply && plan.log.length && this.store.appendLog) await this.store.appendLog(deviceId, plan.log);
			return { action: plan.needsApply ? 'merged' : 'pushed', rev, ...this._summary(plan) };
		}

		// Deletes what no current board refers to (old board bundles, replaced or deleted photos, old manifests) once it is
		// older than minAgeMs. The age protects a client that uploaded objects and has not swapped the manifest yet.
		async gc(deviceId, { minAgeMs = 864e5 } = {}) {
			const dir = deviceId, mp = `${dir}/manifest.json`;
			if (!this.target.listDetailed || !this.target.del) return { deleted: 0, bytes: 0, skipped: 'not supported by this server type' };
			const got = await this.target.get(mp);
			if (!got) return { deleted: 0, bytes: 0 };
			const man = JSON.parse(dec.decode(got.bytes)), bundles = new Set(man.boards.map(b => b.bundle)), images = new Set(), doomed = [];
			for (const e of man.boards) for (const r of Object.values((await this._loadBundle(dir, e)).sets.images || {})) images.add(r.sha);
			const cutoff = this.clock.now() - minAgeMs;
			const scan = async (sub, keep) => {
				for (const f of await this.target.listDetailed(`${dir}/${sub}`))
					if (!f.isDir && f.mtime && f.mtime < cutoff && !keep.has(f.name.split('.')[0])) doomed.push({ path: `${dir}/${sub}/${f.name}`, size: f.size || 0 });
			};
			await scan('boards', bundles); await scan('images', images);
			(await this.target.listDetailed(`${dir}/manifests`)).filter(f => !f.isDir).map(f => f.name).sort().slice(0, -5)
				.forEach(n => doomed.push({ path: `${dir}/manifests/${n}`, size: 0 }));
			const again = await this.target.get(mp);   // somebody committed meanwhile: leave it for the next time
			if (!again || again.etag !== got.etag) return { deleted: 0, bytes: 0, skipped: 'the server was busy, try again' };
			for (const d of doomed) await this.target.del(d.path);
			return { deleted: doomed.length, bytes: doomed.reduce((s, d) => s + d.size, 0) };
		}

		async _fetchImages(dir, plan, local) {
			const have = new Set();
			for (const b of Object.values(local.boards)) for (const r of Object.values(b.sets.images || {})) have.add(r.sha);
			const need = new Map();
			for (const p of Object.values(plan.boards)) {
				if (!p.applyLocal || !p.result) continue;
				for (const r of Object.values(p.result.sets.images || {})) if (!have.has(r.sha)) need.set(r.sha, r);
			}
			const staged = typeof this.store.stageImage === 'function';
			const images = new Map();
			await pool([...need.values()], this.concurrency, async r => {
				const g = await this.target.get(imgPath(dir, r));
				if (!g) throw new SyncError('corrupt', `Remote photo ${r.name || r.id} is missing`);
				if ((await this.sha(g.bytes)) !== r.sha) throw new SyncError('corrupt', `Remote photo ${r.name || r.id} fails its checksum`);
				if (staged) await this.store.stageImage(r.sha, g.bytes); else images.set(r.sha, g.bytes);
			});
			return { images: staged ? null : images, staged };
		}

		// Objects are content-addressed: "already exists" counts as success.
		async _putObject(path, bytes) {
			try {
				await this._guard(() => (bytes.length > this.chunkThreshold ? this.target.putLarge(path, bytes) : this.target.put(path, bytes, { ifNoneMatch: '*' })), bytes.length);
			} catch (e) { if (e.kind !== 'precondition') throw e; }
		}

		// A network error on a write: if a tiny request still works, a proxy blocked this upload.
		async _guard(fn, size) {
			try { return await fn(); }
			catch (e) {
				if (e.kind !== 'network') throw e;
				let alive = false;
				try { alive = !!(await this.target.ping()); } catch (_) {}
				if (alive) throw new SyncError('proxy', `The server accepts small requests but blocked an upload of ${Math.round(size / 1024)} KB. A proxy in front of it probably limits request size.`, { cause: e });
				throw new SyncError('offline', 'The server cannot be reached', { cause: e });
			}
		}
	}

	const api = { FORMAT, SETS, SyncError, SyncEngine, SyncClock, classifyStatus, canon, sha256hex, hashBoard, fingerprint, pool, mergeSet, planMerge, withLock, mtimeOf };
	root.SyncCore = api;
})(typeof window !== 'undefined' ? window : globalThis);
