/*
 * Copyright (c) 2025-2026 Taras Greben
 * SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial-pcb-retrace
 * See LICENSE file for details.
 */

/*
 * resolve-core.js - Which KiCad symbol should a generic component get? (no UI, no schematic state)
 * Requires kicad-filter.js and settings-store.js.
 *
 * Order for each unresolved component:
 *   1. selector in its description, e.g. "... [name:PMBT3904 pins:3]", if it matches exactly ONE symbol
 *   2. the global rules below (first enabled matching rule whose symbol exists and fits wins)
 *   3. Value equal to a symbol name (case-insensitive), e.g. LM358, if that is unique
 * A symbol "fits" when it has more pins than the highest connected pin index.
 *
 * Rules are global settings (all devices/boards):
 *   { id, name, enabled, ref: "C" or "D, LED", descAny: ["electrolytic", ...], valueRegex: "", library, symbol }
 *   ref        reference-designator letters, compared exactly (C matches C12, not CN1)
 *   descAny    optional: description text must contain one of these words
 *   valueRegex optional: Value must match (case-insensitive)
 */
(function () {
	'use strict';
	const KEY_RULES = 'schematic.resolveRules';
	const KEY_AUTO = 'schematic.autoResolve';
	const KF = () => window.KicadFilter;

	const mk = (id, name, ref, descAny, library, symbol) => ({ id, name, enabled: true, ref, descAny, valueRegex: '', library, symbol });
	const DEFAULT_RULES = [
		mk('def-cap-pol', 'Polarized capacitor', 'C', ['electrolytic', 'tantalum', 'polarized', 'polarised'], 'Device', 'C_Polarized'),
		mk('def-cap', 'Capacitor', 'C', [], 'Device', 'C'),
		mk('def-res', 'Resistor', 'R', [], 'Device', 'R'),
		mk('def-pot', 'Potentiometer', 'RV, VR, POT', [], 'Device', 'R_Potentiometer'),
		mk('def-ind', 'Inductor', 'L', [], 'Device', 'L'),
		mk('def-ferrite', 'Ferrite bead', 'FB', [], 'Device', 'FerriteBead'),
		mk('def-led', 'LED', 'LED', [], 'Device', 'LED'),
		mk('def-led-d', 'LED (named in description)', 'D', ['led'], 'Device', 'LED'),
		mk('def-zener', 'Zener diode', 'Z, ZD', [], 'Device', 'D_Zener'),
		mk('def-zener-d', 'Zener diode (named in description)', 'D', ['zener'], 'Device', 'D_Zener'),
		mk('def-diode', 'Diode', 'D', [], 'Device', 'D'),
		mk('def-fuse', 'Fuse', 'F', [], 'Device', 'Fuse'),
		mk('def-xtal', 'Crystal', 'Y', [], 'Device', 'Crystal'),   // not X: some tools use X for connectors
	];

	// ── rules ──────────────────────────────────────────────────────────
	const refList = r => String(r.ref || '').split(/[\s,;]+/).filter(Boolean).map(s => s.toUpperCase());
	function normalizeRule(r) {
		if (!r || typeof r !== 'object') return null;
		const descAny = (Array.isArray(r.descAny) ? r.descAny : String(r.descAny || '').split(',')).map(s => String(s).trim()).filter(Boolean);
		const out = {
			id: String(r.id || ('r-' + Math.random().toString(36).slice(2, 10))),
			name: String(r.name || '').trim(), enabled: r.enabled !== false,
			ref: refList(r).join(', '), descAny, valueRegex: String(r.valueRegex || '').trim(),
			library: String(r.library || '').trim(), symbol: String(r.symbol || '').trim(),
		};
		return out.ref && out.library && out.symbol ? Object.assign(out, { name: out.name || `${out.ref} → ${out.library}:${out.symbol}` }) : null;
	}
	function validateRule(r) {   // -> error string | null
		if (!refList(r).length) return 'Reference prefix is required (for example C or D, LED)';
		if (!refList(r).every(p => /^[A-Z]+$/.test(p))) return 'Reference prefixes are letters only';
		if (!r.library || !r.symbol) return 'Choose a KiCad symbol';
		if (r.valueRegex) { try { new RegExp(r.valueRegex, 'i'); } catch (e) { return 'Value pattern is not a valid regular expression'; } }
		return null;
	}
	function matchRule(rule, comp) {
		if (!rule.enabled) return false;
		const prefix = (String(comp.ref || '').match(/^[A-Za-z]+/) || [''])[0].toUpperCase();
		if (!refList(rule).includes(prefix)) return false;
		if (rule.descAny && rule.descAny.length) {
			const text = KF().fromDescription(comp.desc).text.toLowerCase();
			if (!rule.descAny.some(w => text.includes(String(w).toLowerCase()))) return false;
		}
		if (rule.valueRegex) {
			try { if (!new RegExp(rule.valueRegex, 'i').test(String(comp.value || ''))) return false; } catch (_) { return false; }
		}
		return true;
	}
	function describeRule(r) {
		return `Reference ${r.ref}` + (r.descAny && r.descAny.length ? ` · description contains ${r.descAny.join(' / ')}` : '') +
			(r.valueRegex ? ` · value matches /${r.valueRegex}/` : '');
	}

	// ── settings (global, not per device/board) ────────────────────────
	// autoResolve is OFF by default: existing schematics must never change behind the user's back.
	async function loadConfig() {
		const auto = await window.AppSettings.get(KEY_AUTO, false);
		const stored = await window.AppSettings.get(KEY_RULES, null);
		const rules = stored && Array.isArray(stored.rules) ? stored.rules.map(normalizeRule).filter(Boolean) : DEFAULT_RULES.map(r => Object.assign({}, r, { descAny: r.descAny.slice() }));
		return { autoResolve: auto === true, rules, isDefault: !stored };
	}
	const saveRules = rules => window.AppSettings.set(KEY_RULES, { version: 1, rules: rules.map(normalizeRule).filter(Boolean) }, 'components');
	const resetRules = () => window.AppSettings.remove(KEY_RULES);
	const setAutoResolve = v => window.AppSettings.set(KEY_AUTO, !!v, 'components');

	// ── engine ─────────────────────────────────────────────────────────
	const lastConnected = comp => { let k = -1; comp.pins.forEach((p, i) => { if (p.net) k = i; }); return k; };

	// env: { symbolsByPins(n) -> Promise<record[]>, findSymbol(library, name) -> Promise<record|null> }
	async function resolveComponent(comp, cfg, env) {
		const last = lastConnected(comp);
		const fits = s => s.pinCount > last;
		let note = '';

		const sel = KF().fromDescription(comp.desc);
		if (sel.filter) {
			const f = KF().parse(sel.filter);
			const found = (await env.symbolsByPins(f.pins || comp.pins.length)).filter(s => KF().test(s, f) && fits(s));
			if (found.length === 1) return { symbol: found[0], reason: 'selector' };
			note = found.length ? `selector matches ${found.length} symbols` : 'selector matches no symbol';
		}

		let matched = false;
		for (const rule of cfg.rules) {
			if (!matchRule(rule, comp)) continue;
			matched = true;
			const s = await env.findSymbol(rule.library, rule.symbol);
			if (!s) { note = `${rule.library}:${rule.symbol} is not in the imported libraries`; continue; }
			if (!fits(s)) { note = `${s.symbol} has ${s.pinCount} pins but pin ${last + 1} is connected`; continue; }
			return { symbol: s, reason: 'rule', ruleName: rule.name };
		}

		if (comp.value) {
			const v = String(comp.value).toLowerCase();
			const found = (await env.symbolsByPins(comp.pins.length)).filter(s => s.symbol.toLowerCase() === v && fits(s));
			if (found.length === 1) return { symbol: found[0], reason: 'name' };
			if (found.length > 1 && !note) note = `Value matches ${found.length} symbols`;
		}
		return { symbol: null, reason: 'none', note: note || (matched ? 'no usable symbol' : 'no rule matches') };
	}

	async function plan(comps, cfg, env) {
		const items = [];
		for (const comp of comps) items.push(Object.assign({ comp }, await resolveComponent(comp, cfg, env)));
		return items;
	}

	// For the confirmation dialog / toast
	function describePlan(items) {
		const groups = new Map(), skipped = [];
		for (const it of items) {
			if (!it.symbol) { skipped.push({ ref: it.comp.ref, why: it.note }); continue; }
			const how = it.reason === 'selector' ? 'selector in description' : it.reason === 'rule' ? `rule “${it.ruleName}”` : 'Value equals symbol name';
			const key = `${it.symbol.library}:${it.symbol.symbol}|${how}`;
			if (!groups.has(key)) groups.set(key, { symbol: `${it.symbol.library}:${it.symbol.symbol}`, how, refs: [] });
			groups.get(key).refs.push(it.comp.ref);
		}
		const assign = [...groups.values()].sort((a, b) => b.refs.length - a.refs.length);
		return { assignCount: assign.reduce((n, g) => n + g.refs.length, 0), assign, skipped };
	}

	window.ResolveCore = { KEY_RULES, KEY_AUTO, DEFAULT_RULES, normalizeRule, validateRule, matchRule, describeRule, refList,
		loadConfig, saveRules, resetRules, setAutoResolve, resolveComponent, plan, describePlan };
})();
