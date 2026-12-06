/*
 * Copyright (c) 2025-2026 Taras Greben
 * SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial-pcb-retrace
 * See LICENSE file for details.
 */

/*
 * kicad-ui.js - Settings category "KiCad symbols": libraries, import, protected delete.
 * Requires settings-ui.js, db-core.js and zip.js. storage-usage.js is optional (library sizes).
 * Classic script: it loads the Schema modules (schema/kicad.js, schema/db.js) lazily, so the same
 * importer is used as in the Schema tab's "Libraries" dialog (which stays as it is, e.g. for standalone schema.html).
 *
 * A symbol counts as IN USE when a schemaComponent (any device / board) points to a component type that is
 * linked to it: schemaComponents.componentTypeId -> componentTypeKicadSymbols -> kicadSymbols.
 * Libraries containing symbols in use, and the core "Device" library, cannot be deleted.
 */
(function () {
	'use strict';
	const SUI = window.SettingsUI, h = SUI.h;
	const BUNDLED = './assets/kicad-symbols-master.zip';
	const PROTECTED_LIBS = ['Device'];   // auto-imported by Schema and used by the default resolve rules

	const connect = () => window.PcbDbCore.connect();
	const req = r => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
	const getAll = (d, s) => req(d.transaction(s, 'readonly').objectStore(s).getAll());

	let busy = false, statusEl = null;
	const setStatus = t => { if (statusEl) statusEl.textContent = t; };

	let _mods = null;
	function modules() {
		if (!_mods) _mods = (async () => {
			const K = await import('./schema/kicad.js');
			const { db } = await import('./schema/db.js');
			await db.init();
			return K;
		})().catch(e => { _mods = null; throw e; });
		return _mods;
	}

	// ── data ───────────────────────────────────────────────────────────
	function libraryCounts(d) {
		return new Promise((res, rej) => {
			const m = new Map();
			const c = d.transaction('kicadSymbols', 'readonly').objectStore('kicadSymbols').index('library').openKeyCursor();
			c.onsuccess = e => { const cur = e.target.result; if (!cur) return res(m); m.set(cur.key, (m.get(cur.key) || 0) + 1); cur.continue(); };
			c.onerror = () => rej(c.error);
		});
	}

	// -> Map(symbolId -> { library, symbol, components })
	async function symbolsInUse(d) {
		const [scs, links] = await Promise.all([getAll(d, 'schemaComponents'), getAll(d, 'componentTypeKicadSymbols')]);
		const perType = new Map();
		scs.forEach(s => { if (s.componentTypeId) perType.set(s.componentTypeId, (perType.get(s.componentTypeId) || 0) + 1); });
		const perSym = new Map();
		links.forEach(l => { const n = perType.get(l.componentTypeId); if (n) perSym.set(l.kicadSymbolId, (perSym.get(l.kicadSymbolId) || 0) + n); });
		const out = new Map();
		for (const [id, n] of perSym) {
			const rec = await req(d.transaction('kicadSymbols', 'readonly').objectStore('kicadSymbols').get(id));
			if (rec) out.set(id, { library: rec.library, symbol: rec.symbol, components: n });
		}
		return out;
	}

	async function deleteLibrary(lib) {
		if (PROTECTED_LIBS.includes(lib)) throw new Error(`“${lib}” is a core library and cannot be deleted.`);
		const d = await connect();
		const used = await symbolsInUse(d);
		const ids = await req(d.transaction('kicadSymbols', 'readonly').objectStore('kicadSymbols').index('library').getAllKeys(lib));
		const blocked = ids.filter(id => used.has(id));
		if (blocked.length) throw new Error(`${blocked.length} symbol(s) of “${lib}” are used by schematics.`);
		await new Promise((res, rej) => {
			const tx = d.transaction(['kicadSymbols', 'componentTypeKicadSymbols'], 'readwrite');
			const syms = tx.objectStore('kicadSymbols'), links = tx.objectStore('componentTypeKicadSymbols');
			ids.forEach(id => {
				syms.delete(id);
				links.index('kicadSymbolId').getAllKeys(id).onsuccess = e => e.target.result.forEach(k => links.delete(k));
			});
			tx.oncomplete = res; tx.onerror = () => rej(tx.error); tx.onabort = () => rej(tx.error);
		});
	}

	function changed() {
		if (window.StorageUsage) StorageUsage.invalidate('kicadSymbols', 'componentTypes', 'componentTypeKicadSymbols');
		if (window.ResolveUI && ResolveUI.invalidate) ResolveUI.invalidate();
	}

	// ── ZIP handling ───────────────────────────────────────────────────
	async function listZip(buf) {
		const { ZipReader, Uint8ArrayReader } = zip;
		const reader = new ZipReader(new Uint8ArrayReader(new Uint8Array(buf)), { useCompressionStream: true });
		const entries = await reader.getEntries();
		const libs = new Map();
		for (const e of entries) {
			if (e.directory || !e.filename.endsWith('.kicad_sym')) continue;
			const m = e.filename.match(/([^\/]+)\.kicad_symdir\//);
			const lib = m ? m[1] : 'Imported';
			if (!libs.has(lib)) libs.set(lib, []);
			libs.get(lib).push(e.filename);
		}
		return { reader, entries, libs };
	}

	function pickLibraries(libs, preselect) {
		SUI.ensureCss();
		return new Promise(resolve => {
			const rows = libs.map(l => {
				const cb = h('input', { type: 'checkbox', style: 'width:auto;height:auto;flex:none;margin:0' });
				cb.checked = !!preselect(l.name);
				const row = h('label', { class: 'sui-list-row', style: 'display:flex;gap:.5rem;align-items:center;cursor:pointer' },
					cb,
					h('span', { style: 'flex:1;min-width:0;word-break:break-word' }, l.name),
					h('span', { class: 'sui-muted', style: 'flex:none' }, String(l.count)));
				return { l, cb, row };
			});
			const info = h('div', { class: 'sui-muted' });
			const upd = () => {
				const sel = rows.filter(r => r.cb.checked);
				info.textContent = `${sel.length} librar${sel.length === 1 ? 'y' : 'ies'}, ${sel.reduce((s, r) => s + r.l.count, 0).toLocaleString()} symbols selected`;
			};
			rows.forEach(r => r.cb.addEventListener('change', upd));
			upd();
			const filter = h('input', { type: 'text', placeholder: 'Filter libraries…',
				style: 'width:100%;height:auto;padding:.4rem;border:1px solid #cbd5e1;border-radius:.35rem' });
			filter.addEventListener('input', () => {
				const q = filter.value.toLowerCase();
				rows.forEach(r => { r.row.style.display = r.l.name.toLowerCase().includes(q) ? 'flex' : 'none'; });
			});
			const setAll = v => () => { rows.forEach(r => { if (r.row.style.display !== 'none') r.cb.checked = v; }); upd(); };
			const done = v => { document.removeEventListener('keydown', onKey, true); ov.remove(); resolve(v); };
			const onKey = e => { if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); done(null); } };
			const dlg = h('div', { class: 'sui-dlg', style: 'width:min(520px,94vw)' },
				h('h3', { class: 'sui-dlg-title' }, 'Choose libraries to import'),
				h('div', { class: 'sui-dlg-body' }, filter,
					h('div', { class: 'sui-actions', style: 'margin:0' },
						h('button', { class: 'sui-btn', type: 'button', onclick: setAll(true) }, 'Select all shown'),
						h('button', { class: 'sui-btn', type: 'button', onclick: setAll(false) }, 'Select none')),
					h('div', { class: 'sui-list-rows', style: 'max-height:45vh' }, rows.map(r => r.row)), info),
				h('div', { class: 'sui-dlg-foot' },
					h('button', { class: 'sui-btn', type: 'button', onclick: () => done(null) }, 'Cancel'),
					h('button', { class: 'sui-btn primary', type: 'button', onclick: () => done(rows.filter(r => r.cb.checked).map(r => r.l.name)) }, 'Import')));
			const ov = h('div', { class: 'sui-dlg-overlay' }, dlg);
			document.body.appendChild(ov);
			document.addEventListener('keydown', onKey, true);
		});
	}

	async function importZipBuffer(buf) {
		const K = await modules();
		const { reader, entries, libs } = await listZip(buf);
		if (!libs.size) { await reader.close(); throw new Error('The ZIP contains no .kicad_sym files.'); }
		const existing = await libraryCounts(await connect());
		const list = [...libs].map(([name, files]) => ({ name, count: files.length })).sort((a, b) => a.name.localeCompare(b.name));
		const chosen = await pickLibraries(list, n => existing.has(n) || n === 'Device');
		if (!chosen || !chosen.length) { await reader.close(); return null; }
		return K.importSelectedFromZip({ reader, entries }, chosen.flatMap(n => libs.get(n)), setStatus);   // closes the reader
	}

	async function importFromBuffer(buf, name) {
		if (/\.zip$/i.test(name)) return importZipBuffer(buf);
		const K = await modules();
		return K.importSymbolsFromText(new TextDecoder().decode(buf), name.replace(/\.kicad_sym$/i, '') || 'Imported');
	}

	// ── category ───────────────────────────────────────────────────────
	async function render(el, api) {
		const d = await connect();
		const [libs, used] = await Promise.all([libraryCounts(d), symbolsInUse(d)]);
		const usedByLib = new Map();
		used.forEach(u => usedByLib.set(u.library, (usedByLib.get(u.library) || 0) + 1));
		const total = [...libs.values()].reduce((a, b) => a + b, 0);

		const run = fn => async () => {
			if (busy) return;
			busy = true; api.refresh();
			try { const r = await fn(); if (r) SUI.toast(`Imported: ${r.inserted} new, ${r.updated} updated`, 'ok'); }
			catch (e) { SUI.toast((e && e.message) || String(e), 'err'); }
			finally { busy = false; changed(); api.refresh(); }
		};
		const btn = (label, fn, cls = '', extra = {}) => h('button', Object.assign({ class: 'sui-btn ' + cls, disabled: busy ? true : null, onclick: fn }, extra), label);

		el.append(h('div', { class: 'sui-note' },
			'KiCad symbol libraries used by the Schema view (replace symbol, 🧩 Resolve symbols, KiCad export). The Schema tab\'s “Libraries” dialog ' +
			'imports into the same database. Re-importing a library updates its symbols in place, so existing schematics keep working.\n\n' +
			'Libraries that contain symbols used by a schematic, and the core “Device” library, cannot be deleted. ' +
			'Imported libraries are reference data and are not part of device or board exports (the symbols a schematic uses are embedded in the export).'));

		statusEl = h('div', { class: 'sui-muted' }, busy ? 'Importing…' : `${total.toLocaleString()} symbols in ${libs.size} librar${libs.size === 1 ? 'y' : 'ies'}`);
		const sizeEl = h('span', {});
		statusEl.append(sizeEl);
		if (window.StorageUsage && !busy && total) StorageUsage.measure(['kicadSymbols', 'componentTypes', 'componentTypeKicadSymbols', 'componentTypePins'])
			.then(m => { sizeEl.textContent = ` · ≈ ${StorageUsage.fmt(m.bytes)} on disk (approx.)`; }).catch(() => {});

		const pickFile = () => new Promise(res => {
			const i = document.createElement('input');
			i.type = 'file'; i.accept = '.zip,.kicad_sym';
			i.onchange = () => res(i.files[0] || null);
			i.addEventListener('cancel', () => res(null));
			i.click();
		});
		const actions = h('div', { class: 'sui-actions' },
			btn('Import bundled libraries…', run(async () => {
				setStatus('Downloading…');
				const r = await fetch(BUNDLED);
				if (!r.ok) throw new Error(`Could not download ${BUNDLED} (HTTP ${r.status})`);
				return importZipBuffer(await r.arrayBuffer());
			}), 'primary'),
			btn('Import file…', async () => {
				if (busy) return;
				const f = await pickFile();
				if (f) run(async () => importFromBuffer(await f.arrayBuffer(), f.name))();
			}),
			btn('Import from URL…', async () => {
				if (busy) return;
				const v = await SUI.ask({ title: 'Import from URL', okText: 'Fetch',
					note: 'A .zip with *.kicad_symdir folders, or a single .kicad_sym file. The server must allow cross-origin requests (CORS).',
					fields: [{ name: 'url', label: 'URL', required: true, placeholder: 'https://…/library.zip' }] });
				if (!v) return;
				run(async () => {
					setStatus('Downloading…');
					const r = await fetch(v.url);
					if (!r.ok) throw new Error(`HTTP ${r.status}`);
					return importFromBuffer(await r.arrayBuffer(), v.url.split('?')[0].split('/').pop() || 'Imported');
				})();
			}));

		el.append(h('h4', {}, 'Database'), h('div', { class: 'sui-card' }, statusEl, actions));

		if (used.size) {
			const det = h('details', {}, h('summary', {}, `Symbols in use by schematics (${used.size})`));
			[...used.values()].sort((a, b) => (a.library + a.symbol).localeCompare(b.library + b.symbol)).forEach(u =>
				det.append(h('div', { class: 'sui-muted' }, `${u.library}:${u.symbol} × ${u.components}`)));
			el.append(det);
		}

		el.append(h('h4', {}, 'Libraries'));
		if (!libs.size) el.append(h('div', { class: 'sui-card sui-muted' }, 'No symbols yet. The standard Device library is imported when the Schema tab is first used, or import one above.'));
		const sizes = new Map();
		if (window.StorageUsage && libs.size) StorageUsage.store('kicadSymbols', { groupBy: v => v.library })
			.then(m => sizes.forEach((span, lib) => { if (m.by && m.by[lib] !== undefined) span.textContent = ' · ≈ ' + StorageUsage.fmt(m.by[lib]); })).catch(() => {});

		[...libs].sort((a, b) => a[0].localeCompare(b[0])).forEach(([lib, n]) => {
			const inUse = usedByLib.get(lib) || 0, core = PROTECTED_LIBS.includes(lib);
			const sizeSpan = h('span', {});
			sizes.set(lib, sizeSpan);
			const why = core ? 'Core library: needed by Schema and the resolve rules.' : inUse ? `${inUse} symbol(s) of this library are used by schematics.` : '';
			el.append(h('div', { class: 'sui-card' },
				h('div', { class: 'sui-card-top' },
					h('span', { class: 'sui-card-title' }, lib),
					h('span', { class: 'sui-muted' }, `${n.toLocaleString()} symbols`, sizeSpan),
					core ? h('span', { class: 'sui-badge blue' }, 'core') : null,
					inUse ? h('span', { class: 'sui-badge warn' }, `${inUse} in use`) : null,
					h('span', { class: 'sui-grow' }),
					btn('Delete', async () => {
						if (!(await SUI.confirm(`Delete the library “${lib}” (${n.toLocaleString()} symbols)? You can import it again later.`,
							{ title: 'Delete library', okText: 'Delete', danger: true }))) return;
						try { await deleteLibrary(lib); changed(); SUI.toast(`Deleted ${lib}`, 'ok'); }
						catch (e) { SUI.toast(e.message, 'err'); }
						api.refresh();
					}, 'danger', why ? { disabled: true, title: why } : {})),
				why ? h('div', { class: 'sui-muted' }, why) : null));
		});
	}

	SUI.registerCategory({ id: 'kicad', title: 'Symbol libraries', icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><circle cx="13" cy="12" r="8.5"/><path d="M2 12h7.5M9.5 7.5v9M9.5 10.5L16 6V3M9.5 13.5L16 18v3"/><path d="M16 18l-3.3-.6 1.8-2.4z" fill="currentColor"/></svg>', order: 22, render });
	window.KicadUI = { symbolsInUse: async () => symbolsInUse(await connect()), deleteLibrary };
})();
