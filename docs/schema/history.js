/*
 * Copyright (c) 2025-2026 Taras Greben
 * SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial-pcb-retrace
 * See LICENSE file for details.
 */

// ── Undo history ─────────────────────────────────────────────
// Kept separate to avoid circular imports between interaction.js and ui.js.
//
//   pushHistory()      cheap snapshot: positions / rotations (drags, rotations, re-routes)
//   pushHistory(true)  FULL snapshot: also symbol, pin set and pin mapping of every component.
//                      Use it before anything that changes symbols; one entry = one undo step,
//                      however many components the operation touches (e.g. auto-resolve).
import { S }				 from './state.js';
import { routeWires } from './layout.js';
import { render }			from './draw.js';

const snapPos = c => ({ id: c.id, x: c.x, y: c.y, rotation: c.rotation, flipX: c.flipX });
const snapFull = c => ({
	...snapPos(c),
	type: c.type, componentTypeId: c.componentTypeId || null,
	kicadData: c.kicadData || null,			// replaced, never mutated in place: safe to keep by reference
	overrides: c.overrides || null,
	pins: c.pins.map(p => ({ ...p })),
});

export function pushHistory(full = false) {
	S.history.push(full
		? { full: true, comps: S.components.map(snapFull) }
		: JSON.stringify(S.components.map(snapPos)));
	if (S.history.length > 60) S.history.shift();
}

// Drop the entry just pushed (the operation turned out to change nothing).
export function discardLastHistory() { S.history.pop(); }

export function undo() {
	if (!S.history.length) {
		import('./ui.js').then(({ toast }) => toast('Nothing to undo', 'warn'));
		return;
	}
	const entry = S.history.pop();
	const snaps = typeof entry === 'string' ? JSON.parse(entry) : entry.comps;
	const ids = [];
	snaps.forEach(s => {
		const c = S.components.find(x => x.id === s.id);
		if (!c) return;
		let changed = c.x !== s.x || c.y !== s.y || c.rotation !== s.rotation || c.flipX !== s.flipX;
		if (s.pins) {		// full snapshot: restore symbol + pins too
			changed = changed || c.type !== s.type || (c.componentTypeId || null) !== s.componentTypeId ||
				c.pins.length !== s.pins.length || c.pins.some((p, i) => p.name !== s.pins[i].name || p.net !== s.pins[i].net);
			c.type = s.type; c.componentTypeId = s.componentTypeId; c.kicadData = s.kicadData;
			c.overrides = s.overrides; c.pins = s.pins.map(p => ({ ...p }));
		}
		if (changed) ids.push(c.id);
		c.x = s.x; c.y = s.y; c.rotation = s.rotation; c.flipX = s.flipX;
	});
	// routeWires() fully syncs all geometry (symbols, pin counts, rotations) and
	// positions into WireBender before calling routeAll().
	routeWires().then(async () => {
		const { saveComponentLayout } = await import('./app.js');
		for (const id of ids) await saveComponentLayout(id);
		import('./ui.js').then(({ updateSidePanels }) => updateSidePanels());
	});
	import('./ui.js').then(({ toast }) => toast('Undone'));
}
