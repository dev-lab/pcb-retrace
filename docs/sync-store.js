/*
 * Copyright (c) 2025-2026 Taras Greben
 * SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial-pcb-retrace
 * See LICENSE file for details.
 */

/*
 * sync-store.js - The local side of device sync: reads a consistent snapshot of one device from IndexedDB and applies
 * a merged result back in ONE transaction. Implements the `store` interface that sync-core.js expects.
 * Requires sync-core.js and db-core.js (DB v7: store "syncStaging", mtime helpers).
 *
 * Mapping between the database and the portable records the engine merges:
 *   boards            -> sets.meta.meta                     {id:'meta', name, section, sortMode, mtime}
 *   components        -> sets.components   (boardId removed)
 *   nets              -> sets.nets         (projectId removed)
 *   overlappedImages  -> sets.overlaps     (those touching the board's images)
 *   images            -> sets.images       {id, name, sha, size, mime, created, mtime}; the Blob stays in the database
 *   schemas           -> sets.schemas      id 'S:<boardId>'        (two browsers that created "their" schema meet here)
 *   schemaComponents  -> sets.schemaComponents  id 'SC:<componentId>', schemaId implied
 *     componentTypeId is replaced by 'kicad:<Library>:<Symbol>' (random per browser otherwise); the symbol records
 *     travel in board.deps and are created on the other side if missing.
 *   device-level schemas (boardId null) form a pseudo board '__device__'.
 *
 * Why apply() does not call crypto: an IndexedDB transaction closes when it waits for anything that is not an IDB
 * request. The "did the user edit this board since the plan was made?" check therefore compares synchronous canonical
 * fingerprints (SyncCore.fingerprint) of what was read at planning time and what is in the database now.
 */
