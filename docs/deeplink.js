/*
 * Copyright (c) 2025-2026 Taras Greben
 * SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial-pcb-retrace
 * See LICENSE file for details.
 */

(function () {
	'use strict';
	const norm = s => String(s || '').trim().toLowerCase();
	const clip  = (s, n = 80) => { s = String(s); return s.length > n ? s.slice(0, n) + '…' : s; };
	const clean = (s, n = 120) => String(s).replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
	const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
	const CANCEL = Symbol('cancel');

	// 0 matches -> null, 1 -> it, several -> ask the user (CANCEL if they close the dialog)
	async function pick(list, label, desc) {
		if (!list.length) return null;
		if (list.length === 1) return list[0];
		const r = await window.SettingsUI.ask({
			title: `Several ${label}s have this name`, okText: 'Open',
			fields: [{ name: 'i', label, type: 'select', value: '0',
				options: list.map((x, i) => ({ value: String(i), label: clip(desc(x), 100) })) }] });
		return r ? list[+r.i] : CANCEL;
	}

	// true if the BOM form holds something that opening a link would throw away
	function formDirty() {
		const v = id => document.getElementById(id).value.trim();
		const id = v('inp-id'), c = id && bomData.find(x => x.id === id);
		if (!c) return !!(v('inp-label') || v('inp-value') || v('inp-desc'));   // new, unsaved part
		return v('inp-label').toUpperCase() !== c.label || v('inp-value') !== (c.value || '').trim() || v('inp-desc') !== (c.desc || '').trim();
	}

	function missing(what) {
		alert(`${what} was not found in this browser.\nImport the device ZIP first, then open the link again.`);
	}

	const enc = s => encodeURIComponent(s).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
	const toast = (m, t) => window.SettingsUI.toast(m, t);

	const FORMATS = {
		markdown: { label: 'Markdown', fn: (c, u) => `[${clean(c, 200).replace(/[\\`*_{}\[\]()<>#+!|~]/g, '\\$&')}](${u})` },
		html:     { label: 'HTML',     fn: (c, u) => `<a href="${escHtml(u)}">${escHtml(clean(c, 200))}</a>` },
		url:      { label: 'Plain URL', fn: (c, u) => u },
	};

	// ── build / parse ──────────────────────────────────────────────
	function build(t, src) {
		const p = [], add = (k, v) => { if (v !== undefined && v !== null && v !== '') p.push(k + '=' + enc(v)); };
		['dev', 'board', 'view', 'comp', 'net', 'node', 'img'].forEach(k => add(k, t[k]));
		if (t.x !== undefined) { add('x', t.x.toFixed(4)); add('y', t.y.toFixed(4)); if (t.span) add('span', t.span.toFixed(4)); }
		add('src', src);
		return location.origin + location.pathname.replace(/[^/]*$/, 'studio.html') + '#link?' + p.join('&');
	}
	const VIEWS = ['list', 'map', 'nets', 'inspect', 'schema'];

	function parse(hash) {
		if (!hash || !hash.startsWith('#link?') || hash.length > 1500) return null;
		const q = new URLSearchParams(hash.slice(6)), t = {};
		for (const k of ['dev', 'board', 'view', 'comp', 'net', 'node', 'img'])
			if (q.get(k)) t[k] = clean(q.get(k));
		if (t.view && !VIEWS.includes(t.view)) delete t.view;
		for (const k of ['x', 'y', 'span']) { const n = parseFloat(q.get(k)); if (isFinite(n)) t[k] = n; }
		if (t.x !== undefined && t.y !== undefined) { t.x = clamp(t.x, 0, 1); t.y = clamp(t.y, 0, 1); } else { delete t.x; delete t.y; delete t.span; }
		if (t.span !== undefined) t.span = clamp(t.span, 0.001, 1);
		return t.dev ? t : null;
	}

	// ── caption ────────────────────────────────────────────────────
	function caption(t) {
		const c = t.comp && bomData.find(x => norm(x.label) === norm(t.comp));
		let what = '';
		if (t.node) what = `Pin ${t.node}`;
		else if (t.comp) what = t.comp + (c && c.value ? ` (${c.value})` : '') + (t.view === 'schema' ? ', schematic' : '');
		else if (t.net) what = `Net ${t.net}`;
		else if (t.img) what = t.x !== undefined ? `${t.img} image at ${Math.round(t.x * 100)}%, ${Math.round(t.y * 100)}%` : `${t.img} image`;
		const where = t.board ? `${t.board} / ${t.dev}` : t.dev;
		return what ? `${what} — ${where}` : where;
	}

	// ── what is on screen now ──────────────────────────────────────
	const context = () => ({
		dev: (deviceList.find(d => d.id === currentDeviceId) || {}).name,
		board: (bomList.find(b => b.id === currentBomId) || {}).name,
	});
	function mapTarget() {   // centre + visible width of the Images tab, as fractions
		const el = document.querySelector('#map-content .pcb-image'), rec = bomImages.find(i => i.id === currentImgId);
		if (!el || !rec || !el.naturalWidth) return null;
		const vp = document.getElementById('map-viewport'), W = el.naturalWidth, H = el.naturalHeight, s = mapState.scale;
		return { view: 'map', img: rec.name, x: (vp.clientWidth / 2 - mapState.x) / s / W,
			y: (vp.clientHeight / 2 - mapState.y) / s / H, span: vp.clientWidth / s / W };
	}

	// ── dialog ─────────────────────────────────────────────────────
	async function openDialog(t) {
		const SUI = window.SettingsUI, base = Object.assign(context(), t);
		if (!base.dev) return toast('Select a device first', 'err');
		const last = await AppSettings.get('deeplink.format', 'markdown');
		const src = await AppSettings.get('deeplink.src.' + base.dev, '');
		const hasPos = base.x !== undefined;
		const mk = v => { const x = Object.assign({}, base); if (v.pos === false) { delete x.x; delete x.y; delete x.span; } return build(x, v.src); };
		const cap = v => (v.pos === false && !v.caption.trim()) ? caption(Object.assign({}, base, { x: undefined })) : v.caption;
		return SUI.ask({
			title: 'Copy link', okText: 'Copy',
			fields: [
				{ type: 'note', text: 'Anyone who can read the hyperlink will see the device, board, component and net names in this link.' },
				{ name: 'caption', label: 'Caption', value: caption(base) },
				{ name: 'format', label: 'Format', type: 'select', value: last,
					options: Object.entries(FORMATS).map(([k, f]) => ({ value: k, label: f.label })),
					hintFn: v => FORMATS[v.format].fn(cap(v), mk(v)) },
				hasPos ? { name: 'pos', label: 'Include image position', type: 'checkbox', value: true } : null,
			].filter(Boolean),
			onSubmit: async v => {
				const text = FORMATS[v.format].fn(cap(v), mk(v));
				if (v.format === 'html' && window.ClipboardItem)
					await navigator.clipboard.write([new ClipboardItem({
						'text/plain': new Blob([text], { type: 'text/plain' }), 'text/html': new Blob([text], { type: 'text/html' }) })]);
				else await navigator.clipboard.writeText(text);
				await AppSettings.set('deeplink.format', v.format, 'deeplink');
				await AppSettings.set('deeplink.src.' + base.dev, v.src || '', 'deeplink');
				toast('Link copied', 'ok');
			},
		});
	}

	// ── navigation ─────────────────────────────────────────────────
	async function go(t) {
		if (formDirty() && !(await confirmAction('Opening this link discards the component form you are editing.', 'Open link'))) return;

		const dev = await pick(deviceList.filter(d => norm(d.name) === norm(t.dev)), 'device', d => `${d.name} (${d.id.slice(0, 8)})`);
		if (dev === CANCEL) return;
		if (!dev) return missing(`Device “${clip(t.dev)}”`);

		let board = null;
		if (t.board) {
			const boards = (await db.getProjectsByDevice(dev.id)).filter(b => norm(b.name) === norm(t.board));
			board = await pick(boards, 'board', b => `${b.name} (${b.id.slice(0, 8)})`);
			if (board === CANCEL) return;
			if (!board) return missing(`Board “${clip(t.board)}” of “${clip(dev.name)}”`);
		}
		await selectDeviceBoard(dev.id, board && board.id);

		if (t.view === 'schema') { schemaSelect = { comp: t.comp, net: t.net }; return switchView('schema'); }

		if (t.img) {
			const img = await pick(bomImages.filter(i => norm(i.name) === norm(t.img)), 'image', i => `${i.name} (${i.id.slice(0, 8)})`);
			if (img === CANCEL) return;
			if (!img) return toast(`Image “${clip(t.img)}” not found`, 'err');
			if (currentImgId !== img.id) skipNextFit = true;
			switchView('map');
			await showImage(img.id);
			if (t.x !== undefined) {
				const bmp = await createImageBitmap(img.blob), W = bmp.width, H = bmp.height; bmp.close();
				const vp = document.getElementById('map-viewport'), vw = vp.clientWidth, vh = vp.clientHeight;
				const raw = t.span ? vw / (t.span * W) : Math.min(vw / W, vh / H) * 4;
				const scale = clamp(raw, 0.1, 10);            // the same range the wheel handler allows
				mapState = { scale, x: vw / 2 - t.x * W * scale, y: vh / 2 - t.y * H * scale, isDragging: false, startX: 0, startY: 0 };
				updateTransform(); renderPins();
			}
			return;
		}
		if (t.net) {
			const net = (await db.getNets()).find(n => n.projectId === currentBomId && norm(n.name) === norm(t.net));
			if (!net) return toast(`Net “${clip(t.net)}” not found`, 'err');
			if (t.view === 'nets') return switchView('nets');
			switchView('inspect');
			return inspector.loadNet(net);
		}
		if (t.comp) {
			const c = bomData.find(x => norm(x.label) === norm(t.comp));
			if (!c) return toast(`Component “${clip(t.comp)}” not found`, 'err');
			if (t.view === 'map' && c.imgId && c.x !== undefined) return locateComponent(c.imgId, c.x, c.y);
			switchView('list');
			fillFormFromData(c);
			document.querySelectorAll('tbody tr').forEach(r => r.classList.toggle('editing', r.dataset.id === c.id));
			document.querySelector(`#bom-body tr[data-id="${CSS.escape(c.id)}"]`)?.scrollIntoView({ block: 'center' });
			return;
		}
		switchView(t.view || 'list');
	}

	// Returns true when the URL carried a link (so the caller skips other startup navigation).
	async function handleLocation() {
		if (window.top !== window.self) return false;   // never act on links inside a frame
		const t = parse(location.hash);
		if (!t) return false;
		history.replaceState(history.state, '', location.pathname + location.search);   // refresh must not re-trigger
		try { await go(t); } catch (e) { console.error('[deeplink]', e); toast('Could not open the link', 'err'); }
		return true;
	}
	window.addEventListener('hashchange', handleLocation);

	window.DeepLink = { build, parse, caption, openDialog, handleLocation, go, FORMATS,
		fromMap: () => { const t = mapTarget(); t ? openDialog(t) : toast('Open an image first', 'err'); },
		fromBomForm: () => { const l = document.getElementById('inp-label').value.trim(); l ? openDialog({ comp: l }) : toast('Enter or select a reference first', 'err'); } };
})();
