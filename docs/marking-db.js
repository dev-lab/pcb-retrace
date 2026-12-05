/*
 * Copyright (c) 2025-2026 Taras Greben
 * SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial-pcb-retrace
 * See LICENSE file for details.
 */

/*
 * marking-db.js - Offline database of SMD marking codes -> device names.
 * Requires db-core.js (store "partMarkings"). settings-ui.js is optional (adds Settings -> Part markings).
 * Package pictures for the matches come from package-db.js (store "packages"); the two are linked by package name.
 *
 * CSV columns (header row required; only marking and part_number are mandatory):
 *   marking,part_number,package,component_type,manufacturer,description.
 * The CSV, or a .zip containing one or more .csv files, is imported once
 * into IndexedDB. It is reference data: it is never included in device/board exports.
 *
 *   await MarkingDB.count()
 *   await MarkingDB.lookup({ marking: 'W1M', package: 'SOT-23', type: 'transistor', limit: 12 })
 *     -> [{ partNumber, package, type, rawType, manufacturer, description, marking, exact, score }]
 *   await MarkingDB.ensureLoaded()   import the bundled file in the background if the table is empty
 *   MarkingDB.busy() / MarkingDB.onChange(cb)
 *   await MarkingDB.importUrl(url, onProgress) / importFile(file, onProgress) / removeAll()
 *
 * Lookups are tolerant: the marking is normalised (case, spaces, dashes), and visually confusable characters
 * (0/O, 1/I, 5/S, 8/B, 2/Z, 6/G, W/M) are tried as alternative readings, ranked below the exact reading.
 */
