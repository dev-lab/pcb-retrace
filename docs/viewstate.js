/*
 * Copyright (c) 2025-2026 Taras Greben
 * SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial-pcb-retrace
 * See LICENSE file for details.
 */

/* viewstate.js - per-board / per-device UI state (last tab, BOM selection, image view, inspect layers, schema selection) */

(function () {
	'use strict';
	const DELAY = 400, cache = new Map(), timers = new Map();
	const bkey = id => 'view.board.' + id, dkey = id => 'view.device.' + id;

	// Must be awaited before get/patch are used for a board. patch() on an unloaded board is ignored,
	// so a late write can never overwrite stored data.
	async function load(boardId) {
		if (!boardId) return {};
		if (!cache.has(boardId)) {
			let v = null;
			try { v = await window.AppSettings.get(bkey(boardId), null); } catch (_) {}
			if (!cache.has(boardId)) cache.set(boardId, v && typeof v === 'object' ? v : {});
		}
		return cache.get(boardId);
	}
	const get = id => cache.get(id) || {};

	function save(id) {
		clearTimeout(timers.get(id)); timers.delete(id);
		const s = cache.get(id);
		if (s) window.AppSettings.set(bkey(id), s, 'view').catch(() => {});
	}
	function patch(id, section, data) {
		const s = cache.get(id); if (!s) return;
		s[section] = Object.assign({}, s[section], data);
		clearTimeout(timers.get(id));
		timers.set(id, setTimeout(() => save(id), DELAY));
	}
	function clear(id, section) { const s = cache.get(id); if (s && s[section]) { delete s[section]; patch(id, '_', {}); } }
	function flush() { [...timers.keys()].forEach(save); }
	function remove(id) {
		clearTimeout(timers.get(id)); timers.delete(id); cache.delete(id);
		return window.AppSettings.remove(bkey(id)).catch(() => {});
	}

	async function getDeviceBoard(devId) {
		try { const v = await window.AppSettings.get(dkey(devId), null); return v && v.board || null; } catch (_) { return null; }
	}
	function setDeviceBoard(devId, boardId) {
		if (devId && boardId) window.AppSettings.set(dkey(devId), { board: boardId }, 'view').catch(() => {});
	}
	const removeDevice = devId => window.AppSettings.remove(dkey(devId)).catch(() => {});

	window.addEventListener('pagehide', flush);
	document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flush(); });

	window.ViewState = { load, get, patch, clear, flush, remove, getDeviceBoard, setDeviceBoard, removeDevice };
})();
