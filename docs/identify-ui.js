/*
 * Copyright (c) 2025-2026 Taras Greben
 * SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial-pcb-retrace
 * See LICENSE file for details.
 */

/*
 * identify-ui.js - "Identify with AI" modal for the BOM editor.
 *   IdentifyUI.open({ ref, value, desc, imgId, x, y, boardId, componentId, onApply({value?, desc?}) })
 *
 * Stages: 1 crops (select / zoom / pan) -> 2 review (exactly what is sent, and where) -> 3 sending -> 4 result (editable).
 * Nothing is sent before the user presses "Send"; nothing is written to the BOM before "Apply",
 * and Apply only fills the form fields (the user still saves).
 * Uses studio.js globals: bomImages, ImageGraph, cvManager, db, inspector, NavManager.
 */
(function () {
	'use strict';
	const SUI = window.SettingsUI, h = SUI.h, C = window.IdentifyCore;
	const HIST = 'identify-modal', TASK = 'component-id', SIZE = 320;
	const HOSTED_NOTE = 'Hosted AI service: the provider receives these images and the prompt and handles them under its own terms. ' +
		'Retention, logging and use for model training differ by provider and plan, and free tiers often allow training use. ' +
		'OpenRouter also forwards the request to the model vendor you chose, so both sets of terms apply. ' +
		'Avoid sending boards you consider sensitive unless you have checked the terms.';
	const OWN_NOTE = 'Custom / Open WebUI endpoint: the images go to the server you configured. They stay private only if you operate that server yourself.';

	const CSS = `
.idf-overlay{position:fixed;inset:0;z-index:1150;display:flex;align-items:center;justify-content:center;background:rgba(15,23,42,.6);font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;color:#1e293b;font-size:14px}
.idf-overlay *{box-sizing:border-box}
.idf-panel{width:min(1000px,98vw);height:min(780px,95vh);background:#f8fafc;border-radius:.6rem;display:flex;flex-direction:column;overflow:hidden;box-shadow:0 10px 40px rgba(0,0,0,.4)}
.idf-head{display:flex;align-items:center;gap:.5rem;padding:.5rem .9rem;background:#fff;border-bottom:1px solid #e2e8f0;flex-shrink:0}
.idf-head h3{margin:0;font-size:1rem;flex:1}
.idf-x{background:none;border:none;font-size:1.5rem;cursor:pointer;color:#64748b;line-height:1;padding:0 .3rem}
.idf-body{flex:1;overflow-y:auto;padding:1rem;min-height:0}
.idf-foot{display:flex;align-items:center;gap:.5rem;padding:.6rem .9rem;background:#fff;border-top:1px solid #e2e8f0;flex-shrink:0;flex-wrap:wrap}
.idf-foot .sui-grow{min-width:0}
.idf-bar{display:flex;gap:.4rem;align-items:center;flex-wrap:wrap;margin-bottom:.8rem}
.idf-bar input[type=range]{flex:1;min-width:120px}
.idf-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(250px,1fr));gap:.7rem}
.idf-card{background:#fff;border:1px solid #e2e8f0;border-radius:.5rem;padding:.6rem}
.idf-card.off{opacity:.55}
.idf-card-top{display:flex;align-items:center;gap:.4rem;flex-wrap:wrap;margin-bottom:.4rem}
.idf-canvas{display:block;width:100%;max-width:320px;aspect-ratio:1;border:1px solid #cbd5e1;border-radius:.35rem;touch-action:none;cursor:grab;background:#808080;margin:0 auto}
.idf-row{display:flex;gap:.4rem;align-items:center;margin-top:.4rem}
.idf-row input[type=range]{flex:1}
.idf-thumbs{display:flex;gap:.5rem;flex-wrap:wrap}
.idf-thumbs figure{margin:0;width:120px}
.idf-thumbs img{width:120px;height:120px;object-fit:cover;border:1px solid #cbd5e1;border-radius:.3rem;background:#808080}
.idf-thumbs figcaption{font-size:.7rem;color:#64748b;word-break:break-word}
.idf-pre{white-space:pre-wrap;font-size:.75rem;background:#0f172a;color:#e2e8f0;padding:.6rem;border-radius:.4rem;max-height:260px;overflow:auto}
.idf-form{display:grid;grid-template-columns:repeat(12,minmax(0,1fr));gap:.5rem .6rem;align-items:start}
.idf-c2{grid-column:span 2}.idf-c3{grid-column:span 3}.idf-c4{grid-column:span 4}.idf-c12{grid-column:1/-1}
/* studio.html styles every input with height:100%; inside these grids that stretched the boxes over their labels and hints */
.idf-overlay input:not([type=checkbox]),.idf-overlay select{height:auto;padding:.3rem .45rem;font-size:.9rem;line-height:1.3;box-sizing:border-box;width:100%}
.idf-overlay input[type=checkbox]{width:auto;height:auto;margin:.2rem 0 0;flex:none}
.idf-overlay .sui-field label{margin:0 0 .15rem;line-height:1.2}
.idf-overlay .sui-hint{line-height:1.3}
.idf-fill{display:grid;grid-template-columns:auto minmax(0,1fr);gap:.4rem .5rem;align-items:start}
.idf-fill label{text-transform:none;font-size:.85rem;font-weight:400;color:#1e293b;margin:0;display:inline}
.idf-tag{font-size:.72rem;padding:0 .4rem;border-radius:.6rem;background:#f1f5f9;color:#475569}
.idf-tag.bad{background:#fef3c7;color:#b45309;font-weight:700}
.idf-chip{display:inline-flex;gap:.4rem;align-items:center}
.idf-chip.sel .idf-tag{background:rgba(255,255,255,.25);color:#fff}
.idf-chip.sel .idf-tag.bad{background:#fde68a;color:#92400e}
.idf-section{margin-bottom:1rem}
.idf-section>h4{margin:0 0 .4rem;font-size:.78rem;text-transform:uppercase;letter-spacing:.04em;color:#64748b}
.idf-chips{display:flex;gap:.35rem;flex-wrap:wrap;margin-top:.3rem}
.idf-chip{border:1px solid #cbd5e1;background:#fff;border-radius:1rem;padding:.2rem .7rem;font-size:.8rem;cursor:pointer;color:#334155}
.idf-chip:hover{border-color:#2563eb;color:#2563eb}
.idf-chip.ok{border-color:#16a34a}
.idf-chip.sel{background:#2563eb;border-color:#2563eb;color:#fff}
.idf-pkg{display:flex;gap:.7rem;align-items:flex-start;flex-wrap:wrap}
.idf-pkg-pic{width:150px;height:150px;flex:none;background:#fff;border:1px solid #cbd5e1;border-radius:.4rem;display:flex;align-items:center;justify-content:center;padding:4px}
.idf-pkg-pic svg{width:100%;height:100%}
.idf-pkg-side{flex:1;min-width:180px}
.idf-pkg-th{width:56px;height:56px;flex:none;background:#fff;border:1px solid #e2e8f0;border-radius:.3rem;padding:2px}
.idf-pkg-th svg{width:100%;height:100%}
.idf-photos figure{width:150px;cursor:zoom-in}
.idf-photos img{width:150px;height:150px}
.idf-photos figure.big{width:min(100%,560px);cursor:zoom-out}
.idf-photos figure.big img{width:100%;height:auto;aspect-ratio:1}
@media (max-width:700px){.idf-c2,.idf-c3{grid-column:span 6}.idf-c4{grid-column:1/-1}.idf-panel{width:100vw;height:100dvh;border-radius:0}.idf-body{padding:.6rem}}`;
	let cssDone = false;
	function injectCss() {
		if (cssDone) return;
		const s = document.createElement('style'); s.textContent = CSS; document.head.appendChild(s); cssDone = true;
	}

	let overlay = null, st = null, el = {};

	// ── slider mapping: 1% .. 50% of the source image's longer side, logarithmic ──
	const fracToSlider = f => Math.max(0, Math.min(100, Math.round(100 * Math.log(f / 0.01) / Math.log(50))));
	const sliderToFrac = t => 0.01 * Math.pow(50, t / 100);

	// ── shell ──────────────────────────────────────────────────────────
	function build() {
		el.title = h('h3', {}, '');
		el.body = h('div', { class: 'idf-body' });
		el.foot = h('div', { class: 'idf-foot' });
		overlay = h('div', { class: 'idf-overlay', id: 'idf-overlay' },
			h('div', { class: 'idf-panel', role: 'dialog' },
				h('div', { class: 'idf-head' }, el.title, h('button', { class: 'idf-x', title: 'Close', onclick: close }, '×')),
				el.body, el.foot));
		document.body.appendChild(overlay);
	}
	const setTitle = t => { el.title.textContent = t; };
	const setBody = (...n) => { el.body.replaceChildren(...n.flat().filter(Boolean)); el.body.scrollTop = 0; };
	const setFoot = (...n) => { el.foot.replaceChildren(...n.flat().filter(Boolean)); };
	const btn = (label, fn, cls = '', extra = {}) => h('button', Object.assign({ class: 'sui-btn ' + cls, onclick: fn }, extra), label);
	const live = me => st === me && !me.closed;

	// Start the background imports when the dialog is used (no-op if the data is already there or was deleted on purpose).
	function warmReference() {
		[window.MarkingDB, window.PackageDB].forEach(m => { if (m && m.ensureLoaded) m.ensureLoaded().catch(() => {}); });
	}

	// Picture of the package named in a field, plus clickable alternatives. onPick(name) writes the name back to the field.
	function packageBox({ getName, getType, getPins, onPick }) {
		const PD = window.PackageDB;
		const pic = h('div', { class: 'idf-pkg-pic' });
		const info = h('div', { class: 'sui-muted' });
		const alts = h('div', { class: 'idf-chips' });
		const el = h('div', { class: 'idf-pkg' }, pic, h('div', { class: 'idf-pkg-side' }, info, alts));
		let seq = 0, timer = null, chosen = null;
		const norm = s => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
		async function update() {
			const s = ++seq, name = String(getName() || '').trim();
			pic.replaceChildren(); alts.replaceChildren();
			if (!PD) { info.textContent = 'The package database module is not loaded.'; return; }
			if (!name) { info.textContent = 'Enter a package (for example SOT-23 or 0603) to see its footprint.'; return; }
			let n = 0, hits = [];
			try { n = await PD.count(); if (n) hits = await PD.find(name, { type: getType(), pins: getPins(), limit: 8 }); }
			catch (e) { console.warn('[identify] package lookup failed', e); }
			if (s !== seq) return;
			if (!n) { info.textContent = PD.busy() ? 'The package database is being imported in the background — it will be available in a moment.'
				: 'The package database is empty. Import it in Settings → Packages.'; return; }
			if (!hits.length) { info.textContent = `No footprint found for “${name}”.`; return; }
			const top = hits.find(x => x.id === chosen) || hits[0];
			pic.innerHTML = PD.svg(top);
			info.textContent = `${top.name} · ${top.padCount} pads` + (top.pitchMm ? ` · pitch ${top.pitchMm} mm` : '') +
				` · ${top.widthMm} × ${top.heightMm} mm · KiCad ${top.library}`;
			info.title = top.description || '';
			hits.forEach(r => alts.append(h('button', { type: 'button', class: 'idf-chip' + (r.id === top.id ? ' sel' : ''), title: `${r.library} — ${r.description || ''}`,
				onclick: () => { chosen = r.id; if (norm(r.label) !== norm(getName())) onPick(r.label); else update(); } }, r.name)));
		}
		return { el, update, schedule() { clearTimeout(timer); timer = setTimeout(update, 250); } };
	}

	// Esc goes one step back; on the first step (choose images) it is left to the app, which closes the dialog.
	function prevStep(me) {
		switch (me.stage) {
			case 'review': case 'search': return stageCrops;
			case 'result': return me.fromDb ? stageSearch : stageReview;
			case 'error': return stageReview;
			case 'sending': return () => { if (me.abort) me.abort.abort(); };   // send() returns to the review step on cancel
			default: return null;   // 'crops', 'load'
		}
	}
	function onEsc(e) {
		if (e.key !== 'Escape' || !st || !overlay) return;
		if (document.querySelector('.sui-dlg-overlay') || SUI.isOpen()) return;   // a dialog on top handles its own Esc
		// An enlarged photo is closed first; only the next Esc goes back a step.
		const zoomed = overlay.querySelectorAll('.idf-photos figure.big');
		if (zoomed.length) {
			e.preventDefault(); e.stopPropagation();
			zoomed.forEach(f => f.classList.remove('big'));
			return;
		}
		const back = prevStep(st);
		if (!back) return;
		e.preventDefault(); e.stopPropagation();
		back();
	}

	// The crops the user selected, so a marking (typed or read by the AI) can be checked against the real photo. Click = enlarge.
	function photoStrip(me) {
		const row = h('div', { class: 'idf-thumbs idf-photos' }, h('span', { class: 'sui-muted' }, 'Preparing the photos…'));
		const box = h('div', { class: 'idf-section' }, h('h4', {}, 'Photos of the component (click to enlarge)'), row);
		(async () => {
			try {
				if (!me.crops) me.crops = await makeCrops(me);
				if (!live(me) || !me.crops) return;
				row.replaceChildren(...(me.crops.length ? me.crops.map((c, i) => {
					const fig = h('figure', { onclick: () => fig.classList.toggle('big') },
						h('img', { src: c.url, alt: c.name }), h('figcaption', {}, `${i + 1}. ${c.name}`));
					return fig;
				}) : [h('span', { class: 'sui-muted' }, 'No image is selected (go back and tick at least one).')]));
			} catch (e) { row.textContent = 'Could not prepare the photos.'; console.warn('[identify] photos', e); }
		})();
		return box;
	}

	function teardown() {
		if (!st) return;
		const me = st;
		me.closed = true;
		if (me.abort) me.abort.abort();
		clearInterval(me.timer);
		revokeCrops(me);
		Object.values(me.bmps || {}).forEach(b => { try { b.close && b.close(); } catch (_) {} });
		st = null;
	}
	function hide() { document.removeEventListener('keydown', onEsc, true); teardown(); if (overlay) { overlay.remove(); overlay = null; } el = {}; }
	function close() { if (history.state && history.state.context === HIST) history.back(); else hide(); }
	window.addEventListener('popstate', () => { if (overlay && !(history.state && history.state.context === HIST)) hide(); });

	function revokeCrops(me) {
		(me.crops || []).forEach(c => { try { URL.revokeObjectURL(c.url); } catch (_) {} });
		me.crops = null;
	}

	// ── open / load ────────────────────────────────────────────────────
	async function open(opts) {
		if (!window.AI || !window.AIDB || !C) { SUI.toast('AI is not available in this build.', 'err'); return; }
		if (!opts || !opts.imgId || !isFinite(opts.x) || !isFinite(opts.y)) {
			SUI.toast('Click the component on an image first (Images tab), then press ✨.', 'err'); return;
		}
		SUI.ensureCss(); injectCss();
		warmReference();
		hide();
		const me = st = { opts, closed: false, stage: 'load', bmps: {}, dims: {}, cards: [], crops: null, hint: '', profileId: '', filterTouched: false };
		build();
		document.addEventListener('keydown', onEsc, true);
		if (typeof NavManager !== 'undefined' && NavManager.pushState) NavManager.pushState(HIST);
		setTitle(`Identify ${opts.ref || 'component'} with AI`);
		busy('Locating the component in your photos…');
		try { await load(me); }
		catch (e) { console.error('[identify]', e); if (live(me)) fatal(e); return; }
		if (live(me)) stageCrops();
	}

	async function load(me) {
		const o = me.opts, imgs = bomImages;
		if (!imgs.find(i => i.id === o.imgId)) throw new Error('The image this component was placed on was not found.');
		const paths = await ImageGraph.solvePaths(o.imgId, cvManager, db);
		let back = new Set();
		try { if (window.inspector) { window.inspector.backImagesCache = null; back = await window.inspector.detectBackImages(); } }
		catch (e) { console.warn('[identify] side detection failed, assuming one side', e); }
		for (const id of [o.imgId, ...paths.map(p => p.id)]) {
			const rec = imgs.find(i => i.id === id);
			if (!rec || !rec.blob) continue;
			try {
				const b = await createImageBitmap(rec.blob);
				if (me.closed) { b.close && b.close(); return; }
				me.bmps[id] = b; me.dims[id] = { w: b.width, h: b.height };
			} catch (e) { console.warn('[identify] could not decode image', id, e); }
		}
		if (!me.dims[o.imgId]) throw new Error('Could not read the source image.');
		me.cards = C.buildCandidates({ srcId: o.imgId, x: o.x, y: o.y, images: imgs, paths: paths.filter(p => me.dims[p.id]), dims: me.dims, backIds: back });
		me.baseSide = Math.max(me.dims[o.imgId].w, me.dims[o.imgId].h);
		me.areaSrc = C.DEFAULT_FRAC * me.baseSide;
		me.center = { x: o.x, y: o.y };
	}

	function busy(msg, withCancel) {
		const me = st;
		setBody(h('div', { class: 'sui-note' }, h('span', { id: 'idf-busy', style: 'white-space:pre-line' }, msg)));
		setFoot(h('span', { class: 'sui-grow' }), withCancel ? btn('Cancel', withCancel) : null);
		return me;
	}
	function fatal(e) {
		setBody(h('div', { class: 'sui-err' }, (e && e.message) || String(e)));
		setFoot(h('span', { class: 'sui-grow' }), btn('Close', close));
	}

	// ── stage 1: crops ─────────────────────────────────────────────────
	const selected = me => me.cards.filter(c => c.selected);
	const winOf = (me, card) => C.windowFor(card, me.center, me.areaSrc);

	function drawCard(me, card) {
		if (!card.ui) return;
		const win = winOf(me, card), bmp = me.bmps[card.imgId];
		if (!win || !bmp) return;
		const ctx = card.ui.canvas.getContext && card.ui.canvas.getContext('2d');
		if (ctx) C.drawCrop(ctx, bmp, win, SIZE);
		card.ui.info.textContent = `${Math.round(win.side)} × ${Math.round(win.side)} px` + (card.isSource ? '' : ` · ${card.scale.toFixed(2)}× the source`) + (card.zoom !== 1 ? ` · zoom ${card.zoom.toFixed(2)}×` : '');
	}
	const redrawAll = me => me.cards.forEach(c => drawCard(me, c));

	function cardEl(me, card, refreshFoot) {
		const canvas = h('canvas', { width: SIZE, height: SIZE, class: 'idf-canvas', title: 'Scroll or pinch to zoom, drag to move' });
		const info = h('div', { class: 'sui-muted' });
		card.ui = { canvas, info };
		const chk = h('input', { type: 'checkbox', 'aria-label': 'Send this image' });
		chk.checked = card.selected;
		const root = h('div', { class: 'idf-card' + (card.selected ? '' : ' off') });
		chk.addEventListener('change', () => { card.selected = chk.checked; root.classList.toggle('off', !card.selected); revokeCrops(me); refreshFoot(); });
		const setZoom = z => { card.zoom = Math.max(0.25, Math.min(8, z)); revokeCrops(me); drawCard(me, card); };
		// Same gestures as the spyglass in the BOM editor: wheel / two-finger pinch zooms, one pointer drags.
		const pointers = new Map();
		let pinch = 0;
		canvas.addEventListener('wheel', e => {
			e.preventDefault(); e.stopPropagation();
			setZoom(card.zoom * Math.exp(-Math.max(-100, Math.min(100, e.deltaY)) * 0.002));
		}, { passive: false });
		canvas.addEventListener('pointerdown', e => {
			pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
			try { canvas.setPointerCapture(e.pointerId); } catch (_) {}
			if (pointers.size === 2) { const [p, q] = [...pointers.values()]; pinch = Math.hypot(p.x - q.x, p.y - q.y); }
		});
		canvas.addEventListener('pointermove', e => {
			const prev = pointers.get(e.pointerId);
			if (!prev) return;
			const cur = { x: e.clientX, y: e.clientY };
			pointers.set(e.pointerId, cur);
			if (pointers.size === 2) {
				const [p, q] = [...pointers.values()], d = Math.hypot(p.x - q.x, p.y - q.y);
				if (pinch > 0 && d > 0) setZoom(card.zoom * d / pinch);
				pinch = d;
				return;
			}
			const win = winOf(me, card); if (!win) return;
			const k = win.side / (canvas.getBoundingClientRect().width || SIZE);
			card.pan.x -= (cur.x - prev.x) * k; card.pan.y -= (cur.y - prev.y) * k;
			revokeCrops(me); drawCard(me, card);
		});
		const end = e => { pointers.delete(e.pointerId); if (pointers.size < 2) pinch = 0; };
		canvas.addEventListener('pointerup', end); canvas.addEventListener('pointercancel', end);
		const reset = btn('Reset view', () => { card.zoom = 1; card.pan = { x: 0, y: 0 }; revokeCrops(me); drawCard(me, card); }, '', { title: 'Reset zoom and position' });
		root.append(
			h('div', { class: 'idf-card-top' }, chk, h('strong', {}, card.name),
				card.isSource ? h('span', { class: 'sui-badge blue' }, 'where you clicked') : null,
				card.sameSide ? null : h('span', { class: 'sui-badge warn' }, 'other side')),
			canvas, info,
			h('div', { class: 'idf-row' }, h('span', { class: 'sui-muted', style: 'font-size:.72rem;flex:1' }, 'Scroll or pinch to zoom · drag to move'), reset));
		drawCard(me, card);
		return root;
	}

	function stageCrops() {
		const me = st; me.stage = 'crops'; clearInterval(me.timer);
		setTitle(`Identify ${me.opts.ref || 'component'} — choose images`);
		const slider = h('input', { type: 'range', min: 0, max: 100, step: 1, id: 'idf-area', 'aria-label': 'Area' });
		slider.value = fracToSlider(me.areaSrc / me.baseSide);
		const setArea = f => { me.areaSrc = f * me.baseSide; slider.value = fracToSlider(f); revokeCrops(me); redrawAll(me); };
		slider.addEventListener('input', () => { me.areaSrc = sliderToFrac(+slider.value) * me.baseSide; revokeCrops(me); redrawAll(me); });
		const count = h('span', { class: 'sui-muted' });
		const next = btn('Review & send →', () => stageReview(), 'primary');
		const refreshFoot = () => {
			const n = selected(me).length;
			count.textContent = `${n} image${n === 1 ? '' : 's'} selected`;
			next.disabled = n === 0;
		};
		const same = me.cards.filter(c => c.sameSide), other = me.cards.filter(c => !c.sameSide);
		const grid = cs => h('div', { class: 'idf-grid' }, cs.map(c => cardEl(me, c, refreshFoot)));
		setBody(
			h('div', { class: 'sui-note idf-section' }, 'The same physical area is cut out of every photo that shows this component. ' +
				'Make sure the whole part is visible: scroll or pinch a preview to zoom, drag to move. Only the selected images are sent.'),
			h('div', { class: 'idf-bar' }, h('span', { class: 'sui-muted' }, 'Area:'),
				...[['S', 0.03], ['M', 0.06], ['L', 0.12], ['XL', 0.25]].map(([l, f]) => btn(l, () => setArea(f))),
				slider, btn('Reset all', () => { me.center = { x: me.opts.x, y: me.opts.y }; me.cards.forEach(c => { c.zoom = 1; c.pan = { x: 0, y: 0 }; }); setArea(C.DEFAULT_FRAC); stageCrops(); })),
			same.length === 1 && other.length === 0 ? h('div', { class: 'sui-note warn idf-section' },
				'Only one photo shows this component. Stitch more photos (close-ups) on the Images tab to give the AI more views.') : null,
			grid(same),
			other.length ? h('details', { class: 'idf-section', style: 'margin-top:1rem' },
				h('summary', {}, `Other side of the board (${other.length}) — not sent unless you select them`), grid(other)) : null);
		setFoot(count, h('span', { class: 'sui-grow' }), btn('Search by marking (no AI)', () => stageSearch(), '', { title: 'Look a code up in the marking database without using an AI' }), btn('Cancel', close), next);
		refreshFoot();
	}

	// ── stage 2: review ────────────────────────────────────────────────
	async function makeCrops(me) {
		const out = [];
		for (const c of selected(me)) {
			const blob = await C.cropToBlob(me.bmps[c.imgId], winOf(me, c));
			out.push({ name: c.name, blob, url: URL.createObjectURL(blob), size: blob.size });
		}
		return out;
	}
	async function getChain() {
		const out = [];
		for (const p of (await AIDB.getRoutingProfiles(TASK)).filter(x => x.enabled)) {
			const prov = await AIDB.getProvider(p.providerId);
			if (!prov || !prov.supportsVision) continue;
			const d = await AIDB.describeProfile(p.id);
			let host = ''; try { host = new URL(p.baseUrl || prov.defaultBaseUrl).host; } catch (_) {}
			out.push({ profile: p, provider: prov, host, hasKey: d.hasKey });
		}
		return out;
	}
	const kb = n => (n / 1024).toFixed(n < 10240 ? 1 : 0) + ' KB';

	async function stageReview() {
		const me = st; me.stage = 'review';
		setTitle(`Identify ${me.opts.ref || 'component'} — review before sending`);
		busy('Preparing the crops…');
		try {
			if (!me.crops) me.crops = await makeCrops(me);
			const chain = await getChain();
			if (!live(me)) return;
			renderReview(me, chain);
		} catch (e) { console.error('[identify]', e); if (live(me)) fatal(e); }
	}

	function renderReview(me, chain) {
		const eff = me.profileId ? chain.filter(c => c.profile.id === me.profileId) : chain;
		if (me.profileId && !eff.length) me.profileId = '';
		const effective = me.profileId ? eff : chain;
		const select = h('select', { id: 'idf-profile' },
			h('option', { value: '' }, 'Automatic (routing order, with fallback)'),
			...chain.map(c => h('option', { value: c.profile.id }, `${c.profile.name} only`)));
		select.value = me.profileId;
		select.addEventListener('change', () => { me.profileId = select.value; renderReview(me, chain); });

		const pre = h('pre', { class: 'idf-pre', id: 'idf-prompt' });
		const refreshPrompt = () => { pre.textContent = C.promptPreview(C.buildParts({ ref: me.opts.ref, hint: me.hint, crops: me.crops, dbHints: me.dbHints })); };
		const hint = h('input', { type: 'text', maxlength: 300, id: 'idf-hint', style: 'width:100%;padding:.45rem;border:1px solid #cbd5e1;border-radius:.35rem',
			placeholder: 'Optional hint, e.g. "electrolytic capacitor" or "marked 4K7"' });
		hint.value = me.hint;
		hint.addEventListener('input', () => { me.hint = hint.value; refreshPrompt(); });
		refreshPrompt();

		const total = me.crops.reduce((s, c) => s + c.size, 0);
		const dest = effective.length
			? h('div', {}, effective.map((c, i) => h('div', { class: 'sui-card', style: 'margin-bottom:.4rem' },
				h('div', { class: 'sui-card-top' },
					h('span', { class: 'sui-badge ' + (i === 0 ? 'ok' : '') }, me.profileId ? 'only this one' : i === 0 ? 'first choice' : `fallback ${i}`),
					h('strong', {}, c.profile.name), h('span', { class: 'sui-muted' }, `${c.provider.name} · ${c.profile.model}`),
					c.hasKey || !c.provider.keyRequired ? null : h('span', { class: 'sui-badge warn' }, 'no key')),
				h('div', { class: 'sui-muted' }, `Images go directly from your browser to ${c.host}.`
					+ (!me.profileId && i > 0 ? ' Used only if the previous profile fails or is out of quota.' : '')))))
			: h('div', { class: 'sui-note warn' }, 'No AI profile is set up for this task. Add one in Settings → AI.');
		const hosted = effective.some(c => !['custom', 'openwebui'].includes(c.provider.id));
		const own = effective.some(c => ['custom', 'openwebui'].includes(c.provider.id));
		const dbNote = me.dbHints && me.dbHints.length ? h('div', { class: 'sui-note idf-section' },
			`${me.dbHints.length} marking-database match${me.dbHints.length === 1 ? '' : 'es'} will be added to the prompt: ${me.dbHints.map(x => x.partNumber).join(', ')}. `,
			btn('Remove', () => { me.dbHints = null; renderReview(me, chain); })) : null;

		setBody(
			h('div', { class: 'idf-section' }, h('h4', {}, 'Where the images will be sent'), dest,
				chain.length > 1 ? h('div', { class: 'idf-row' }, h('span', { class: 'sui-muted' }, 'Use:'), select) : null,
				hosted ? h('div', { class: 'sui-note warn', style: 'margin-top:.4rem' }, HOSTED_NOTE) : null,
				own ? h('div', { class: 'sui-note', style: 'margin-top:.4rem' }, OWN_NOTE) : null),
			h('div', { class: 'idf-section' }, h('h4', {}, `Images that will be sent (${me.crops.length}, ${kb(total)} in total)`),
				h('div', { class: 'idf-thumbs' }, me.crops.map((c, i) => h('figure', {}, h('img', { src: c.url, alt: c.name }),
					h('figcaption', {}, `${i + 1}. ${c.name} — ${kb(c.size)}`))))),
			dbNote,
			h('div', { class: 'idf-section' }, h('h4', {}, 'Hint for the AI (optional)'), hint),
			h('details', { class: 'idf-section' }, h('summary', {}, 'Show the exact prompt'), pre));
		setFoot(btn('← Adjust images', () => stageCrops()), h('span', { class: 'sui-grow' }),
			effective.length ? null : btn('Open AI settings', () => SUI.open('ai')),
			effective.length ? null : btn('↻ Recheck profiles', () => stageReview()),
			btn('Send to AI ✨', () => send(), 'primary', effective.length ? {} : { disabled: true }));
	}

	// ── stage 3: sending ───────────────────────────────────────────────
	async function send() {
		const me = st;
		me.stage = 'sending';
		const parts = C.buildParts({ ref: me.opts.ref, hint: me.hint, crops: me.crops, dbHints: me.dbHints });
		me.abort = new AbortController();
		const t0 = Date.now();
		setTitle(`Identify ${me.opts.ref || 'component'} — waiting for the AI`);
		busy('Asking the AI… slow or local models can take several minutes.', () => me.abort.abort());
		const msg = () => document.getElementById('idf-busy');
		const st2 = { profile: null, idx: 0, total: 1, since: t0, note: '', until: 0, attempts: [] };
		const paint = () => {
			const m = msg(); if (!m) return;
			const now = Date.now();
			let t;
			if (st2.until > now) t = `${st2.note} (${st2.profile ? st2.profile.name : ''}) — retrying in ${Math.ceil((st2.until - now) / 1000)} s…`;
			else if (st2.profile) t = `Asking ${st2.profile.name} (${st2.profile.model})… ${Math.round((now - st2.since) / 1000)} s` +
				(st2.total > 1 ? ` — profile ${st2.idx + 1} of ${st2.total}` : '') + '. Slow or local models can take several minutes.';
			else t = 'Asking the AI…';
			const prev = st2.attempts.filter(a => a.kind !== 'ok').map(a => `${a.profileName}: ${a.kind}`);
			if (prev.length) t += '\nEarlier: ' + prev.join('; ');
			m.textContent = t;
		};
		clearInterval(me.timer);
		me.timer = setInterval(paint, 1000);
		try {
			const r = await AI.run({ taskId: TASK, system: C.SYSTEM_PROMPT, parts, jsonSchema: C.SCHEMA, profileId: me.profileId || null,
				signal: me.abort.signal, promptVersion: C.PROMPT_VERSION, boardId: me.opts.boardId || null, componentId: me.opts.componentId || null,
				onAttempt: a => { Object.assign(st2, { profile: a.profile, idx: a.index, total: a.total, since: Date.now(), note: '', until: 0, attempts: a.attempts }); paint(); },
				onWait: w => { if (!live(me)) return; Object.assign(st2, { profile: w.profile, note: w.kind === 'rate_limit' ? 'Rate limited' : 'Provider busy', until: Date.now() + w.waitMs }); paint(); }
			});
			if (!live(me)) return;
			clearInterval(me.timer);
			me.meta = r; me.elapsed = Date.now() - t0;
			me.result = C.normalizeResult(r.json, me.opts.ref);
			me.fromDb = false; me.dbHits = null;
			initEdit(me);
			stageResult();
		} catch (e) {
			if (!live(me)) return;
			clearInterval(me.timer);
			if (e.kind === 'cancelled') { stageReview(); return; }
			stageError(e);
		}
	}

	// ── error ──────────────────────────────────────────────────────────
	function explain(e) {
		const when = e.earliestRetryAt ? ` Earliest retry: about ${new Date(e.earliestRetryAt).toLocaleTimeString()}.` : '';
		switch (e.kind) {
			case 'quota_exhausted': return 'Every configured AI profile is out of quota or credit. Try again later, or add another profile in Settings → AI.' + when;
			case 'rate_limit': return 'The provider is rate-limiting requests right now. Wait a moment and try again.' + when;
			case 'auth': return `The key was rejected, is missing, or the credential vault is locked. (${e.message})`;
			case 'timeout': return `No answer arrived in time. ${e.message}` + (e.proxyTimeout || e.status === 504 ? '' : ' Busy or local models can be slow: raise this profile\'s timeout, or use a faster profile.');
			case 'parse': return 'The model answered, but not in the expected format. Trying again usually helps.';
			case 'no_profile': return e.message;
			default: return e.message || String(e);
		}
	}
	function stageError(e) {
		const me = st; me.stage = 'error';
		setTitle(`Identify ${me.opts.ref || 'component'} — problem`);
		const tried = (e.attempts || []).filter(a => a.kind !== 'ok');
		setBody(h('div', { class: 'sui-note warn' }, explain(e)),
			tried.length ? h('div', { class: 'idf-section', style: 'margin-top:1rem' }, h('h4', {}, 'What was tried'),
				...tried.map(a => h('div', { class: 'sui-muted' }, `${a.profileName}: ${a.kind}${a.message ? ' — ' + a.message : ''}`))) : null,
			e.kind === 'parse' && e.text ? h('details', {}, h('summary', {}, 'Model reply'), h('pre', { class: 'idf-pre' }, String(e.text).slice(0, 2000))) : null);
		setFoot(btn('← Back', () => stageReview()), h('span', { class: 'sui-grow' }),
			['auth', 'no_profile', 'quota_exhausted'].includes(e.kind) ? btn('Open AI settings', () => SUI.open('ai')) : null,
			btn('Try again', () => send(), 'primary'));
	}

	// ── shared: editable result state ──────────────────────────────────
	const normPn = s => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
	// KiCad selector for the form state. The model's value and the user's value are the same field: if it names the part,
	// no name criterion is written (the Value is matched against symbol names later); otherwise type, package and pins narrow the search.
	const filterFor = (ed, r) => C.buildKicadFilter({ type: ed.type, partNumber: '', value: ed.value, package: ed.package,
		polarized: r.polarized, pinCount: r.pinCount });
	function initEdit(me) {
		const r = me.result;
		me.edit = { type: r.type, value: C.suggestedValue(r), package: r.package, markings: r.markings,
			description: C.cleanDescription(r.description, me.opts.ref), filter: '' };
		me.edit.filter = filterFor(me.edit, r);
		me.filterTouched = false; me.valueTouched = false; me.descTouched = false; me.autoDone = false; me.autoNote = null;
	}

	// ── marking database search (no AI) ────────────────────────────────
	function stageSearch() {
		const me = st; me.stage = 'search'; clearInterval(me.timer);
		const MK = window.MarkingDB;
		setTitle(`Identify ${me.opts.ref || 'component'} — marking database`);
		me.search = me.search || { marking: (me.result && me.result.markings) || '', package: (me.result && me.result.package) || '', type: '' };
		const style = '';
		const mk = h('input', { type: 'text', id: 'idf-s-marking', style, placeholder: 'Marking, e.g. W1M' });
		const pk = h('input', { type: 'text', id: 'idf-s-package', style, placeholder: 'Package, e.g. SOT-23 (optional)' });
		const ty = h('select', { id: 'idf-s-type', style }, h('option', { value: '' }, 'any type'),
			...C.TYPES.map(t => h('option', { value: t }, t.replace('_', ' '))));
		mk.value = me.search.marking; pk.value = me.search.package; ty.value = me.search.type;
		const out = h('div', { id: 'idf-s-results' });
		const pkgBox = packageBox({ getName: () => pk.value, getType: () => ty.value, getPins: () => 0,
			onPick: v => { pk.value = v; sched(); } });
		let seq = 0, timer = null;
		const run = async () => {
			const s = ++seq;
			me.search = { marking: mk.value, package: pk.value, type: ty.value };
			pkgBox.update();
			let hits = [], n = 0, failed = false;
			try {
				n = MK ? await MK.count() : 0;
				if (n && mk.value.trim()) hits = await MK.lookup({ marking: mk.value, package: pk.value, type: ty.value, limit: 40 });
			} catch (e) { console.warn('[identify] marking lookup failed', e); failed = true; }
			if (s !== seq || !live(me) || me.stage !== 'search') return;
			me.dbHits = hits;
			let msg = null;
			if (!MK) msg = 'The marking database module is not loaded.';
			else if (failed) msg = 'The database lookup failed (see the console).';
			else if (!n) msg = MK.busy() ? 'The marking database is being imported in the background — try again in a moment.'
				: 'The marking database is empty. Import it in Settings → Part markings.';
			else if (!mk.value.trim()) msg = 'Type the code printed on the part.';
			else if (!hits.length) msg = 'No match (similar-looking characters such as 0/O, 1/I, 5/S, 8/B, W/M were tried too).';
			out.replaceChildren(...(msg ? [h('div', { class: 'sui-note' }, msg)] : hits.map(x => {
				const th = h('div', { class: 'idf-pkg-th', title: x.package || '' });
				if (window.PackageDB && x.package) PackageDB.find(x.package, { type: x.type || ty.value, limit: 1 })
					.then(r => { if (r[0]) th.innerHTML = PackageDB.svg(r[0]); }).catch(() => {});
				return h('div', { class: 'sui-card', style: 'display:flex;gap:.6rem' }, th, h('div', { style: 'flex:1;min-width:0' },
					h('div', { class: 'sui-card-top' }, h('strong', {}, x.partNumber),
						x.package ? h('span', { class: 'sui-badge blue' }, x.package) : null,
						x.type ? h('span', { class: 'sui-badge' }, x.type.replace('_', ' ')) : null,
						x.exact ? null : h('span', { class: 'sui-badge warn', title: 'Found by assuming a look-alike character' }, `as ${x.marking}`),
						h('span', { class: 'sui-grow' }), btn('Use', () => useDbHit(me, x), 'primary')),
					h('div', { class: 'sui-muted' }, [x.manufacturer, x.description].filter(Boolean).join(' · '))));
			})));
		};
		const sched = () => { clearTimeout(timer); timer = setTimeout(run, 300); };
		[mk, pk].forEach(i => i.addEventListener('input', sched)); ty.addEventListener('change', run);
		const fld = (label, ctl) => h('div', { class: 'sui-field idf-c4' }, h('label', {}, label), ctl);
		setBody(photoStrip(me), h('div', { class: 'sui-note idf-section' }, 'Look up a marking code without sending anything to an AI. The list is only a suggestion: ' +
			'several devices can share one code, so check the package and the photos.'),
			h('div', { class: 'idf-form idf-section' }, fld('Marking', mk), fld('Package', pk), fld('Type', ty)),
			h('div', { class: 'idf-section' }, h('h4', {}, 'Package picture'), pkgBox.el), out);
		setFoot(btn('← Back', () => stageCrops()), h('span', { class: 'sui-grow' }), btn('Part markings settings', () => SUI.open('markings')));
		run();
		setTimeout(() => mk.focus(), 0);
	}

	function useDbHit(me, hit) {
		const s = me.search || {};
		me.result = C.normalizeResult({ type: hit.type || s.type || 'other', value: hit.partNumber,
			package: hit.package || s.package, markings: hit.marking || s.marking, description: hit.description, crop_ok: true,
			confidence: Math.min(0.9, Math.max(0.3, hit.score / 170)) }, me.opts.ref);
		me.meta = { model: 'marking database', attempts: [], text: '' };
		me.elapsed = 0; me.fromDb = true;
		initEdit(me);
		me.edit.value = hit.partNumber; me.valueTouched = true; me.autoDone = true;
		me.edit.filter = filterFor(me.edit, me.result);
		stageResult();
	}

	// ── stage 4: result ────────────────────────────────────────────────
	function stageResult() {
		const me = st; me.stage = 'result';
		const r = me.result, m = me.meta, ed = me.edit, MK = window.MarkingDB;
		setTitle(`Identify ${me.opts.ref || 'component'} — result`);
		const fallbacks = (m.attempts || []).filter(a => a.kind !== 'ok').length;
		const prof = m.attempts && m.attempts.length ? m.attempts[m.attempts.length - 1].profileName : '';
		const cls = !me.fromDb && r.confidence >= 0.75 ? 'ok' : 'warn';
		const $ = id => document.getElementById(id);

		// null = unknown on one side, true = same, false = differs
		const pkgMatch = (a, b) => { const x = normPn(a), y = normPn(b); return !x || !y ? null : (x === y || x.startsWith(y) || y.startsWith(x)); };
		const mkMatch = hit => {
			const t = MK ? MK.markingTokens(ed.markings) : [];
			return !t.length || !hit.marking ? null : (t.includes(hit.marking) || normPn(ed.markings) === hit.marking);
		};
		const hitExtra = x => ({ type: x.type, package: x.package, description: x.description, marking: x.marking });

		const incMark = h('input', { type: 'checkbox', id: 'idf-incmark' }); incMark.checked = true;
		incMark.addEventListener('change', () => update());
		const compose = () => C.composeDescription({ package: ed.package, description: ed.description, typeLabel: C.typeLabel(ed.type),
			marking: incMark.checked ? ed.markings : '' }, ed.filter);

		const f = (name, label, value, span, opts = {}) => {
			const i = h('input', { type: 'text', id: 'idf-' + name });
			i.value = value || '';
			i.addEventListener('input', () => { ed[name] = i.value.trim(); if (opts.onInput) opts.onInput(); update(); });
			return h('div', { class: 'sui-field idf-c' + span }, h('label', { for: 'idf-' + name }, label), i);
		};
		const typeSel = h('select', { id: 'idf-type' }, C.TYPES.map(t => h('option', { value: t }, t.replace('_', ' '))));
		typeSel.value = ed.type;
		typeSel.addEventListener('change', () => { ed.type = typeSel.value; recompute(); schedDb(); });
		const typeField = h('div', { class: 'sui-field idf-c3' }, h('label', { for: 'idf-type' }, 'Type'), typeSel);

		const valueField = f('value', 'Value', ed.value, 4, { onInput: () => { me.valueTouched = true; syncFilter(); refreshChips(); } });
		const valueHint = h('div', { class: 'sui-hint', id: 'idf-valuehint' });
		valueField.append(valueHint);
		const packageField = f('package', 'Package', ed.package, 3, { onInput: () => { syncFilter(); schedDb(); } });
		const markField = f('markings', 'Marking', ed.markings, 2, { onInput: schedDb });
		const descField = f('description', 'Description (extra properties only)', ed.description, 12, { onInput: () => { me.descTouched = true; } });
		const filterField = f('filter', 'KiCad selector (default search in the symbol picker)', ed.filter, 12, { onInput: () => { me.filterTouched = true; } });

		const setValue = h('input', { type: 'checkbox', id: 'idf-setvalue' }); setValue.checked = true;
		const setDesc = h('input', { type: 'checkbox', id: 'idf-setdesc' }); setDesc.checked = true;
		const valOut = h('span', { id: 'idf-valout' });
		const descOut = h('span', { id: 'idf-descout' });
		const current = (me.opts.desc || '').trim();

		function syncFilter() { if (!me.filterTouched) { ed.filter = filterFor(ed, r); $('idf-filter').value = ed.filter; } }
		function recompute() {   // the type changed
			if (!me.valueTouched) { ed.value = C.suggestedValue({ type: ed.type, partNumber: r.partNumber, value: r.value }); $('idf-value').value = ed.value; }
			syncFilter(); update(); refreshChips();
		}
		function update() {
			descOut.textContent = compose() || '(empty)';
			valOut.textContent = ed.value ? `“${ed.value}”` : '(empty: nothing to fill in)';
			valueHint.textContent = C.NAMED_TYPES.includes(ed.type) ? 'Part name: shown on the schematic.' : 'Electrical value, e.g. 10k, 100nF.';
		}

		// ── marking database matches first, the model's guesses second ──
		const dbMsg = h('div', { class: 'sui-muted', id: 'idf-dbmsg' });
		const dbBox = h('div', { class: 'idf-chips', id: 'idf-dbhits' });
		const dbLegend = h('div', { class: 'sui-hint' }, 'Amber package or marking: differs from what was identified.');
		const dbWrap = h('div', { class: 'idf-section' }, h('h4', {}, 'Marking database matches (click to use)'), dbMsg, dbBox, dbLegend);
		const candBox = h('div', { class: 'idf-chips', id: 'idf-cands' });
		const candWrap = h('div', { class: 'idf-section' }, h('h4', {}, 'Other candidates guessed by the model (less reliable)'), candBox);

		const selected = v => !!ed.value && normPn(ed.value) === normPn(v);
		const chip = (content, value, title, extra, good) => h('button', { type: 'button', title: title || '',
			class: 'idf-chip' + (selected(value) ? ' sel' : '') + (good ? ' ok' : ''),
			onclick: () => { me.autoNote = null; pick(value, extra); } }, ...content);
		function pick(value, extra) {
			ed.value = value; $('idf-value').value = value; me.valueTouched = true;
			if (extra) {   // data of a marking-database entry goes into the form
				if (extra.type && extra.type !== ed.type) { ed.type = extra.type; typeSel.value = ed.type; }
				if (extra.package) { ed.package = extra.package; $('idf-package').value = ed.package; }
				if (extra.marking) { ed.markings = extra.marking; $('idf-markings').value = ed.markings; }
				if (extra.description && !me.descTouched) {
					ed.description = C.cleanDescription(extra.description, me.opts.ref); $('idf-description').value = ed.description;
				}
			}
			syncFilter(); update(); refreshChips();
		}
		function restoreAi() {   // undo an automatic database fill-in
			Object.assign(ed, { type: r.type, value: C.suggestedValue(r), package: r.package, markings: r.markings,
				description: C.cleanDescription(r.description, me.opts.ref) });
			typeSel.value = ed.type;
			['value', 'package', 'markings', 'description'].forEach(k => { $('idf-' + k).value = ed[k]; });
			me.valueTouched = false; me.descTouched = false; me.filterTouched = false; me.autoNote = null;
			syncFilter(); update(); refreshChips();
		}
		function refreshChips() {
			const hits = me.dbHits || [];
			const inDb = new Set(hits.map(x => normPn(x.partNumber)));
			dbMsg.replaceChildren();
			const st0 = me.dbStatus;
			if (me.autoNote) dbMsg.append(me.autoNote + ' ', btn('Use the AI reading instead', restoreAi));
			else if (st0 === 'empty') dbMsg.append('The marking database is empty. Import it once in Settings → Part markings. ', btn('Open settings', () => SUI.open('markings')));
			else if (st0 === 'none') dbMsg.append(`No entry for “${ed.markings}”${ed.package ? ' on ' + ed.package : ''} (look-alike characters were tried too).`);
			else if (st0 === 'noMarking') dbMsg.append('Enter the marking to search the database.');
			else if (st0 === 'searching') dbMsg.append('Searching…');
			else if (st0 === 'error') dbMsg.append('The database lookup failed (see the console).');
			else if (st0 === 'unavailable') dbMsg.append('The marking database module is not loaded.');
			dbBox.replaceChildren(...hits.slice(0, 12).map(x => {
				const pk = pkgMatch(x.package, ed.package), mk = mkMatch(x);
				const diff = [pk === false ? `package ${x.package} (identified: ${ed.package})` : '', mk === false ? `marking ${x.marking} (read: ${ed.markings})` : ''].filter(Boolean);
				return chip([h('strong', {}, x.partNumber),
					x.package ? h('span', { class: 'idf-tag' + (pk === false ? ' bad' : '') }, x.package) : null,
					x.marking ? h('span', { class: 'idf-tag' + (mk === false ? ' bad' : '') }, x.marking) : null], x.partNumber,
					[x.description, x.manufacturer, diff.length ? 'differs: ' + diff.join(', ') : ''].filter(Boolean).join(' · '), hitExtra(x));
			}));
			dbLegend.style.display = hits.length ? '' : 'none';
			candBox.replaceChildren(...r.candidates.map(c => {
				const hit = hits.find(x => normPn(x.partNumber) === normPn(c.partNumber)), ok = inDb.has(normPn(c.partNumber));
				return chip([`${c.partNumber} · ${Math.round(c.confidence * 100)}%${ok ? ' ✔' : ''}`], c.partNumber,
					[c.basis, ok ? 'also listed in the marking database' : ''].filter(Boolean).join(' — '), hit ? hitExtra(hit) : null, ok);
			}));
			candWrap.style.display = r.candidates.length ? '' : 'none';
			dbAsk.disabled = !hits.length;
		}
		// A clear match: exact marking, package not contradicting, a named part type and no equally good alternative.
		function clearMatch(hits) {
			const t = hits[0];
			if (!t || !t.exact || mkMatch(t) !== true || pkgMatch(t.package, ed.package) === false) return null;
			if (hits.length > 1 && t.score - hits[1].score < 20) return null;
			return C.NAMED_TYPES.includes(t.type || ed.type) ? t : null;
		}
		let dbSeq = 0, dbTimer = null;
		async function runDb() {
			if (!live(me) || me.stage !== 'result') return;
			const seq = ++dbSeq;
			if (!MK) me.dbStatus = 'unavailable';
			else if (!(ed.markings || '').trim()) { me.dbHits = []; me.dbStatus = 'noMarking'; }
			else {
				me.dbStatus = 'searching'; refreshChips();
				try {
					if (!(await MK.count())) { me.dbHits = []; me.dbStatus = 'empty'; }
					else { me.dbHits = await MK.lookup({ marking: ed.markings, package: ed.package, type: ed.type }); me.dbStatus = me.dbHits.length ? 'ok' : 'none'; }
				} catch (e) { console.warn('[identify] marking lookup failed', e); me.dbHits = []; me.dbStatus = 'error'; }
			}
			if (seq !== dbSeq || !live(me) || me.stage !== 'result') return;
			if (me.dbStatus === 'ok' && !me.autoDone && !me.valueTouched) {   // the database is more reliable than the model
				me.autoDone = true;
				const t = clearMatch(me.dbHits);
				if (t) { pick(t.partNumber, hitExtra(t)); me.autoNote = `Filled in from the marking database: ${t.partNumber} (marking and package agree).`; }
			}
			refreshChips();
		}
		function schedDb() { clearTimeout(dbTimer); dbTimer = setTimeout(runDb, 350); }

		const reasoning = (r.analysis || m.text) ? h('details', { class: 'idf-section', id: 'idf-reasoning' }, h('summary', {}, 'How the model reasoned'),
			r.analysis ? h('div', { id: 'idf-analysis', style: 'white-space:pre-wrap;margin:.4rem 0' }, r.analysis) : null,
			m.text ? h('details', {}, h('summary', { class: 'sui-muted' }, 'Raw reply'), h('pre', { class: 'idf-pre' }, String(m.text).slice(0, 4000))) : null) : null;

		const who = me.fromDb ? 'Selected from the marking database, not read by an AI. Check it against the photos.'
			: `Answered by ${prof} (${m.model}) in ${(me.elapsed / 1000).toFixed(1)} s` + (fallbacks ? ` after ${fallbacks} failed attempt${fallbacks === 1 ? '' : 's'}` : '');
		const lab = (id, ...kids) => h('label', { for: id }, ...kids);

		setBody(
			h('div', { class: 'idf-bar' }, photoStrip(me),
				h('span', { class: 'sui-badge ' + cls, id: 'idf-conf' }, me.fromDb ? 'database match' : `confidence ${Math.round(r.confidence * 100)}%`),
				h('span', { class: 'sui-muted' }, who)),
			!me.fromDb && r.confidence < 0.5 ? h('div', { class: 'sui-note warn idf-section' }, 'Low confidence — please verify against the board before using this.') : null,
			!me.fromDb && !r.cropOk ? h('div', { class: 'sui-note warn idf-section', id: 'idf-cropwarn' }, 'The model says the component is cut off, off-centre or too small in the images.' +
				(r.suggestedBbox ? ' It suggested a tighter area.' : '')) : null,
			h('div', { class: 'idf-form idf-section' }, typeField, valueField, packageField, markField, descField, filterField),
			dbWrap, candWrap, reasoning,
			r.notes ? h('div', { class: 'idf-section' }, h('h4', {}, 'Notes'), h('div', {}, r.notes)) : null,
			h('div', { class: 'idf-section' }, h('h4', {}, 'What will be filled in (you still press Save in the BOM editor)'),
				h('div', { class: 'idf-fill' },
					setValue, h('div', {}, lab('idf-setvalue', 'Value ← ', valOut), me.opts.value ? h('span', { class: 'sui-muted' }, ` (replaces “${me.opts.value}”)`) : null),
					setDesc, h('div', {}, lab('idf-setdesc', 'Description ← ', descOut), current ? h('div', { class: 'sui-muted' }, `replaces: “${current}”`) : null),
					incMark, lab('idf-incmark', 'Include package and marking in the description'))));
		update();

		const dbAsk = btn(me.fromDb ? 'Verify with AI ✨' : 'Ask again with database matches', () => { me.dbHints = (me.dbHits || []).slice(0, 6); stageReview(); },
			'', { disabled: true, title: 'Send the images again together with the matching devices from the marking database' });
		setFoot(btn('← Adjust images', () => stageCrops()),
			me.fromDb ? btn('Search again', () => stageSearch()) : btn('Ask again', () => { me.dbHints = null; stageReview(); }),
			dbAsk, h('span', { class: 'sui-grow' }),
			!me.fromDb && !r.cropOk && r.suggestedBbox ? btn('Use suggested crop', () => useSuggestedCrop(me)) : null,
			btn('Apply to form', () => {
				const out = {};
				if (setValue.checked && ed.value) out.value = ed.value;
				if (setDesc.checked) out.desc = compose();
				const cb = me.opts.onApply;
				close();
				if (cb) cb(out);
				SUI.toast('Filled in the form — check it and press Save.', 'ok');
			}, 'primary'));
		refreshChips();
		runDb();
	}

	function useSuggestedCrop(me) {
		const first = selected(me)[0];
		const r = first && C.applyBbox(first, me.center, me.areaSrc, me.result.suggestedBbox);
		if (!r) { SUI.toast('Could not apply the suggested crop.', 'err'); return; }
		me.center = r.center; me.areaSrc = r.areaSrc;
		me.cards.forEach(c => { c.zoom = 1; c.pan = { x: 0, y: 0 }; });
		revokeCrops(me);
		stageCrops();
		SUI.toast('Crop adjusted — check it, then send again.');
	}

	window.IdentifyUI = { open, close };
})();
