/*
 * Copyright (c) 2025-2026 Taras Greben
 * SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial-pcb-retrace
 * See LICENSE file for details.
 */

/*
 * settings-ui.js - Self-contained UI kit + Settings dialog shell.
 *	SettingsUI.registerCategory({id, title, icon, order, render(container, api)})
 *	SettingsUI.open(categoryId?) / close() / refresh()
 *	SettingsUI.ask({title, note, fields, okText, danger, validate, onSubmit}) -> Promise<values|result|null>
 *	SettingsUI.confirm(message, {title, okText, danger}) -> Promise<boolean>
 *	SettingsUI.toast(msg, 'err'|'ok')
 *	SettingsUI.h(tag, props, ...children) (safe DOM builder; never uses innerHTML)
 *
 * Layout: desktop = category list on the left; <=700px = full-screen drill-down
 * (category list first, then the category with a back arrow).
 * Uses its own scoped CSS (.sui-*) so it works in both Studio and Schema pages.
 */
(function () {
	'use strict';

	const CSS = `
.sui-overlay,.sui-dlg-overlay{position:fixed;inset:0;background:rgba(15,23,42,.55);display:none;align-items:center;justify-content:center;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;color:#1e293b;font-size:14px}
.sui-overlay{z-index:1200}
.sui-dlg-overlay{display:flex;z-index:2000;background:rgba(15,23,42,.6)}
.sui-overlay *,.sui-dlg-overlay *{box-sizing:border-box}
.sui-panel{background:#f8fafc;width:min(920px,96vw);height:min(660px,90vh);border-radius:.6rem;display:flex;flex-direction:column;overflow:hidden;box-shadow:0 10px 40px rgba(0,0,0,.35)}
.sui-head{display:flex;align-items:center;gap:.4rem;padding:.5rem .8rem;background:#fff;border-bottom:1px solid #e2e8f0;flex-shrink:0}
.sui-head h3{margin:0;font-size:1rem;flex:1}
.sui-x,.sui-back{background:none;border:none;font-size:1.5rem;cursor:pointer;color:#64748b;padding:0 .4rem;line-height:1}
.sui-back{display:none}
.sui-body{flex:1;display:flex;min-height:0}
.sui-nav{width:220px;background:#fff;border-right:1px solid #e2e8f0;overflow-y:auto;flex-shrink:0}
.sui-nav-item{display:flex;align-items:center;gap:.6rem;padding:.75rem 1rem;cursor:pointer;font-weight:600;color:#334155;border-bottom:1px solid #f1f5f9}
.sui-nav-item:hover{background:#f1f5f9}.sui-nav-item.active{color:#2563eb;background:#eff6ff}
.sui-content{flex:1;overflow-y:auto;padding:1rem;min-width:0}
.sui-content h4{margin:1.2rem 0 .5rem;font-size:.8rem;text-transform:uppercase;letter-spacing:.04em;color:#64748b}
.sui-content h4:first-child{margin-top:0}
.sui-card{background:#fff;border:1px solid #e2e8f0;border-radius:.5rem;padding:.7rem .8rem;margin-bottom:.5rem}
.sui-card-top{display:flex;align-items:center;gap:.5rem;flex-wrap:wrap}
.sui-card-title{font-weight:700;word-break:break-word}
.sui-grow{flex:1}
.sui-muted{color:#64748b;font-size:.85rem}
.sui-actions{display:flex;gap:.4rem;flex-wrap:wrap;margin-top:.5rem}
.sui-btn{border:1px solid #cbd5e1;background:#fff;color:#334155;border-radius:.35rem;padding:.35rem .7rem;font-size:.85rem;font-weight:600;cursor:pointer}
.sui-btn:hover{border-color:#2563eb;color:#2563eb}
.sui-btn.primary{background:#2563eb;border-color:#2563eb;color:#fff}
.sui-btn.primary:hover{background:#1d4ed8;color:#fff}
.sui-btn.danger{background:#fee2e2;border-color:#fecaca;color:#ef4444}
.sui-btn[disabled]{opacity:.5;cursor:default}
.sui-badge{display:inline-block;padding:.05rem .5rem;border-radius:1rem;font-size:.7rem;font-weight:700;background:#e2e8f0;color:#475569}
.sui-badge.ok{background:#dcfce7;color:#166534}.sui-badge.warn{background:#fef3c7;color:#92400e}.sui-badge.blue{background:#dbeafe;color:#1e40af}
.sui-dlg{background:#fff;width:min(440px,94vw);max-height:92vh;overflow-y:auto;border-radius:.6rem;box-shadow:0 10px 40px rgba(0,0,0,.4)}
.sui-dlg-title{margin:0;padding:.8rem 1rem;font-size:1rem;border-bottom:1px solid #e2e8f0}
.sui-dlg-body{padding:1rem;display:flex;flex-direction:column;gap:.7rem}
.sui-dlg-foot{display:flex;justify-content:flex-end;gap:.5rem;padding:.7rem 1rem;border-top:1px solid #e2e8f0}
.sui-field label{display:block;font-size:.72rem;font-weight:700;color:#64748b;text-transform:uppercase;margin-bottom:.2rem}
.sui-field.inline{display:flex;align-items:center;gap:.5rem}.sui-field.inline label{margin:0}
.sui-field input:not([type=checkbox]),.sui-field select,.sui-field textarea{width:100%;padding:.5rem;border:1px solid #cbd5e1;border-radius:.35rem;font-size:1rem;background:#fff;color:#1e293b}
.sui-field input:focus,.sui-field select:focus,.sui-field textarea:focus{outline:none;border-color:#2563eb;box-shadow:0 0 0 2px rgba(37,99,235,.2)}
.sui-field input[type=checkbox]{width:auto !important;height:auto !important}
.sui-pw{position:relative}.sui-pw input{padding-right:2.2rem !important}
.sui-eye{position:absolute;right:.4rem;top:50%;transform:translateY(-50%);background:none;border:none;cursor:pointer;opacity:.6;font-size:1rem}
.sui-hint{font-size:.75rem;color:#64748b;margin-top:.2rem;min-height:0}
.sui-note{white-space:pre-line;font-size:.85rem;color:#334155;background:#f1f5f9;border-radius:.35rem;padding:.5rem .7rem;line-height:1.4}
.sui-note.warn{background:#fffbeb;color:#92400e;border:1px solid #fde68a}
.sui-err{color:#b91c1c;font-size:.85rem;font-weight:600}
.sui-err:empty{display:none}
.sui-scroll{overflow-x:auto}
.sui-table{border-collapse:collapse;width:100%;font-size:.75rem}
.sui-table th,.sui-table td{padding:.25rem .5rem;border-bottom:1px solid #e2e8f0;text-align:left;white-space:nowrap}
.sui-table th{color:#64748b;font-weight:700}
.sui-content details>summary{cursor:pointer;font-weight:700;color:#334155;padding:.3rem 0}
.sui-inline{display:flex;gap:.4rem;align-items:stretch}.sui-inline>:first-child{flex:1;min-width:0}
.sui-list-rows{max-height:260px;overflow-y:auto;border:1px solid #e2e8f0;border-radius:.35rem;margin-top:.4rem}
.sui-list-row{padding:.4rem .6rem;cursor:pointer;border-bottom:1px solid #f1f5f9;word-break:break-all}
.sui-list-row:hover{background:#f1f5f9}.sui-list-row.sel{background:#dbeafe}
.sui-toast{position:fixed;bottom:1.2rem;left:50%;transform:translateX(-50%);background:#0f172a;color:#fff;padding:.5rem 1rem;border-radius:.5rem;z-index:3000;font-size:.85rem;max-width:90vw}
.sui-toast.err{background:#b91c1c}.sui-toast.ok{background:#047857}
.sui-ico{display:inline-flex;align-items:center;justify-content:center;width:1.25rem;height:1.25rem}
.sui-ico svg{width:100%;height:100%}
@media (max-width:700px){
 .sui-panel{width:100vw;height:100dvh;border-radius:0}
 .sui-nav{width:100%;border-right:none}
 .sui-body:not(.has-cat) .sui-content{display:none}
 .sui-panel.has-cat .sui-nav{display:none}
 .sui-panel.has-cat .sui-back{display:block}
 .sui-content{padding:.7rem}
 .sui-dlg{width:96vw}
 .sui-overlay{align-items:flex-start;padding-top:var(--sui-top,0px)}
 .sui-panel{height:var(--sui-h,100dvh)}
 .sui-content{padding-bottom:5rem;overscroll-behavior:contain;-webkit-overflow-scrolling:touch}
}`;

	let cssDone = false;
	function injectCss() {
		if (cssDone) return;
		const st = document.createElement('style');
		st.textContent = CSS;
		document.head.appendChild(st);
		cssDone = true;
	}

	// Safe DOM builder (text only; never parses HTML).
	function h(tag, props, ...kids) {
		const el = document.createElement(tag);
		if (props) for (const [k, v] of Object.entries(props)) {
			if (v === null || v === undefined || v === false) continue;
			if (k === 'class') el.className = v;
			else if (k === 'style') el.style.cssText = v;
			else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
			else el.setAttribute(k, v === true ? '' : v);
		}
		for (const kid of kids.flat(Infinity)) {
			if (kid === null || kid === undefined || kid === false) continue;
			el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
		}
		return el;
	}

	// ── Toast ──────────────────────────────────────────────────────────
	let toastTimer = null, toastEl = null;
	function toast(msg, type = '') {
		injectCss();
		if (toastEl) toastEl.remove();
		toastEl = h('div', { class: 'sui-toast ' + type }, msg);
		document.body.appendChild(toastEl);
		clearTimeout(toastTimer);
		toastTimer = setTimeout(() => { if (toastEl) toastEl.remove(); toastEl = null; }, 3000);
	}

	// ── Generic dialog ─────────────────────────────────────────────────
	// field: {name,label,type:'text'|'password'|'number'|'select'|'textarea'|'checkbox'|'note',
	//	   value,placeholder,options:[{value,label}],required,hint,hintFn(values),
	//	   showIf:{field,eq}|{field,in:[..]}, autocomplete, warn(note only), text(note only)}
	// Hidden (showIf false) fields are omitted from values and validation.
	// validate(values) -> error string | falsy.  onSubmit(values) may be async; if it
	// throws, the message is shown inline and the dialog stays open.
	const stack = [];
	function ask(opts = {}) {
		injectCss();
		return new Promise(resolve => {
			const fields = opts.fields || [];
			const inputs = {};
			const errEl = h('div', { class: 'sui-err' });
			const body = h('div', { class: 'sui-dlg-body' });
			if (opts.note) body.append(h('div', { class: 'sui-note' }, opts.note));

			const raw = n => { const i = inputs[n]; return i ? (i.type === 'checkbox' ? i.checked : i.value) : undefined; };
			const visible = f => !f.showIf || (f.showIf.in ? f.showIf.in.includes(raw(f.showIf.field)) : raw(f.showIf.field) === f.showIf.eq);
			const vals = () => {
				const o = {};
				for (const f of fields) {
					if (f.type === 'note' || !visible(f)) continue;
					const i = inputs[f.name];
					o[f.name] = f.type === 'checkbox' ? i.checked : (f.type === 'password' ? i.value : i.value.trim());
				}
				return o;
			};
			const sync = () => {
				for (const f of fields) {
					if (f.optionsFn) {   // select whose choices depend on other fields
						const i = inputs[f.name], list = f.optionsFn(vals()), sig = JSON.stringify(list);
						if (sig !== f._sig) {
							const keep = [i.value, f.value].find(x => list.some(o => o.value === x));
							f._sig = sig;
							i.replaceChildren(...list.map(o => h('option', { value: o.value }, o.label)));
							i.value = keep !== undefined ? keep : list[0].value;
						}
					}
					if (f._row) f._row.style.display = visible(f) ? '' : 'none';
					if (f.hintFn && f._hint) f._hint.textContent = f.hintFn(vals()) || '';
				}
			};

			const ctx = { set: (name, val) => { if (inputs[name]) { inputs[name].value = val; sync(); } }, refresh: sync }; // for field.button / field.onChange
			let first = null;
			for (const f of fields) {
				if (f.type === 'note') {
					f._row = h('div', { class: 'sui-note' + (f.warn ? ' warn' : '') }, f.text);
					body.append(f._row);
					continue;
				}
				let input;
				if (f.type === 'select') {
					input = h('select', {}, (f.options || []).map(o => h('option', { value: o.value }, o.label)));
					input.value = f.value !== undefined ? String(f.value) : (f.options[0] ? f.options[0].value : '');
				} else if (f.type === 'textarea') {
					input = h('textarea', { rows: 3, placeholder: f.placeholder || '' });
					input.value = f.value || '';
				} else if (f.type === 'checkbox') {
					input = h('input', { type: 'checkbox' });
					input.checked = !!f.value;
				} else if (f.type === 'list') { // searchable single-choice list: options [{value,label,sub}], submitOnPick
					input = h('input', { type: 'hidden' });
					input.value = f.value || '';
					const filter = h('input', { type: 'text', placeholder: f.placeholder || 'Filter…', autocomplete: 'off' });
					filter.value = f.query || '';
					const rowsEl = h('div', { class: 'sui-list-rows' });
					const cap = f.maxRows || 200; // big lists (thousands of KiCad symbols): render only the first rows
					const draw = () => {
						const q = filter.value.trim(), ql = q.toLowerCase();
						const match = f.filter ? (o => f.filter(q, o)) : (o => !ql || (o.label + ' ' + (o.sub || '')).toLowerCase().includes(ql));
						const all = (f.options || []).filter(match), rows = all.slice(0, cap);
						rowsEl.replaceChildren(...(rows.length ? rows.map(o => h('div', { class: 'sui-list-row' + (o.value === input.value ? ' sel' : ''),
							onclick: () => { input.value = o.value; sync(); draw(); if (f.submitOnPick) submit(); } },
							h('div', {}, o.label), o.sub ? h('div', { class: 'sui-muted' }, o.sub) : null))
							: [h('div', { class: 'sui-muted', style: 'padding:.5rem' }, 'No match')]),
							...(all.length > cap ? [h('div', { class: 'sui-muted', style: 'padding:.5rem;text-align:center' }, `Showing the first ${cap} of ${all.length} — refine the filter.`)] : []));
					};
					filter.addEventListener('input', draw);
					draw();
					f._listCtl = h('div', {}, filter, rowsEl);
					f._listFilter = filter;
				} else {
					input = h('input', { type: f.type || 'text', placeholder: f.placeholder || '', autocomplete: f.autocomplete || 'off' });
					input.value = f.value !== undefined && f.value !== null ? f.value : '';
				}
				inputs[f.name] = input;
				input.addEventListener('input', sync);
				input.addEventListener('change', sync);
				if (f.onChange) input.addEventListener('change', () => f.onChange(vals(), ctx));
				let ctl = f._listCtl || input;
				if (f.type === 'password') {
					const eye = h('button', { type: 'button', class: 'sui-eye', title: 'Show / hide',
						onclick: () => { input.type = input.type === 'password' ? 'text' : 'password'; } }, '👁');
					ctl = h('div', { class: 'sui-pw' }, input, eye);
				}
				if (f.button) { // {label, onClick(values, {set(name,value), refresh()})}: small action next to the input
					const b = h('button', { type: 'button', class: 'sui-btn' }, f.button.label);
					b.addEventListener('click', async () => {
						if (busy) return;
						showErr('');
						const old = b.textContent;
						b.disabled = true; b.textContent = '…';
						try { await f.button.onClick(vals(), ctx); }
						catch (e) { showErr((e && e.message) || String(e)); }
						finally { b.disabled = false; b.textContent = old; }
					});
					ctl = h('div', { class: 'sui-inline' }, ctl, b);
				}
				f._hint = h('div', { class: 'sui-hint' }, f.hint || '');
				const lbl = h('label', {}, f.label || f.name);
				f._row = f.type === 'checkbox'
					? h('div', { class: 'sui-field inline' }, ctl, lbl, f._hint)
					: h('div', { class: 'sui-field' }, lbl, ctl, f._hint);
				body.append(f._row);
				if (!first && f.type !== 'select' && f.type !== 'checkbox' && f.type !== 'list') first = input;
				if (!first && f._listFilter) first = f._listFilter;
			}
			body.append(errEl);

			let busy = false;
			const cancelBtn = h('button', { class: 'sui-btn', type: 'button' }, opts.cancelText || 'Cancel');
			const okBtn = h('button', { class: 'sui-btn ' + (opts.danger ? 'danger' : 'primary'), type: 'button' }, opts.okText || 'OK');
			const setBusy = b => { busy = b; okBtn.disabled = b; cancelBtn.disabled = b; };
			const dlg = h('div', { class: 'sui-dlg', role: 'dialog' },
				h('h3', { class: 'sui-dlg-title' }, opts.title || ''), body,
				h('div', { class: 'sui-dlg-foot' }, cancelBtn, okBtn));
			const overlay = h('div', { class: 'sui-dlg-overlay' }, dlg);

			const finish = v => {
				document.removeEventListener('keydown', onKey, true);
				const i = stack.indexOf(dlg); if (i >= 0) stack.splice(i, 1);
				overlay.remove();
				resolve(v);
			};
			const showErr = m => { errEl.textContent = m; };
			const submit = async () => {
				if (busy) return;
				showErr('');
				const v = vals();
				for (const f of fields) {
					if (f.required && f.type !== 'note' && visible(f) && !String(v[f.name] === undefined ? '' : v[f.name]).length)
						return showErr((f.label || f.name) + ' is required');
				}
				setBusy(true);
				try {
					if (opts.validate) { const m = await opts.validate(v); if (m) return showErr(m); }
					const r = opts.onSubmit ? await opts.onSubmit(v) : undefined;
					finish(r === undefined ? v : r);
				} catch (e) {
					showErr((e && e.message) || String(e));
				} finally { setBusy(false); }
			};
			function onKey(e) {
				if (stack[stack.length - 1] !== dlg) return;
				if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); if (!busy) finish(null); }
				else if (e.key === 'Enter' && e.target.tagName !== 'TEXTAREA' && e.target.tagName !== 'BUTTON') { e.preventDefault(); submit(); }
			}
			cancelBtn.addEventListener('click', () => { if (!busy) finish(null); });
			okBtn.addEventListener('click', submit);
			stack.push(dlg);
			document.addEventListener('keydown', onKey, true);
			document.body.appendChild(overlay);
			sync();
			setTimeout(() => first && first.focus(), 0);
		});
	}

	async function confirm(message, o = {}) {
		const r = await ask({ title: o.title || 'Confirm', note: message, okText: o.okText || 'OK', danger: o.danger });
		return r !== null;
	}

	// ── Settings shell ─────────────────────────────────────────────────
	const cats = [];
	let overlay = null, panel, bodyEl, navEl, contentEl, titleEl, current = null;
	let renderGen = 0; // newest render wins; stale async renders are discarded
	const api = { refresh: () => (current ? show(current, { keepScroll: true }) : null), toast };
	const HIST = 'settings-modal';

	function build() {
		injectCss();
		titleEl = h('h3', {}, 'Settings');
		const back = h('button', { class: 'sui-back', title: 'Back', onclick: showList }, '‹');
		const x = h('button', { class: 'sui-x', title: 'Close', onclick: close }, '×');
		navEl = h('div', { class: 'sui-nav' });
		contentEl = h('div', { class: 'sui-content' });
		bodyEl = h('div', { class: 'sui-body' }, navEl, contentEl);
		panel = h('div', { class: 'sui-panel' }, h('div', { class: 'sui-head' }, back, titleEl, x), bodyEl);
		overlay = h('div', { class: 'sui-overlay', id: 'sui-overlay' }, panel);
		document.body.appendChild(overlay);
		const fit = () => {
			const v = window.visualViewport;
			if (!v || !overlay) return;
			overlay.style.setProperty('--sui-h', v.height + 'px');
			overlay.style.setProperty('--sui-top', v.offsetTop + 'px');
		};
		if (window.visualViewport) {
			window.visualViewport.addEventListener('resize', fit);
			window.visualViewport.addEventListener('scroll', fit);
		}
		fit();
	}

	// An icon is either a short text (emoji) or trusted SVG markup starting with "<svg".
	function iconNode(ic) {
		if (typeof ic === 'string' && ic.trim().startsWith('<svg')) { const s = h('span', { class: 'sui-ico' }); s.innerHTML = ic; return s; }
		return h('span', {}, ic || '•');
	}

	function renderNav() {
		navEl.replaceChildren(
			...cats.map(c => h('div', { class: 'sui-nav-item' + (c.id === current ? ' active' : ''), onclick: () => show(c.id) },
				iconNode(c.icon), c.title)),
			h('a', { class: 'sui-nav-item', href: 'guide.html', target: '_blank', style: 'text-decoration:none' },
				h('span', {}, '📖'), 'Help / Guide'));
	}

	async function show(id, { keepScroll } = {}) {
		const c = cats.find(x => x.id === id);
		if (!c || !overlay) return;
		const sc = keepScroll ? contentEl.scrollTop : 0;
		current = id;
		const gen = ++renderGen;
		panel.classList.add('has-cat');
		bodyEl.classList.add('has-cat');
		titleEl.textContent = c.title;
		renderNav();
		const tmp = h('div');
		try { await c.render(tmp, api); }
		catch (e) { console.error(e); tmp.replaceChildren(h('div', { class: 'sui-err' }, 'Failed to load: ' + (e.message || e))); }
		if (current !== id || gen !== renderGen) return;
		contentEl.replaceChildren(...Array.from(tmp.childNodes));
		contentEl.scrollTop = sc;
	}

	function showList() {
		current = null;
		renderGen++;
		panel.classList.remove('has-cat');
		bodyEl.classList.remove('has-cat');
		titleEl.textContent = 'Settings';
		contentEl.replaceChildren();
		renderNav();
	}

	const isOpen = () => !!overlay && overlay.style.display === 'flex';
	const isMobile = () => !!(window.matchMedia && window.matchMedia('(max-width:700px)').matches);

	function open(catId) {
		if (!overlay) build();
		overlay.style.display = 'flex';
		if (catId) show(catId);
		else if (!isMobile() && cats.length) show(cats[0].id);
		else showList();
		if (typeof NavManager !== 'undefined' && NavManager.pushState) NavManager.pushState(HIST); // Studio: Back button closes
	}
	function hide() {
		if (overlay) overlay.style.display = 'none';
		current = null;
	}
	function close() {
		if (history.state && history.state.context === HIST) history.back(); // popstate -> hide()
		else hide();
	}
	window.addEventListener('popstate', () => {
		if (isOpen() && !(history.state && history.state.context === HIST)) hide();
	});

	function registerCategory(c) {
		const i = cats.findIndex(x => x.id === c.id);
		if (i >= 0) cats.splice(i, 1);
		cats.push(c);
		cats.sort((a, b) => (a.order || 0) - (b.order || 0));
		if (overlay) renderNav();
	}

	window.SettingsUI = { h, ask, confirm, toast, open, close, registerCategory, ensureCss: injectCss,
		refresh: api.refresh, isOpen, currentCategory: () => current };
})();
