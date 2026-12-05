/*
 * Copyright (c) 2025-2026 Taras Greben
 * SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial-pcb-retrace
 * See LICENSE file for details.
 */

// ── Auto-resolve: replace generic placeholders with KiCad symbols ───────────
// Decision logic lives in resolve-core.js (selector -> global rules -> exact Value name).
// This module applies a plan to the schematic as ONE undo step and ONE full re-route.
import { db } from './db.js';
import { S } from './state.js';
import { assignKiCadSymbol, toast, updateSidePanels } from './ui.js';
import { buildAndRoute } from './layout.js';
import { pushHistory, discardLastHistory } from './history.js';
import { autoImportDeviceLib } from './kicad.js';

const RC = () => window.ResolveCore;

function makeEnv() {
	const byPins = new Map(), byLib = new Map();
	return {
		symbolsByPins: n => { if (!byPins.has(n)) byPins.set(n, db.getKicadSymbolsByPinCount(n)); return byPins.get(n); },
		findSymbol: async (lib, name) => {
			if (!byLib.has(lib)) byLib.set(lib, db.getKicadSymbols(lib));
			return (await byLib.get(lib)).find(s => s.symbol === name) || null;
		},
	};
}

// Components that still have a generic (built-in) symbol; `ids` restricts to a set (newly created ones).
export async function planAutoResolve({ ids = null } = {}) {
	await autoImportDeviceLib();   // the standard Device library must be there before anything is looked up
	const cfg = await RC().loadConfig();
	const comps = S.components.filter(c => c.type !== 'KICAD' && (!ids || ids.has(c.id)));
	return { cfg, items: await RC().plan(comps, cfg, makeEnv()) };
}

// Atomic for Undo: a single full snapshot is taken before anything changes.
export async function applyPlan(items) {
	const todo = items.filter(it => it.symbol);
	if (!todo.length) return [];
	pushHistory(true);
	const done = [];
	for (const it of todo) {
		const r = await assignKiCadSymbol(it.comp, { ...it.symbol, parsed: JSON.parse(it.symbol.parsedData) });
		if (r.ok) done.push(it); else { it.symbol = null; it.note = r.message; }
	}
	if (!done.length) { discardLastHistory(); return done; }
	await buildAndRoute({}, false);
	const app = await import('./app.js');
	for (const it of done) await app.saveComponentLayout(it.comp.id);
	updateSidePanels();
	return done;
}

// After a schematic is generated: only components that were just created, only if enabled in Settings.
export async function autoResolveNew(ids) {
	if (!ids || !ids.size) return [];
	if (!(await RC().loadConfig()).autoResolve) return [];
	const { items } = await planAutoResolve({ ids });
	const done = await applyPlan(items);
	if (done.length) toast(`Assigned ${done.length} KiCad symbol${done.length === 1 ? '' : 's'} — Undo reverts them all`);
	return done;
}

const short = refs => refs.slice(0, 6).join(', ') + (refs.length > 6 ? ', …' : '');
function summary(d) {
	const lines = [`Assign ${d.assignCount} KiCad symbol${d.assignCount === 1 ? '' : 's'} (one Undo step reverts them all):`];
	d.assign.forEach(g => lines.push(`• ${g.refs.length} × ${g.symbol} — ${g.how}: ${short(g.refs)}`));
	if (d.skipped.length) {
		lines.push('', `Left as they are (${d.skipped.length}):`);
		d.skipped.slice(0, 8).forEach(s => lines.push(`• ${s.ref} — ${s.why}`));
		if (d.skipped.length > 8) lines.push(`• … and ${d.skipped.length - 8} more`);
	}
	return lines.join('\n');
}

// The 🧩 button: preview, confirm, apply.
export async function autoResolveInteractive() {
	const SUI = window.SettingsUI;
	const { items } = await planAutoResolve();
	if (!items.length) { toast('Every component already has a KiCad symbol.'); return; }
	const d = RC().describePlan(items);
	if (!d.assignCount) {
		await SUI.ask({ title: 'Nothing to assign', cancelText: 'Close', okText: 'OK',
			note: `No component matched a selector, a rule or a symbol name.\n\n` + d.skipped.slice(0, 10).map(s => `• ${s.ref} — ${s.why}`).join('\n') +
				`\n\nRules can be edited in Settings → Symbol mapping.` });
		return;
	}
	if (!(await SUI.confirm(summary(d), { title: 'Resolve symbols', okText: 'Assign' }))) return;
	const done = await applyPlan(items);
	toast(done.length ? `Assigned ${done.length} KiCad symbol${done.length === 1 ? '' : 's'} — Undo reverts them all` : 'Nothing could be assigned', done.length ? '' : 'warn');
}
