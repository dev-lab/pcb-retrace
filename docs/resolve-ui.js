/*
 * Copyright (c) 2025-2026 Taras Greben
 * SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial-pcb-retrace
 * See LICENSE file for details.
 */

/*
 * resolve-ui.js - Settings category "Schematic symbols": the global rules that decide which
 * KiCad symbol a generic component (R, C, ...) gets, and the auto-resolve switch.
 * Requires settings-ui.js, kicad-filter.js, settings-store.js, resolve-core.js.
 */
(function () {
	'use strict';
	const SUI = window.SettingsUI, h = SUI.h, RC = window.ResolveCore, KF = window.KicadFilter;

	// ── lightweight symbol index (no parsedData) for the picker and the "not found" badges ──
	let index = null, indexAt = 0;
	async function loadSymbolIndex() {
		if (index && Date.now() - indexAt < 30000) return index;
		const d = await window.PcbDbCore.connect();
		const out = [];
		await new Promise((resolve, reject) => {
			const tx = d.transaction('kicadSymbols', 'readonly');
			tx.objectStore('kicadSymbols').openCursor().onsuccess = e => {
				const c = e.target.result;
				if (!c) return;
				const v = c.value;
				out.push({ id: v.id, library: v.library, symbol: v.symbol, reference: v.reference, description: v.description,
					keywords: v.keywords, fp_filters: v.fp_filters, pinCount: v.pinCount });
				c.continue();
			};
			tx.oncomplete = resolve; tx.onerror = () => reject(tx.error);
		});
		index = out; indexAt = Date.now();
		return out;
	}

	const act = (api, fn) => async () => {
		try { await fn(); }
		catch (e) { if (!(e && e.code === 'cancelled')) SUI.toast((e && e.message) || String(e), 'err'); }
		api.refresh();
	};

	// ── rule dialog ────────────────────────────────────────────────────
	function ruleDialog(rule, idx) {
		const fields = [
			{ name: 'name', label: 'Rule name', value: rule ? rule.name : '', placeholder: 'e.g. Electrolytic capacitor' },
			{ name: 'ref', label: 'Reference letters', value: rule ? rule.ref : '', required: true, placeholder: 'C   or   D, LED',
				hint: 'Compared exactly: C matches C12 but not CN1.' },
			{ name: 'descAny', label: 'Description contains any of (optional)', value: rule ? rule.descAny.join(', ') : '', placeholder: 'electrolytic, tantalum' },
			{ name: 'valueRegex', label: 'Value matches (optional regular expression)', value: rule ? rule.valueRegex : '', placeholder: '^\\d+\\s*[uµ]F' },
		];
		if (idx.length) {
			fields.push({ name: 'symbol', label: 'KiCad symbol', type: 'list', required: true,
				value: rule ? `${rule.library}:${rule.symbol}` : '', query: rule ? `lib:${rule.library} name:${rule.symbol}` : 'lib:device ',
				placeholder: 'Filter: lib:device name:C_Pol pins:2 …',
				options: idx.map(s => ({ value: `${s.library}:${s.symbol}`, label: `${s.library}:${s.symbol}`,
					sub: `${s.description ? s.description + ' · ' : ''}${s.pinCount} pins`, sym: s })),
				filter: (q, o) => KF.test(o.sym, KF.parse(q)) });
		} else {
			fields.push({ type: 'note', warn: true, text: 'No KiCad symbols imported yet — import the Device library in Settings → Symbol libraries, or type the symbol below.' });
			fields.push({ name: 'symbolText', label: 'KiCad symbol (Library:Name)', value: rule ? `${rule.library}:${rule.symbol}` : '', required: true, placeholder: 'Device:R' });
		}
		fields.push({ name: 'enabled', label: 'Enabled', type: 'checkbox', value: rule ? rule.enabled : true });

		return SUI.ask({
			title: rule ? 'Edit rule' : 'Add rule', fields, okText: 'Save',
			onSubmit: v => {
				const full = String(v.symbol || v.symbolText || '');
				const i = full.indexOf(':');
				const raw = { id: rule ? rule.id : undefined, name: v.name, enabled: !!v.enabled, ref: v.ref, descAny: v.descAny, valueRegex: v.valueRegex,
					library: i > 0 ? full.slice(0, i).trim() : '', symbol: i > 0 ? full.slice(i + 1).trim() : '' };
				const err = RC.validateRule(raw);
				if (err) throw new Error(err);
				return RC.normalizeRule(raw);
			},
		});
	}

	// ── category ───────────────────────────────────────────────────────
	async function renderCategory(el, api) {
		const [cfg, idx] = await Promise.all([RC.loadConfig(), loadSymbolIndex()]);
		const have = new Set(idx.map(s => `${s.library}:${s.symbol}`));
		const libs = new Set(idx.map(s => s.library));
		const btn = (label, fn, cls = '', extra = {}) => h('button', Object.assign({ class: 'sui-btn ' + cls, onclick: act(api, fn) }, extra), label);
		const saveRules = rules => RC.saveRules(rules);

		el.append(h('div', { class: 'sui-note' },
			'In the Schema view, 🧩 Resolve symbols replaces the generic rectangles (resistors, capacitors, …) with KiCad symbols. For each component it uses, in this order:\n' +
			'1. a selector in its BOM description, e.g. [name:PMBT3904 pins:3], if it matches exactly one symbol;\n' +
			'2. the rules below (the first matching rule wins);\n' +
			'3. its Value, if that equals a symbol name exactly (e.g. LM358).\n' +
			'Components that already have a KiCad symbol are never changed. These rules apply to all devices and boards.'));

		const auto = h('input', { type: 'checkbox', id: 'rs-auto' });
		auto.checked = cfg.autoResolve;
		auto.addEventListener('change', act(api, async () => {
			await RC.setAutoResolve(auto.checked);
			SUI.toast(auto.checked ? 'New schematic components will be resolved automatically.' : 'Symbols are resolved only when you press the button.');
		}));
		el.append(h('h4', {}, 'Automation'),
			h('div', { class: 'sui-card' },
				h('label', { style: 'display:flex;gap:.5rem;align-items:flex-start;cursor:pointer' }, auto,
					h('span', {}, h('strong', {}, 'Resolve newly generated components automatically'),
						h('div', { class: 'sui-muted' }, 'Off by default: symbols are then assigned only when you press 🧩 Resolve symbols in the Schema view. ' +
							'When on, components that appear for the first time in a schematic are resolved as soon as it is generated (you can undo it in one step). ' +
							'Diagrams you already have are not touched either way.')))));

		el.append(h('h4', {}, 'Rules'));
		el.append(h('div', { class: 'sui-muted', style: 'margin-bottom:.5rem' },
			idx.length ? `${idx.length} symbols from ${libs.size} librar${libs.size === 1 ? 'y' : 'ies'} are available.`
			: 'No KiCad symbols imported yet — import the Device library in Settings → Symbol libraries.'));
		const rules = cfg.rules;
		rules.forEach((r, i) => {
			const missing = idx.length && !have.has(`${r.library}:${r.symbol}`);
			el.append(h('div', { class: 'sui-card' },
				h('div', { class: 'sui-card-top' }, h('span', { class: 'sui-card-title' }, r.name),
					r.enabled ? null : h('span', { class: 'sui-badge warn' }, 'disabled'),
					missing ? h('span', { class: 'sui-badge warn', title: 'This rule is skipped until the library is imported' }, 'symbol not imported') : null),
				h('div', { class: 'sui-muted' }, RC.describeRule(r)),
				h('div', {}, `→ ${r.library}:${r.symbol}`),
				h('div', { class: 'sui-actions' },
					i > 0 ? btn('▲', () => { const l = rules.slice(); [l[i - 1], l[i]] = [l[i], l[i - 1]]; return saveRules(l); }, '', { title: 'Move up (rules are tried top to bottom)' }) : null,
					i < rules.length - 1 ? btn('▼', () => { const l = rules.slice(); [l[i + 1], l[i]] = [l[i], l[i + 1]]; return saveRules(l); }, '', { title: 'Move down' }) : null,
					btn('Edit', async () => { const nr = await ruleDialog(r, idx); if (nr) await saveRules(rules.map(x => (x.id === r.id ? nr : x))); }),
					btn(r.enabled ? 'Disable' : 'Enable', () => saveRules(rules.map(x => (x.id === r.id ? Object.assign({}, x, { enabled: !x.enabled }) : x)))),
					btn('Delete', async () => { if (await SUI.confirm(`Delete the rule “${r.name}”?`, { title: 'Delete rule', okText: 'Delete', danger: true })) await saveRules(rules.filter(x => x.id !== r.id)); }, 'danger'))));
		});
		el.append(h('div', { class: 'sui-actions' },
			btn('+ Add rule', async () => { const nr = await ruleDialog(null, idx); if (nr) await saveRules(rules.concat(nr)); }, 'primary'),
			cfg.isDefault ? null : btn('Reset to defaults', async () => {
				if (await SUI.confirm('Replace all rules with the built-in defaults? Your own rules will be lost.', { title: 'Reset rules', okText: 'Reset', danger: true })) await RC.resetRules();
			}, 'danger')));
	}

	SUI.registerCategory({ id: 'schematic', title: 'Symbol mapping',
		icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="1.8" y="8.5" width="6.5" height="7" rx="1" stroke-dasharray="2 1.6"/><path d="M10 12h4.4M12.4 10l2 2-2 2"/><path d="M16.5 8.5v7l4.5-3.5z"/><path d="M21.5 8.5v7"/></svg>',
		order: 50, render: renderCategory });
	window.ResolveUI = { loadSymbolIndex, invalidate: () => { index = null; } };
})();