(function (root) {
	'use strict';

	const C = root.SyncCore;
	const DEVICE_BOARD = '__device__';
	const STORES = ['devices', 'boards', 'components', 'nets', 'images', 'overlappedImages', 'schemas', 'schemaComponents',
		'kicadSymbols', 'componentTypes', 'componentTypeKicadSymbols', 'settings', 'syncStaging'];
	const KEY_BASE = id => 'sync.base.' + id, KEY_LOG = 'sync.log', KEY_SHA = 'sync.shaCache', KEY_CLOCK = 'pcb_clock_offset';
	const LOG_MAX = 200;
	const VIEWPORT = ['viewportZoom', 'viewportX', 'viewportY', 'viewportSet'];

	const req = r => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
	const finished = tx => new Promise((res, rej) => { tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error); tx.onabort = () => rej(tx.error || new Error('transaction aborted')); });
	const omit = (o, keys) => { const r = {}; for (const k of Object.keys(o)) if (!keys.includes(k)) r[k] = o[k]; return r; };
	const only = (o, keys) => { const r = {}; for (const k of keys) if (o && o[k] !== undefined) r[k] = o[k]; return r; };
	const uuid = () => (root.uuid ? root.uuid() : globalThis.crypto.randomUUID());
	const mt = r => Number(r.mtime ?? r.lastModified ?? r.created ?? 0) || 0;
	const newest = list => list.reduce((a, b) => (!a || mt(b) >= mt(a) ? b : a), null);
	const byId = list => new Map(list.map(r => [r.id, r]));

	// ── reading ────────────────────────────────────────────────────────
	function newCtx(tx, shaCache, withDeps) {
		return { tx, shaCache, withDeps, ctInfo: new Map(), blobs: new Map(), needSha: [], libCache: new Map(), ctMemo: new Map() };
	}
	const st = (ctx, name) => ctx.tx.objectStore(name);

	// local componentTypeId -> portable key (and, when asked, the symbol record for board.deps)
	async function ctKey(ctx, ctId, deps) {
		if (!ctId) return ctId === undefined ? null : ctId;
		let info = ctx.ctInfo.get(ctId);
		if (info === undefined) {
			info = null;
			const links = await req(st(ctx, 'componentTypeKicadSymbols').index('componentTypeId').getAll(ctId));
			if (links.length) {
				const sym = await req(st(ctx, 'kicadSymbols').get(links[0].kicadSymbolId));
				if (sym) info = { key: `kicad:${sym.library}:${sym.symbol}`, dep: ctx.withDeps ? omit(sym, ['id']) : null };
			}
			ctx.ctInfo.set(ctId, info);
		}
		if (!info) return ctId;   // built-in type: its id is the same everywhere
		if (info.dep) deps[info.key] = info.dep;
		return info.key;
	}

	async function schemaPart(ctx, schema, key, sets, deps) {
		sets.schemas[key] = { ...omit(schema, ['id', 'boardId', 'deviceId']), id: key };
		const list = await req(st(ctx, 'schemaComponents').index('schemaId').getAll(schema.id));
		const per = new Map();
		for (const x of list) { const o = per.get(x.componentId); if (!o || mt(x) >= mt(o)) per.set(x.componentId, x); }
		for (const x of per.values()) {
			sets.schemaComponents['SC:' + x.componentId] = {
				...omit(x, ['id', 'schemaId', 'componentTypeId']), id: 'SC:' + x.componentId,
				componentTypeId: await ctKey(ctx, x.componentTypeId, deps),
			};
		}
	}

	const emptySets = () => ({ meta: {}, components: {}, nets: {}, overlaps: {}, schemas: {}, schemaComponents: {}, images: {} });

	async function collectBoard(ctx, b) {
		const sets = emptySets(), deps = {};
		const [comps, nets, imgs, schemas, overlaps] = await Promise.all([
			req(st(ctx, 'components').index('boardId').getAll(b.id)),
			req(st(ctx, 'nets').index('projectId').getAll(b.id)),
			req(st(ctx, 'images').index('boardId').getAll(b.id)),
			req(st(ctx, 'schemas').index('boardId').getAll(b.id)),
			req(st(ctx, 'overlappedImages').getAll()),
		]);
		sets.meta.meta = { id: 'meta', name: b.name, section: b.section || '', sortMode: b.sortMode || 'none', mtime: mt(b) };
		comps.forEach(c => { sets.components[c.id] = omit(c, ['boardId']); });
		nets.forEach(n => { sets.nets[n.id] = omit(n, ['projectId']); });
		const ids = new Set();
		for (const im of imgs) {
			ids.add(im.id);
			const blob = im.blob, k = `${blob.size}:${blob.type}`, c = ctx.shaCache[im.id];
			let sha = '';
			if (c && c.k === k) sha = c.sha; else ctx.needSha.push({ id: im.id, blob, k });
			ctx.blobs.set(im.id, blob);
			sets.images[im.id] = { id: im.id, name: im.name, sha, size: blob.size, mime: blob.type || 'image/jpeg', created: im.created, mtime: mt(im) };
		}
		overlaps.filter(o => ids.has(o.fromImageId) || ids.has(o.toImageId)).forEach(o => { sets.overlaps[o.id] = o; });
		const schema = newest(schemas);
		if (schema) await schemaPart(ctx, schema, 'S:' + b.id, sets, deps);
		return { id: b.id, name: b.name, sets, deps };
	}

	async function collectDevice(ctx, deviceId) {
		const all = await req(st(ctx, 'schemas').index('deviceId').getAll(deviceId));
		const schema = newest(all.filter(s => !s.boardId));
		if (!schema) return null;
		const sets = emptySets(), deps = {};
		await schemaPart(ctx, schema, 'S:' + DEVICE_BOARD, sets, deps);
		return { id: DEVICE_BOARD, name: DEVICE_BOARD, sets, deps };
	}

	// ── writing helpers ────────────────────────────────────────────────
	function reconcile(store, existing, desired) {
		const have = new Map(existing.map(r => [r.id, r])), want = new Set();
		for (const d of desired) {
			want.add(d.id);
			const e = have.get(d.id);
			if (!e || C.canon(e) !== C.canon(d)) store.put(d);
		}
		for (const e of existing) if (!want.has(e.id)) store.delete(e.id);
	}

	// portable 'kicad:Lib:Name' -> local componentType id, creating symbol / type / link from board.deps when missing
	async function resolveCt(ctx, key, deps) {
		if (!key || !String(key).startsWith('kicad:')) return key === undefined ? null : key;
		if (ctx.ctMemo.has(key)) return ctx.ctMemo.get(key);
		const rest = key.slice(6), i = rest.indexOf(':'), lib = rest.slice(0, i), name = rest.slice(i + 1);
		let syms = ctx.libCache.get(lib);
		if (!syms) { syms = await req(st(ctx, 'kicadSymbols').index('library').getAll(lib)); ctx.libCache.set(lib, syms); }
		let sym = syms.find(s => s.symbol === name);
		if (!sym) {
			const dep = deps && deps[key];
			if (!dep) { ctx.ctMemo.set(key, null); return null; }
			sym = { ...dep, id: uuid(), library: lib, symbol: name };
			st(ctx, 'kicadSymbols').put(sym);
			syms.push(sym);
		}
		const links = await req(st(ctx, 'componentTypeKicadSymbols').index('kicadSymbolId').getAll(sym.id));
		let ctId;
		if (links.length) ctId = links[0].componentTypeId;
		else {
			ctId = uuid();
			const t = Date.now();
			st(ctx, 'componentTypes').put({ id: ctId, symbolTypeId: null, name: sym.symbol, pinCount: sym.pinCount ?? null, created: t, lastModified: t });
			st(ctx, 'componentTypeKicadSymbols').put({ id: uuid(), componentTypeId: ctId, kicadSymbolId: sym.id, isPrimary: 1 });
		}
		ctx.ctMemo.set(key, ctId);
		return ctId;
	}

	async function writeSchemaPart(ctx, existingSchemas, board, key, owner) {
		const want = board.sets.schemas[key];
		const local = newest(existingSchemas);
		if (!want) {   // schema gone in the result: remove local schemas of this board
			for (const s of existingSchemas) {
				const scs = await req(st(ctx, 'schemaComponents').index('schemaId').getAllKeys(s.id));
				scs.forEach(k => st(ctx, 'schemaComponents').delete(k));
				st(ctx, 'schemas').delete(s.id);
			}
			return;
		}
		const schemaId = local ? local.id : uuid();
		st(ctx, 'schemas').put({ ...(local || {}), ...omit(want, ['id']), ...only(local, VIEWPORT), id: schemaId, ...owner });
		const existing = local ? await req(st(ctx, 'schemaComponents').index('schemaId').getAll(schemaId)) : [];
		const chosen = new Map();
		for (const x of existing) { const o = chosen.get(x.componentId); if (!o || mt(x) >= mt(o)) chosen.set(x.componentId, x); }
		const desired = [];
		for (const sc of Object.values(board.sets.schemaComponents)) {
			const prev = chosen.get(sc.componentId);
			desired.push({ ...omit(sc, ['id']), id: prev ? prev.id : uuid(), schemaId, componentTypeId: await resolveCt(ctx, sc.componentTypeId, board.deps) });
		}
		reconcile(st(ctx, 'schemaComponents'), existing, desired);
	}

	function shaOf(ctx, id, blob) { const c = ctx.shaCache[id]; return c && c.k === `${blob.size}:${blob.type}` ? c.sha : null; }

	async function imageBlob(ctx, p, rec) {
		if (p.images && p.images.has(rec.sha)) return new Blob([p.images.get(rec.sha)], { type: rec.mime });
		if (p.staged) { const s = await req(st(ctx, 'syncStaging').get(rec.sha)); if (s) return new Blob([s.bytes], { type: rec.mime }); }
		for (const [id, blob] of ctx.blobs) if (shaOf(ctx, id, blob) === rec.sha) return blob;   // the same photo is already stored locally
		throw new Error(`Photo bytes for "${rec.name || rec.id}" are missing`);
	}

	async function deleteBoard(ctx, bid) {
		const imgs = await req(st(ctx, 'images').index('boardId').getAll(bid));
		const ids = new Set(imgs.map(i => i.id));
		for (const k of await req(st(ctx, 'components').index('boardId').getAllKeys(bid))) st(ctx, 'components').delete(k);
		for (const k of await req(st(ctx, 'nets').index('projectId').getAllKeys(bid))) st(ctx, 'nets').delete(k);
		const ovs = (await req(st(ctx, 'overlappedImages').getAll())).filter(o => ids.has(o.fromImageId) || ids.has(o.toImageId));
		ovs.forEach(o => st(ctx, 'overlappedImages').delete(o.id));
		imgs.forEach(i => st(ctx, 'images').delete(i.id));
		await writeSchemaPart(ctx, await req(st(ctx, 'schemas').index('boardId').getAll(bid)), { sets: { schemas: {}, schemaComponents: {} }, deps: {} }, '', {});
		st(ctx, 'boards').delete(bid);
	}

	async function writeBoard(ctx, p, bid, board) {
		const existingBoard = await req(st(ctx, 'boards').get(bid));
		const m = board.sets.meta.meta || {};
		st(ctx, 'boards').put({ ...(existingBoard || {}), id: bid, deviceId: p.deviceId, name: m.name ?? board.name, section: m.section || '', sortMode: m.sortMode || 'none',
			lastModified: m.mtime || (existingBoard && existingBoard.lastModified) || 0, mtime: m.mtime || 0 });

		const [comps, nets, imgs] = await Promise.all([
			req(st(ctx, 'components').index('boardId').getAll(bid)),
			req(st(ctx, 'nets').index('projectId').getAll(bid)),
			req(st(ctx, 'images').index('boardId').getAll(bid)),
		]);
		reconcile(st(ctx, 'components'), comps, Object.values(board.sets.components).map(c => ({ ...c, boardId: bid })));
		reconcile(st(ctx, 'nets'), nets, Object.values(board.sets.nets).map(n => ({ ...n, projectId: bid })));

		// photos: keep the stored blob when the content is unchanged, otherwise store the downloaded bytes
		const haveImg = byId(imgs), wantImgs = Object.values(board.sets.images), newShas = [];
		for (const r of wantImgs) {
			const e = haveImg.get(r.id);
			if (e && shaOf(ctx, e.id, e.blob) === r.sha) {
				const upd = { ...e, name: r.name, mtime: r.mtime };
				if (C.canon(omit(upd, ['blob'])) !== C.canon(omit(e, ['blob']))) st(ctx, 'images').put(upd);
			} else {
				const blob = await imageBlob(ctx, p, r);
				ctx.newBlobs.set(r.id, blob);
				st(ctx, 'images').put({ id: r.id, boardId: bid, name: r.name, blob, created: r.created ?? Date.now(), mtime: r.mtime });
				newShas.push(r);
			}
		}
		const wantIds = new Set(wantImgs.map(r => r.id));
		imgs.forEach(i => { if (!wantIds.has(i.id)) { st(ctx, 'images').delete(i.id); p._shaDrop.push(i.id); } });
		newShas.forEach(r => p._shaAdd.push(r));

		const allIds = new Set([...imgs.map(i => i.id), ...wantIds]);
		const ovs = (await req(st(ctx, 'overlappedImages').getAll())).filter(o => allIds.has(o.fromImageId) || allIds.has(o.toImageId));
		reconcile(st(ctx, 'overlappedImages'), ovs, Object.values(board.sets.overlaps));

		await writeSchemaPart(ctx, await req(st(ctx, 'schemas').index('boardId').getAll(bid)), board, 'S:' + bid, { boardId: bid, deviceId: p.deviceId });
	}

	async function writeDeviceSchemas(ctx, p, board) {
		const all = (await req(st(ctx, 'schemas').index('deviceId').getAll(p.deviceId))).filter(s => !s.boardId);
		await writeSchemaPart(ctx, all, board, 'S:' + DEVICE_BOARD, { boardId: null, deviceId: p.deviceId });
	}

	// ── the store ──────────────────────────────────────────────────────
	class SyncStore {
		constructor(opts = {}) {
			this.connect = opts.connect || (() => root.PcbDbCore.connect());
			this.onApplied = opts.onApplied || null;   // ({deviceId, boards:[ids]}) after a successful apply: refresh the UI
			this._seen = new Map();                    // digest -> fingerprint of what readLocal returned
			this._sha = null;
		}

		async _setting(key, dflt) {
			const db = await this.connect();
			const r = await req(db.transaction('settings', 'readonly').objectStore('settings').get(key));
			return r === undefined ? dflt : r.value;
		}
		async _putSetting(key, value) {
			const db = await this.connect();
			const tx = db.transaction('settings', 'readwrite');
			tx.objectStore('settings').put({ key, category: 'sync', value, lastModified: Date.now() });
			await finished(tx);
		}
		async _shaCache() { if (!this._sha) this._sha = (await this._setting(KEY_SHA, {})) || {}; return this._sha; }

		async readLocal(deviceId) {
			const db = await this.connect();
			const cache = await this._shaCache();
			const tx = db.transaction(STORES, 'readonly');
			const ctx = newCtx(tx, cache, true);
			const dev = await req(tx.objectStore('devices').get(deviceId));
			const brs = await req(tx.objectStore('boards').index('deviceId').getAll(deviceId));
			const boards = {};
			for (const b of brs) boards[b.id] = await collectBoard(ctx, b);
			const pd = await collectDevice(ctx, deviceId);
			if (pd) boards[DEVICE_BOARD] = pd;
			await finished(tx);

			if (ctx.needSha.length) {   // photos seen for the first time (or replaced): hash once, remember
				for (const n of ctx.needSha) {
					const sha = await C.sha256hex(new Uint8Array(await n.blob.arrayBuffer()));
					cache[n.id] = { k: n.k, sha };
					for (const b of Object.values(boards)) if (b.sets.images[n.id]) b.sets.images[n.id].sha = sha;
				}
				await this._putSetting(KEY_SHA, cache);
			}
			this._seen = new Map();
			for (const b of Object.values(boards)) this._seen.set((await C.hashBoard(b)).digest, C.fingerprint(b));
			return { device: { id: deviceId, name: dev ? dev.name : null, mtime: dev ? mt(dev) : 0 }, boards };
		}

		async readImage(imageId) {
			const db = await this.connect();
			const r = await req(db.transaction('images', 'readonly').objectStore('images').get(imageId));
			if (!r) throw new Error('Photo ' + imageId + ' not found');
			return new Uint8Array(await r.blob.arrayBuffer());
		}

		getBase(deviceId) { return this._setting(KEY_BASE(deviceId), null); }
		setBase(deviceId, base) { return this._putSetting(KEY_BASE(deviceId), base); }
		async getLog() { return this._setting(KEY_LOG, []); }
		async appendLog(deviceId, entries) {
			const db = await this.connect();
			const tx = db.transaction('settings', 'readwrite');
			const cur = await req(tx.objectStore('settings').get(KEY_LOG));
			const time = Date.now();
			const merged = [...entries.map(e => ({ time, deviceId, ...e })), ...((cur && cur.value) || [])].slice(0, LOG_MAX);
			tx.objectStore('settings').put({ key: KEY_LOG, category: 'sync', value: merged, lastModified: time });
			await finished(tx);
		}

		async stageImage(sha, bytes) {
			const db = await this.connect();
			const tx = db.transaction('syncStaging', 'readwrite');
			tx.objectStore('syncStaging').put({ sha, bytes });
			await finished(tx);
		}
		async clearStaging() {
			const db = await this.connect();
			const tx = db.transaction('syncStaging', 'readwrite');
			tx.objectStore('syncStaging').clear();
			await finished(tx);
		}

		// payload: { deviceId, device:{name,mtime}, boards:{[id]:{board|null, expect}}, images:Map|null, staged, base, log }
		async apply(payload) {
			const p = { ...payload, _shaAdd: [], _shaDrop: [] };
			const db = await this.connect();
			const cache = await this._shaCache();
			const tx = db.transaction(STORES, 'readwrite');
			const done = finished(tx);
			done.catch(() => {});
			const ctx = newCtx(tx, cache, false);
			let verdict;
			try { verdict = await this._applyIn(ctx, p); }
			catch (e) { try { tx.abort(); } catch (_) {} await done.catch(() => {}); throw e; }
			if (!verdict.ok) { try { tx.abort(); } catch (_) {} await done.catch(() => {}); return { ok: false }; }
			await done;

			// remember hashes of the photos just stored (the bytes were verified against these hashes when downloaded)
			p._shaDrop.forEach(id => { delete cache[id]; });
			for (const r of p._shaAdd) {
				const blob = ctx.newBlobs && ctx.newBlobs.get(r.id);
				if (blob) cache[r.id] = { k: `${blob.size}:${blob.type}`, sha: r.sha };
			}
			await this._putSetting(KEY_SHA, cache);
			if (p.staged) await this.clearStaging();
			if (this.onApplied) { try { this.onApplied({ deviceId: p.deviceId, boards: Object.keys(p.boards) }); } catch (_) {} }
			return { ok: true };
		}

		async _applyIn(ctx, p) {
			// 1. nothing may have changed locally since the plan was made
			for (const [bid, x] of Object.entries(p.boards)) {
				let cur = null;
				if (bid === DEVICE_BOARD) cur = await collectDevice(ctx, p.deviceId);
				else { const b = await req(st(ctx, 'boards').get(bid)); if (b) cur = await collectBoard(ctx, b); }
				if (x.expect === null || x.expect === undefined) { if (cur) return { ok: false }; }
				else {
					const fp = this._seen.get(x.expect);
					if (!cur || fp === undefined || C.fingerprint(cur) !== fp) return { ok: false };
				}
			}
			// 2. write
			ctx.newBlobs = new Map();
			for (const [bid, x] of Object.entries(p.boards)) {
				if (!x.board) { if (bid === DEVICE_BOARD) await writeDeviceSchemas(ctx, p, { sets: { schemas: {}, schemaComponents: {} }, deps: {} }); else await deleteBoard(ctx, bid); continue; }
				if (bid === DEVICE_BOARD) await writeDeviceSchemas(ctx, p, x.board); else await writeBoard(ctx, p, bid, x.board);
			}
			const devs = st(ctx, 'devices');
			const prev = await req(devs.get(p.deviceId));
			devs.put({ ...(prev || {}), id: p.deviceId, name: p.device.name, mtime: p.device.mtime || (prev && prev.mtime) || 0 });
			st(ctx, 'settings').put({ key: KEY_BASE(p.deviceId), category: 'sync', value: p.base, lastModified: Date.now() });
			if (p.log && p.log.length) {
				const cur = await req(st(ctx, 'settings').get(KEY_LOG));
				const t = Date.now();
				const merged = [...p.log.map(e => ({ time: t, deviceId: p.deviceId, ...e })), ...((cur && cur.value) || [])].slice(0, LOG_MAX);
				st(ctx, 'settings').put({ key: KEY_LOG, category: 'sync', value: merged, lastModified: t });
			}
			if (p.staged) st(ctx, 'syncStaging').clear();
			return { ok: true };
		}
	}

	// Remote data is untrusted (same rules as importing a ZIP). Portable ids such as 'kicad:Device:R' are exempt from the id check.
	function validate(bundle) {
		const sets = JSON.parse(JSON.stringify(bundle.sets || {}));
		Object.values(sets.schemaComponents || {}).forEach(r => { delete r.componentTypeId; });
		Object.values(sets.schemas || {}).forEach(r => { delete r.id; });
		Object.values(sets.schemaComponents || {}).forEach(r => { delete r.id; });
		if (root.assertSafeIds) root.assertSafeIds(sets);
		if (root.assertSafeNames) root.assertSafeNames({ components: Object.values(sets.components || {}), nets: Object.values(sets.nets || {}) });
	}

	// A clock whose offset is shared with db-core's stamp() through localStorage.
	function makeClock() {
		const clock = new C.SyncClock();
		try { clock.offset = parseFloat(localStorage.getItem(KEY_CLOCK)) || 0; } catch (_) {}
		const observe = clock.observe.bind(clock);
		clock.observe = ms => { observe(ms); try { localStorage.setItem(KEY_CLOCK, String(clock.offset)); } catch (_) {} };
		return clock;
	}

	const api = { SyncStore, validate, makeClock, DEVICE_BOARD, STORES };
	root.PcbSyncStore = api;
})(typeof window !== 'undefined' ? window : globalThis);