(function () {
	'use strict';

	const STORE = 'partMarkings';
	const ASSET_URL = './assets/part-markings.zip';
	const META_KEY = 'markings.meta';
	const OPT_KEY = 'markings.optOut';	// set when the user deleted the data: it is then not downloaded again by itself
	const BATCH = 5000;

	const norm = s => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

	// ── type mapping (free text in the CSV -> IdentifyCore type) ───────
	const TYPE_RX = [
		['mosfet', /mos|\bfet\b|jfet/i], ['transistor', /transistor|bjt|npn|pnp|darlington/i], ['zener', /zener/i],
		['led', /\bled\b|light.emitting/i], ['diode', /diode|rectifier|schottky|\btvs\b|suppressor/i],
		['ferrite_bead', /ferrite/i], ['varistor', /varistor/i], ['crystal', /crystal|oscillator/i], ['fuse', /fuse/i],
		['resistor', /resistor/i], ['capacitor', /capacitor/i], ['inductor', /inductor|coil/i],
		['ic', /\bic\b|regulator|amplifier|op.?amp|logic|driver|converter|controller|mcu|memory|eeprom|sensor|comparator|reference|gate|buffer|latch|timer/i],
	];
	function mapType(s) {
		const t = String(s || '');
		if (!t) return null;
		for (const [k, rx] of TYPE_RX) if (rx.test(t)) return k;
		return null;
	}
	const sameType = (a, b) => a === b || (['transistor', 'mosfet'].includes(a) && ['transistor', 'mosfet'].includes(b));

	// ── alternative readings ───────────────────────────────────────────
	const CONF = { '0': 'O', O: '0', '1': 'I', I: '1', '5': 'S', S: '5', '8': 'B', B: '8', '2': 'Z', Z: '2', '6': 'G', G: '6', W: 'M', M: 'W' };

	// "W1 M / A7" -> ['W1', 'M', 'A7', 'W1MA7']: individual lines plus the joined text (a code may wrap over two lines)
	function markingTokens(s) {
		const raw = String(s || '').toUpperCase();
		const parts = raw.split(/[\s,;\/|]+/).map(norm).filter(Boolean);
		const set = new Set(parts.filter(p => p.length >= 2 && p.length <= 12));
		const joined = norm(raw);
		if (parts.length > 1 && joined.length >= 2 && joined.length <= 12) set.add(joined);
		return [...set].slice(0, 6);
	}
	// -> [[string, swaps]] ; swaps = number of confusable characters replaced (0 = as read)
	function variants(tok) {
		const out = new Map([[tok, 0]]);
		const pos = [];
		for (let i = 0; i < tok.length; i++) if (CONF[tok[i]]) pos.push(i);
		const sw = (s, i) => s.slice(0, i) + CONF[s[i]] + s.slice(i + 1);
		for (const i of pos) { const v = sw(tok, i); if (!out.has(v)) out.set(v, 1); }
		if (pos.length <= 6) for (let a = 0; a < pos.length; a++) for (let b = a + 1; b < pos.length; b++) {
			const v = sw(sw(tok, pos[a]), pos[b]);
			if (!out.has(v)) out.set(v, 2);
		}
		return [...out];
	}

	// ── state / change notification ────────────────────────────────────
	let _busy = false, _progress = '', _count = null, _auto = null, _chain = Promise.resolve();
	const _subs = new Set();
	const emit = () => _subs.forEach(f => { try { f(); } catch (_) {} });
	const setProgress = p => { _progress = p || ''; emit(); };
	// One import/clear at a time (background import, Settings buttons and the identify dialog may overlap).
	function exclusive(fn) {
		const run = _chain.then(async () => {
			_busy = true; emit();
			try { return await fn(); } finally { _busy = false; _progress = ''; emit(); }
		});
		_chain = run.catch(() => {});
		return run;
	}

	// ── IndexedDB helpers ──────────────────────────────────────────────
	const connect = () => window.PcbDbCore.connect();
	const req = r => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });

	async function count(force) {
		if (_count !== null && !force) return _count;
		const d = await connect();
		if (!d.objectStoreNames.contains(STORE)) return (_count = 0);
		_count = await req(d.transaction(STORE, 'readonly').objectStore(STORE).count());
		return _count;
	}
	async function _clear() {
		const d = await connect();
		await new Promise((res, rej) => {
			const tx = d.transaction(STORE, 'readwrite');
			tx.objectStore(STORE).clear();
			tx.oncomplete = res; tx.onerror = () => rej(tx.error); tx.onabort = () => rej(tx.error);
		});
		_count = 0;
		if (window.StorageUsage) StorageUsage.invalidate('partMarkings');
		if (window.AppSettings) { try { await window.AppSettings.remove(META_KEY); } catch (_) {} }
	}
	async function getMeta() {
		try { return window.AppSettings ? await window.AppSettings.get(META_KEY, null) : null; } catch (_) { return null; }
	}
	async function optedOut() {
		try { return window.AppSettings ? (await window.AppSettings.get(OPT_KEY, false)) === true : false; } catch (_) { return false; }
	}
	async function setOptOut(v) {
		if (!window.AppSettings) return;
		try { await window.AppSettings.set(OPT_KEY, !!v, 'markings'); } catch (_) {}
	}

	// ── lookup ─────────────────────────────────────────────────────────
	async function lookup({ marking, package: pkg = '', type = '', limit = 12 } = {}) {
		const toks = markingTokens(marking);
		if (!toks.length) return [];
		const d = await connect();
		if (!d.objectStoreNames.contains(STORE)) return [];
		const idx = d.transaction(STORE, 'readonly').objectStore(STORE).index('mk');
		const wanted = new Map();   // variant -> fewest swaps
		toks.forEach(t => variants(t).forEach(([v, n]) => { if (!wanted.has(v) || wanted.get(v) > n) wanted.set(v, n); }));
		const entries = [...wanted.entries()];
		const results = await Promise.all(entries.map(([v]) => req(idx.getAll(IDBKeyRange.only(v), 300))));

		const want = norm(pkg), best = new Map();
		results.forEach((rows, k) => {
			const [v, swaps] = entries[k];
			for (const x of rows) {
				const mt = mapType(x.ty);
				let s = 100 - swaps * 25;
				if (want && x.pk) s += x.pk === want ? 40 : (x.pk.startsWith(want) || want.startsWith(x.pk)) ? 30 : -35;
				if (type && type !== 'other' && mt) s += sameType(type, mt) ? 20 : -15;
				const key = norm(x.pn);
				const cur = best.get(key);
				if (!cur || s > cur.score) best.set(key, { partNumber: x.pn, package: x.pkg || '', type: mt, rawType: x.ty || '',
					manufacturer: x.mf || '', description: x.ds || '', marking: v, exact: swaps === 0, score: s });
			}
		});
		return [...best.values()].sort((a, b) => b.score - a.score || a.partNumber.localeCompare(b.partNumber)).slice(0, limit);
	}

	// ── browse (Settings -> Part markings) ─────────────────────────────
	// Rows whose marking starts with the text come first (indexed); the rest of the table is then scanned for
	// every word in part number / package / type / manufacturer / description. Empty text: first rows by marking.
	async function searchRows(text, limit = 20) {
		const d = await connect();
		if (!d.objectStoreNames.contains(STORE)) return [];
		const q = String(text || '').trim().toLowerCase(), nq = norm(q);
		const toks = q.split(/\s+/).filter(Boolean);
		const out = [], seen = new Set();
		const add = x => {
			const k = x.mk + '|' + norm(x.pn) + '|' + x.pk;
			if (!seen.has(k)) { seen.add(k); out.push(x); }
		};
		// A fresh transaction per pass keeps each one short-lived.
		const walk = (useIndex, range, test) => new Promise((res, rej) => {
			const st = d.transaction(STORE, 'readonly').objectStore(STORE);
			const c = (useIndex ? st.index('mk') : st).openCursor(range);
			c.onsuccess = e => {
				const cur = e.target.result;
				if (!cur || out.length >= limit) return res();
				if (test(cur.value)) add(cur.value);
				cur.continue();
			};
			c.onerror = () => rej(c.error);
		});
		if (!q) { await walk(true, null, () => true); return out; }
		if (nq) await walk(true, IDBKeyRange.bound(nq, nq + '\uffff'), () => true);
		if (out.length < limit) {
			await walk(false, null, v => {
				const hay = [v.pn, v.pkg, v.ty, v.mf, v.ds, v.mk].join(' ').toLowerCase();
				return toks.every(t => hay.includes(t));
			});
		}
		return out.slice(0, limit);
	}

	// ── CSV parsing (RFC 4180: quotes, doubled quotes, newlines inside quotes) ──
	function* csvRows(text) {
		const n = text.length;
		let i = 0;
		while (i < n) {
			const row = [];
			for (;;) {
				let field;
				if (text.charCodeAt(i) === 34) {
					let j = i + 1, acc = '';
					for (;;) {
						const k = text.indexOf('"', j);
						if (k < 0) { acc += text.slice(j); j = n; break; }
						if (text.charCodeAt(k + 1) === 34) { acc += text.slice(j, k + 1); j = k + 2; continue; }
						acc += text.slice(j, k); j = k + 1; break;
					}
					field = acc; i = j;
				} else {
					const a = text.indexOf(',', i);
					let b = text.indexOf('\n', i);
					if (b < 0) b = n;
					const e = a >= 0 && a < b ? a : b;
					field = text.slice(i, e);
					if (e === b && field.endsWith('\r')) field = field.slice(0, -1);
					i = e;
				}
				row.push(field);
				if (text[i] === ',') { i++; continue; }
				if (text[i] === '\r') i++;
				if (text[i] === '\n') i++;
				break;
			}
			if (row.length === 1 && row[0] === '') continue;
			yield row;
		}
	}

	// ── import ─────────────────────────────────────────────────────────
	const tick = () => new Promise(r => setTimeout(r, 0));

	// Appends rows (call _clear() first for a fresh import). Returns { added, skipped }.
	async function importCsvText(text, { onProgress = null } = {}) {
		const rows = csvRows(text);
		const first = rows.next();
		if (first.done) throw new Error('The CSV is empty');
		const head = first.value.map(s => s.trim().toLowerCase().replace(/^\ufeff/, ''));
		const col = c => head.indexOf(c);
		const iM = col('marking'), iP = col('part_number');
		if (iM < 0 || iP < 0) throw new Error('The CSV needs at least the columns "marking" and "part_number" in its first row');
		const iPk = col('package'), iT = col('component_type'), iMf = col('manufacturer'), iD = col('description');
		const get = (r, i) => (i >= 0 && r[i] !== undefined ? r[i].trim() : '');

		const d = await connect();
		const seen = new Set();
		let batch = [], added = 0, skipped = 0;
		const flush = () => {
			const items = batch; batch = [];
			return new Promise((res, rej) => {
				const tx = d.transaction(STORE, 'readwrite'), st = tx.objectStore(STORE);
				items.forEach(x => st.add(x));
				tx.oncomplete = res; tx.onerror = () => rej(tx.error); tx.onabort = () => rej(tx.error);
			});
		};
		for (const r of rows) {
			const mk = norm(get(r, iM)), pn = get(r, iP);
			if (mk.length < 2 || !pn) { skipped++; continue; }
			const pkg = get(r, iPk).slice(0, 24), pk = norm(pkg);
			const key = mk + '|' + norm(pn) + '|' + pk;
			if (seen.has(key)) { skipped++; continue; }
			seen.add(key);
			batch.push({ mk, pn: pn.slice(0, 40), pk, pkg, ty: get(r, iT).slice(0, 30), mf: get(r, iMf).slice(0, 30), ds: get(r, iD).slice(0, 100) });
			if (batch.length >= BATCH) {
				added += batch.length;
				await flush();
				if (onProgress) onProgress(`Imported ${added.toLocaleString()} entries…`);
				await tick();
			}
		}
		if (batch.length) { added += batch.length; await flush(); }
		return { added, skipped };
	}

	async function finish(added, skipped, source) {
		_count = null;
		if (window.StorageUsage) StorageUsage.invalidate('partMarkings');
		const meta = { rows: added, skipped, source, importedAt: Date.now() };
		if (window.AppSettings) { try { await window.AppSettings.set(META_KEY, meta, 'markings'); } catch (_) {} }
		await setOptOut(false);
		return meta;
	}
	async function importZipBuffer(buf, source, onProgress) {
		if (typeof zip === 'undefined') throw new Error('zip.js is not loaded');
		const { ZipReader, Uint8ArrayReader, TextWriter } = zip;
		const reader = new ZipReader(new Uint8ArrayReader(new Uint8Array(buf)));
		try {
			const csvs = (await reader.getEntries()).filter(e => !e.directory && /\.csv$/i.test(e.filename));
			if (!csvs.length) throw new Error('The ZIP contains no .csv file');
			await _clear();
			let added = 0, skipped = 0;
			for (const e of csvs) {
				if (onProgress) onProgress(`Unpacking ${e.filename}…`);
				const text = await e.getData(new TextWriter());
				const r = await importCsvText(text, { onProgress });
				added += r.added; skipped += r.skipped;
			}
			return await finish(added, skipped, source);
		} finally { try { await reader.close(); } catch (_) {} }
	}
	async function _importUrl(url, onProgress) {
		const cb = m => { setProgress(m); if (onProgress) onProgress(m); };
		cb('Downloading…');
		const res = await fetch(url);
		if (!res.ok) throw new Error(`Could not download ${url} (HTTP ${res.status})`);
		return importZipBuffer(await res.arrayBuffer(), url, cb);
	}
	async function _importFile(file, onProgress) {
		const cb = m => { setProgress(m); if (onProgress) onProgress(m); };
		if (/\.zip$/i.test(file.name)) return importZipBuffer(await file.arrayBuffer(), file.name, cb);
		const text = await file.text();
		await _clear();
		const r = await importCsvText(text, { onProgress: cb });
		return finish(r.added, r.skipped, file.name);
	}
	const importUrl = (url = ASSET_URL, onProgress = null) => exclusive(() => _importUrl(url, onProgress));
	const importFile = (file, onProgress = null) => exclusive(() => _importFile(file, onProgress));
	// "Delete database": the data is not downloaded again automatically until the user imports it.
	const removeAll = () => exclusive(async () => { await _clear(); await setOptOut(true); _auto = null; });

	// Import the bundled table once, in the background, when the store is empty (and the user did not delete it).
	// Resolves to 'present' | 'imported' | 'optout' | 'failed'. Safe to call from many places.
	function ensureLoaded() {
		if (_auto) return _auto;
		_auto = exclusive(async () => {
			try {
				if (await count(true)) return 'present';
				if (await optedOut()) return 'optout';
				await _importUrl(ASSET_URL, null);
				return 'imported';
			} catch (e) { console.warn('[markings] background import failed:', e); _auto = null; return 'failed'; }
		});
		return _auto;
	}

	// ── Settings -> Part markings ──────────────────────────────────────
	async function renderCategory(el, api) {
		const SUI = window.SettingsUI, h = SUI.h;
		if (!_busy && !(await optedOut())) ensureLoaded();   // opening the page also starts the import
		const n = await count(true), meta = await getMeta();
		el.append(h('div', { class: 'sui-note' },
			'A local table of SMD marking codes (for example “W1M” on a SOT-23) and the devices they belong to. ✨ Identify reads the code ' +
			'from your photos; this table then lists the matching devices, and it can also be searched without any AI. The table is imported ' +
			'automatically in the background the first time it is needed. Nothing is sent anywhere: the data stays in this browser and ' +
			'is never included in device or board exports. Package pictures come from Settings → Packages.\n\n' +
			'Own data: CSV with columns marking, part_number, package, component_type, manufacturer, description (a ZIP containing CSV files also works).'));
		const sz = n && window.StorageUsage ? await StorageUsage.measure(['partMarkings']) : null;
		const status = h('div', { class: 'sui-muted', id: 'mk-status' }, _busy
			? 'Importing in the background… ' + _progress
			: n ? `${n.toLocaleString()} entries` + (sz ? ` · ${StorageUsage.fmt(sz.bytes)} (approx.)` : '') +
				(meta ? ` · imported ${new Date(meta.importedAt).toLocaleString()} from ${meta.source}` : '')
				: 'Empty: nothing imported yet.');
		const run = fn => async () => {
			try { await fn(); }
			catch (e) { SUI.toast((e && e.message) || String(e), 'err'); }
			api.refresh();
		};
		const mk = (label, fn, cls = '') => h('button', { class: 'sui-btn ' + cls, disabled: _busy ? true : null, onclick: run(fn) }, label);
		const pick = () => new Promise(res => {
			const i = document.createElement('input');
			i.type = 'file'; i.accept = '.zip,.csv,.txt';
			i.onchange = () => res(i.files[0] || null);
			i.addEventListener('cancel', () => res(null));
			i.click();
		});
		el.append(h('h4', {}, 'Database'), h('div', { class: 'sui-card' }, status, h('div', { class: 'sui-actions' },
			mk('Import bundled database', async () => { const m = await importUrl(ASSET_URL); SUI.toast(`Imported ${m.rows.toLocaleString()} entries`, 'ok'); }, 'primary'),
			mk('Import file…', async () => { const f = await pick(); if (f) { const m = await importFile(f); SUI.toast(`Imported ${m.rows.toLocaleString()} entries`, 'ok'); } }),
			n ? mk('Delete database', async () => {
				if (await SUI.confirm('Delete all imported marking entries? They will not be downloaded again until you import them.', { title: 'Delete database', okText: 'Delete', danger: true })) await removeAll();
			}, 'danger') : null)));
		if (n) {
			const out = h('div', {});
			const inp = h('input', { type: 'text', placeholder: 'Search: W1M, BC847, sot-23, transistor, nxp …',
				style: 'width:100%;height:auto;box-sizing:border-box;padding:.4rem;border:1px solid #cbd5e1;border-radius:.35rem;margin-bottom:.5rem' });
			let seq = 0, t = null;
			const go = async () => {
				const s = ++seq, rows = await searchRows(inp.value, 20);
				if (s !== seq) return;
				out.replaceChildren(...(rows.length ? rows.map(r => {
					const pic = h('div', { style: 'width:56px;height:56px;flex:none;background:#fff;border:1px solid #e2e8f0;border-radius:.3rem;padding:2px' });
					if (window.PackageDB && r.pkg) PackageDB.find(r.pkg, { type: mapType(r.ty) || '', limit: 1 })
						.then(p => { if (p[0] && s === seq) pic.innerHTML = p[0].svg2d.replace('<svg ', '<svg width="100%" height="100%" '); })
						.catch(() => {});
					return h('div', { class: 'sui-card', style: 'display:flex;gap:.6rem' }, pic, h('div', { style: 'flex:1;min-width:0' },
						h('div', { class: 'sui-card-top' }, h('strong', {}, r.pn),
							h('span', { class: 'sui-badge blue' }, r.mk),
							r.pkg ? h('span', { class: 'sui-badge' }, r.pkg) : null,
							r.ty ? h('span', { class: 'sui-badge' }, r.ty) : null),
						h('div', { class: 'sui-muted' }, [r.mf, r.ds].filter(Boolean).join(' · '))));
				}) : [h('div', { class: 'sui-muted' }, 'No entries found.')]));
				if (rows.length >= 20) out.append(h('div', { class: 'sui-muted', style: 'text-align:center' }, 'Showing the first 20 — refine the search.'));
			};
			inp.addEventListener('input', () => { clearTimeout(t); t = setTimeout(go, 250); });
			inp.setAttribute('enterkeyhint', 'search');
			inp.addEventListener('keydown', e => { if (e.key === 'Enter') inp.blur(); });
			el.append(h('h4', {}, 'Browse'), inp, out);
			go();
		}
	}
	if (window.SettingsUI) {
		window.SettingsUI.registerCategory({ id: 'markings', title: 'Part markings', icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><rect x="2" y="6" width="20" height="12" rx="2"/><text x="12" y="14.8" font-size="7" font-weight="700" font-family="monospace" text-anchor="middle" fill="currentColor" stroke="none">W1M</text></svg>', order: 20, render: renderCategory });
		_subs.add(() => { const S = window.SettingsUI; if (S.isOpen() && S.currentCategory() === 'markings') S.refresh(); });
	}

	window.MarkingDB = { STORE, ASSET_URL, norm, mapType, markingTokens, variants, count, lookup, searchRows, getMeta,
		importUrl, importFile, importCsvText, removeAll, ensureLoaded,
		busy: () => _busy, progress: () => _progress, onChange: cb => { _subs.add(cb); return () => _subs.delete(cb); }, _csvRows: csvRows };
})();
