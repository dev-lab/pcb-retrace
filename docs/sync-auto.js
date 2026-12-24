/*
 * Copyright (c) 2025-2026 Taras Greben
 * SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial-pcb-retrace
 * See LICENSE file for details.
 */

/*
 * sync-auto.js - Background sync of the current device + the toolbar button. Requires sync-ui.js.
 *
 * Triggers (only for devices with "Auto" on): start, returning to the tab / window / network, 4 s after the last
 * edit (immediately when the tab/window loses focus), and a peek (every 2 s for 90 s after coming back to the tab, otherwise every 30 s) at the server's manifest. The peek is one small GET, so a full sync (which reads the
 * whole local device) only runs when something actually changed. Background runs wait for an idle moment, never show
 * a dialog and never ask for a passphrase. Network, IndexedDB and SHA-256 are asynchronous and photo hashes are cached;
 * what remains on the main thread is brief.
 * Devices with Auto off are only synced with the button.
 */
(function () {
	'use strict';
	const EDIT_DELAY = 4000, TICK = 2000, POLL_EVERY = 15, CATCH_UP = 90000;   // POLL_EVERY in ticks: a peek every 30 s
	const COLOR = { synced: '#059669', syncing: '#2563eb', pending: '#d97706', offline: '#94a3b8', attention: '#dc2626', manual: '#64748b' };
	const SU = () => window.SyncUI;
	let cur = null, status = 'manual', msg = '', running = false, again = false, dirty = false, timer = null, backoff = 0, lastDev = null, ticks = 0, catchUntil = 0, leftAt = 0;

	const btn = () => document.getElementById('sync-btn');
	const idle = fn => (window.requestIdleCallback ? requestIdleCallback(fn, { timeout: 5000 }) : setTimeout(fn, 0));
	const clock = () => new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

	function paint() {
		const b = btn();
		if (!b) return;
		b.style.display = cur ? '' : 'none';
		b.style.color = COLOR[status] || '';
		b.firstElementChild.style.animation = status === 'syncing' ? 'spin 1s linear infinite' : '';
		b.title = 'Sync device — ' + msg;
	}
	function set(s, m) { status = s; msg = m; paint(); }

	async function refresh() {
		lastDev = currentDeviceId;
		const targetId = (await SU().mapping())[currentDeviceId];
		const auto = (await AppSettings.get('sync.auto', {}))[currentDeviceId] !== false;
		const t = targetId && (await SU().targets()).find(x => x.id === targetId);
		cur = targetId ? { dev: currentDeviceId, targetId, auto, slow: !!(t && t.noEtag) } : null;
		if (cur && (status === 'manual' || !cur.auto)) set(cur.auto ? 'pending' : 'manual', cur.auto ? 'waiting' : 'automatic sync is off');
		else paint();
	}

	function schedule(ms) {
		clearTimeout(timer);
		timer = setTimeout(() => idle(() => check(true)), ms);
	}

	function fail(e, manual) {
		const k = e && e.kind;
		if (['network', 'offline', 'timeout', 'server'].includes(k)) {
			backoff = Math.min(backoff ? backoff * 2 : 30000, 600000);
			set('offline', 'offline, retrying later');
			schedule(backoff);
		} else set('attention', (e && e.message) || String(e));
		if (manual && window.SettingsUI && !(e && e.code === 'cancelled')) SettingsUI.toast((e && e.message) || String(e), 'err');
	}

	async function run(manual) {
		if (running) { again = true; return; }
		const c = cur;
		if (!c || (!manual && !c.auto)) return;
		running = true; again = false; dirty = false;
		set('syncing', 'syncing…');
		try {
			const r = manual ? await SU().syncDevice(c.dev, c.targetId) : await SU().autoSync(c.dev, c.targetId);
			if (r === null) set(manual ? (c.auto ? 'pending' : 'manual') : 'attention', manual ? 'not synced' : 'press to do the first sync of this device');
			else { backoff = 0; set(c.auto ? 'synced' : 'manual', 'synced ' + clock()); }
		} catch (e) { fail(e, manual); }
		running = false;
		if (again || dirty) schedule(2000);
	}

	// Cheap decision: local edits -> run; otherwise only if the server moved on.
	async function check(force) {
		if (running) return;   // edits made meanwhile set 'dirty' and are picked up afterwards
		if (!cur || !cur.auto) return;
		if (dirty || force) return run(false);
		try { if (await SU().peek(cur.dev, cur.targetId)) await run(false); }
		catch (e) { fail(e, false); }
	}

	function edited() {
		dirty = true;
		if (cur && cur.auto && status !== 'syncing') set('pending', 'changes not yet synced');
		schedule(EDIT_DELAY);
	}
	// Leaving this browser/tab: push at once, do not wait for the edit timer (the user is probably about to use another browser).
	function leave() {
		leftAt = Date.now();
		if (cur && cur.auto && dirty) { clearTimeout(timer); run(false); }
	}
	// Coming back: catch up. Another browser may still be uploading what the user did there a moment ago, so for a while
	// the server is asked every 2 s. Changes made here meanwhile are merged record by record, whatever arrives first.
	async function wake() {
		await refresh();
		if (!cur || !cur.auto) return;
		if (Date.now() - leftAt > 5000) catchUntil = Date.now() + CATCH_UP;
		clearTimeout(timer);
		idle(check);
	}

	window.SyncAuto = { syncNow: () => run(true), refresh };
	window.addEventListener('pcb-edit', edited);
	window.addEventListener('storage', e => { if (e.key === 'pcb_last_edit') edited(); });   // the Schema iframe
	window.addEventListener('pcb-sync-config', () => refresh().then(() => cur && cur.auto && schedule(500)));
	document.addEventListener('visibilitychange', () => { if (document.hidden) leave(); else wake(); });
	window.addEventListener('blur', leave);
	window.addEventListener('pagehide', leave);
	window.addEventListener('focus', wake);
	window.addEventListener('online', () => { backoff = 0; wake(); });
	setInterval(async () => {
		if (document.hidden) return;
		if (currentDeviceId !== lastDev) { await refresh(); if (cur && cur.auto) schedule(500); return; }
		ticks++;
		const k = cur && cur.slow ? 4 : 1;   // compatibility mode: every check also lists a folder, so check less often
		if ((Date.now() < catchUntil ? ticks % (k + 1 - (k > 1 ? 0 : 1)) === 0 : ticks % (POLL_EVERY * k) === 0) && status !== 'attention') check();
	}, TICK);
	// Start: a full run once, which also pushes edits made while this tab was closed or offline.
	window.addEventListener('load', () => setTimeout(async () => { await refresh(); if (cur && cur.auto) run(false); }, 3000));
})();
