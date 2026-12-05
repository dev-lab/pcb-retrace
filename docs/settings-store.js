/*
 * Copyright (c) 2025-2026 Taras Greben
 * SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial-pcb-retrace
 * See LICENSE file for details.
 */

/*
 * settings-store.js - Generic key/value application settings (IndexedDB store "settings").
 *   await AppSettings.get('schematic.autoResolve', true)
 *   await AppSettings.set('schematic.resolveRules', {...}, 'components')
 *   await AppSettings.list('components') -> [{key, value}]
 *   await AppSettings.remove(key)
 * Values must be JSON-serialisable (they are cloned on the way in and out).
 * Global (not per device/board). Never put secrets here: use the vault.
 */
(function () {
	'use strict';
	const STORE = 'settings';

	async function tx(mode, fn) {
		const d = await window.PcbDbCore.connect();
		return new Promise((resolve, reject) => {
			const t = d.transaction(STORE, mode);
			let out;
			try { out = fn(t.objectStore(STORE)); } catch (e) { try { t.abort(); } catch (_) {} return reject(e); }
			t.oncomplete = () => resolve(out instanceof IDBRequest ? out.result : out);
			t.onerror = () => reject(t.error);
			t.onabort = () => reject(t.error || new Error('transaction aborted'));
		});
	}
	const clone = v => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

	async function get(key, dflt) {
		const r = await tx('readonly', s => s.get(key));
		return r === undefined ? dflt : clone(r.value);
	}
	async function set(key, value, category) {
		if (!key || typeof key !== 'string') throw new Error('Setting key required');
		if (value === undefined) throw new Error('Setting value must not be undefined (use remove)');
		const cur = await tx('readonly', s => s.get(key));
		const cat = category || (cur && cur.category) || key.split('.')[0];
		await tx('readwrite', s => s.put({ key, category: cat, value: clone(value), lastModified: Date.now() }));
	}
	const remove = key => tx('readwrite', s => s.delete(key));
	async function list(category) {
		const rows = await tx('readonly', s => s.index('category').getAll(category));
		return rows.map(r => ({ key: r.key, value: clone(r.value) })).sort((a, b) => a.key.localeCompare(b.key));
	}

	window.AppSettings = { get, set, remove, list };
})();
