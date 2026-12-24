/*
 * Copyright (c) 2025-2026 Taras Greben
 * SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial-pcb-retrace
 * See LICENSE file for details.
 */

/*
 * storage-usage.js - Rough size of the data kept in IndexedDB, per object store / per content group.
 * Requires db-core.js. settings-ui.js is optional (adds Settings -> Storage).
 *
 * IndexedDB cannot report the size of a store, so it is ESTIMATED by walking the records and adding up
 * blob sizes, typed-array lengths and string lengths. Indexes and the browser's own compression are not
 * included: treat the numbers as "roughly". Big uniform stores (markings ...) are sampled.
 *
 *	await StorageUsage.measure(['partMarkings']) -> { bytes, rows, approx }
 *	await StorageUsage.store('images', { groupBy: v => v.boardId }) -> { bytes, rows, approx, by }
 *	StorageUsage.invalidate('packages')	call after a store was changed (no args = everything)
 *	StorageUsage.fmt(bytes)		"12.3 MB"
 */
(function () {
	'use strict';

	const SAMPLE = 5000;   // rows read exactly before extrapolating (not used for images or grouped scans)

	const GROUPS = [
		{ id: 'images', title: 'Photos', stores: ['images'],
			note: 'Board photos are usually the largest part. Free space by deleting images (Images tab → ✎) or boards / devices.' },
		{ id: 'projects', title: 'Devices, boards, BOM, nets', stores: ['devices', 'boards', 'components', 'nets', 'overlappedImages'] },
		{ id: 'schematics', title: 'Schematic layouts', stores: ['schemas', 'schemaComponents'] },
		{ id: 'kicad', title: 'Symbol libraries (KiCad)', stores: ['kicadSymbols', 'componentTypes', 'componentTypeKicadSymbols', 'componentTypePins', 'symbolTypes', 'pinDirections'], manage: 'kicad' },
		{ id: 'markings', title: 'Part markings', stores: ['partMarkings'], manage: 'markings' },
		{ id: 'packages', title: 'Packages', stores: ['packages'], manage: 'packages' },
		{ id: 'ai', title: 'AI profiles and request log', stores: ['aiProviders', 'aiProfiles', 'aiTasks', 'aiTaskRouting', 'aiUsageLog', 'aiJobs'], manage: 'ai' },
		{ id: 'security', title: 'Credential vault', stores: ['vaults', 'secrets', 'secretRefs'], manage: 'security' },
		{ id: 'sync', title: 'Sync (temporary downloads)', stores: ['syncStaging'] },
		{ id: 'settings', title: 'Settings', stores: ['settings'] },
	];

	const connect = () => window.PcbDbCore.connect();
	const req = r => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
	const getAll = async (d, s) => d.objectStoreNames.contains(s) ? req(d.transaction(s, 'readonly').objectStore(s).getAll()) : [];

	function fmt(n) {
		if (!n) return '0 B';
		const u = ['B', 'KB', 'MB', 'GB'];
		let i = 0;
		while (n >= 1024 && i < 3) { n /= 1024; i++; }
		return (i === 0 || n >= 100 ? Math.round(n) : n.toFixed(1)) + ' ' + u[i];
	}

	function sizeOf(v, seen) {
		switch (typeof v) {
			case 'string': return v.length;
			case 'number': return 8;
			case 'boolean': return 1;
			case 'undefined': return 0;
		}
		if (v === null) return 0;
		if (v instanceof Blob) return v.size;
		if (v instanceof ArrayBuffer || ArrayBuffer.isView(v)) return v.byteLength;
		if (typeof CryptoKey !== 'undefined' && v instanceof CryptoKey) return 64;
		seen = seen || new Set();
		if (seen.has(v)) return 0;
		seen.add(v);
		let n = 0;
		if (Array.isArray(v)) { for (const x of v) n += sizeOf(x, seen) + 1; return n; }
		for (const k in v) n += k.length + sizeOf(v[k], seen);
		return n;
	}

	// ── measuring ──────────────────────────────────────────────────────
	const cache = new Map();   // store -> { bytes, rows, approx, by }
	let gen = 0;

	async function store(name, { groupBy = null, force = false } = {}) {
		const hit = cache.get(name);
		if (hit && !force && (!groupBy || hit.by)) return hit;
		const d = await connect();
		if (!d.objectStoreNames.contains(name)) return { bytes: 0, rows: 0, approx: false, by: null };
		const st = d.transaction(name, 'readonly').objectStore(name);
		const full = !!groupBy || name === 'images';
		const out = await new Promise((res, rej) => {
			let rows = 0, n = 0, bytes = 0;
			const by = groupBy ? {} : null;
			const cr = st.count();
			cr.onsuccess = () => { rows = cr.result; };
			const cur = st.openCursor();
			cur.onsuccess = e => {
				const c = e.target.result;
				if (!c || (!full && n >= SAMPLE)) {
					const approx = !!c;
					if (approx && n) bytes = bytes / n * rows;
					return res({ bytes, rows, approx, by });
				}
				const s = sizeOf(c.value) + (typeof c.key === 'string' ? c.key.length : 8);
				bytes += s; n++;
				if (by) { const k = groupBy(c.value); const kk = k === undefined || k === null ? '?' : k; by[kk] = (by[kk] || 0) + s; }
				c.continue();
			};
			cur.onerror = () => rej(cur.error);
		});
		cache.set(name, out);
		return out;
	}

	async function measure(names, opts) {
		const parts = await Promise.all(names.map(n => store(n, opts)));
		return { bytes: parts.reduce((s, p) => s + p.bytes, 0), rows: parts.reduce((s, p) => s + p.rows, 0), approx: parts.some(p => p.approx) };
	}

	function invalidate(...names) {
		gen++;
		if (!names.length) cache.clear(); else names.forEach(n => cache.delete(n));
	}

	async function browserFigures() {
		const s = navigator.storage;
		if (!s || !s.estimate) return null;
		const e = await s.estimate();
		let persisted = null;
		try { persisted = s.persisted ? await s.persisted() : null; } catch (_) {}
		return { usage: e.usage || 0, quota: e.quota || 0, idb: e.usageDetails ? e.usageDetails.indexedDB : null, persisted };
	}

	// ── Settings -> Storage ────────────────────────────────────────────
	async function render(el, api) {
		const SUI = window.SettingsUI, h = SUI.h;
		const my = ++gen;
		const d = await connect();
		const present = new Set(d.objectStoreNames);
		const known = new Set(GROUPS.flatMap(g => g.stores));
		const groups = GROUPS.map(g => Object.assign({}, g, { stores: g.stores.filter(s => present.has(s)) })).filter(g => g.stores.length);
		const other = [...present].filter(n => !known.has(n));
		if (other.length) groups.push({ id: 'other', title: 'Other', stores: other });

		el.append(h('div', { class: 'sui-note' },
			'Everything PCB ReTrace stores lives in this browser (IndexedDB). The sizes below are estimates of the stored data: ' +
			'indexes and the browser\'s own compression are not counted, and large tables are sampled. ' +
			'Deleting data frees the space lazily, so the browser figure may drop only after a while.'));

		// browser totals
		const browserBox = h('div', { class: 'sui-card' }, h('div', { class: 'sui-muted' }, 'Reading browser figures…'));
		el.append(h('h4', {}, 'This site in your browser'), browserBox);
		browserFigures().then(f => {
			if (!f) { browserBox.replaceChildren(h('div', { class: 'sui-muted' }, 'This browser does not report storage usage.')); return; }
			const pct = f.quota ? Math.round(f.usage / f.quota * 100) : 0;
			const kids = [h('div', {}, h('strong', {}, fmt(f.usage)), ` used of ${fmt(f.quota)} available (${pct}%), all data of this site`)];
			if (f.idb) kids.push(h('div', { class: 'sui-muted' }, `of which IndexedDB: ${fmt(f.idb)}`));
			const act = h('div', { class: 'sui-actions' });
			if (f.persisted === true) kids.push(h('div', { class: 'sui-muted' }, '✔ Persistent storage is granted: the browser will not evict your data when space runs low.'));
			else if (f.persisted === false && navigator.storage.persist) {
				kids.push(h('div', { class: 'sui-muted' }, 'Persistent storage is not granted: under storage pressure the browser may delete this site\'s data.'));
				act.append(h('button', { class: 'sui-btn', onclick: async () => {
					const ok = await navigator.storage.persist();
					SUI.toast(ok ? 'Persistent storage granted' : 'The browser did not grant persistent storage', ok ? 'ok' : 'err');
					api.refresh();
				} }, 'Request persistent storage'));
			}
			act.append(h('button', { class: 'sui-btn', onclick: () => { invalidate(); api.refresh(); } }, 'Recalculate'));
			browserBox.replaceChildren(...kids, act);
		}).catch(() => {});

		// groups
		el.append(h('h4', {}, 'By content'));
		const cards = groups.map(g => {
			const size = h('strong', {}, '…');
			const meta = h('span', { class: 'sui-muted' }, '');
			const bar = h('div', { style: 'width:0;height:100%;background:#2563eb;transition:width .3s' });
			const det = h('div', { class: 'sui-muted', style: 'margin-top:.4rem' });
			const card = h('div', { class: 'sui-card' },
				h('div', { class: 'sui-card-top' }, h('span', { class: 'sui-card-title' }, g.title), size, meta, h('span', { class: 'sui-grow' }),
					g.manage ? h('button', { class: 'sui-btn', onclick: () => SUI.open(g.manage) }, 'Manage') : null),
				h('div', { style: 'height:6px;background:#e2e8f0;border-radius:3px;overflow:hidden;margin-top:.4rem' }, bar),
				g.note ? h('div', { class: 'sui-muted', style: 'margin-top:.4rem' }, g.note) : null, det);
			el.append(card);
			return { g, size, meta, bar, det };
		});

		const devBox = h('div', {});
		el.append(h('h4', {}, 'Photos by device and board'), devBox);

		(async () => {
			const totals = [];
			let imgBy = null;
			for (const c of cards) {
				const parts = [];
				for (const s of c.g.stores) {
					if (my !== gen) return;
					const m = await store(s, s === 'images' ? { groupBy: v => v.boardId } : {});
					if (s === 'images') imgBy = m.by;
					parts.push([s, m]);
				}
				const bytes = parts.reduce((a, [, m]) => a + m.bytes, 0), rows = parts.reduce((a, [, m]) => a + m.rows, 0);
				c.bytes = bytes;
				totals.push(bytes);
				c.size.textContent = '≈ ' + fmt(bytes);
				c.meta.textContent = `· ${rows.toLocaleString()} records`;
				if (c.g.stores.length > 1) c.det.textContent = parts.filter(([, m]) => m.rows).map(([s, m]) => `${s}: ${fmt(m.bytes)} (${m.rows.toLocaleString()})`).join(' · ');
			}
			const total = totals.reduce((a, b) => a + b, 0) || 1;
			cards.forEach(c => { c.bar.style.width = Math.max(1, Math.round(c.bytes / total * 100)) + '%'; });

			// photos per board
			const [boards, devices] = await Promise.all([getAll(d, 'boards'), getAll(d, 'devices')]);
			const devName = Object.fromEntries(devices.map(x => [x.id, x.name]));
			const boardInfo = Object.fromEntries(boards.map(b => [b.id, `${devName[b.deviceId] || '(no device)'} / ${b.name}`]));
			const rows = Object.entries(imgBy || {}).sort((a, b) => b[1] - a[1]).slice(0, 15);
			if (my !== gen) return;
			devBox.replaceChildren(...(rows.length ? rows.map(([id, bytes]) =>
				h('div', { class: 'sui-card sui-card-top' }, h('span', {}, boardInfo[id] || 'Photos of a deleted board'), h('span', { class: 'sui-grow' }), h('strong', {}, fmt(bytes))))
				: [h('div', { class: 'sui-muted' }, 'No photos stored.')]));
		})().catch(e => console.warn('[storage]', e));
	}

	if (window.SettingsUI) window.SettingsUI.registerCategory({ id: 'storage', title: 'Storage', icon: '💾', order: 95, render });

	window.StorageUsage = { GROUPS, fmt, sizeOf, store, measure, invalidate, browserFigures };
})();
