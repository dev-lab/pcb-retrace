/*
 * Copyright (c) 2025-2026 Taras Greben
 * SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial-pcb-retrace
 * See LICENSE file for details.
 */

/*
 * sync-ui.js - Settings -> Sync: servers, which device syncs where, import, conflict log.
 * Credentials live in Security & Credentials; only WebDAV ones bound to the server's host are offered.
 */
(function () {
	'use strict';
	const SUI = window.SettingsUI, V = window.Vault, h = SUI.h;
	const TYPE = 'syncTarget', ROLE = 'password', NEW = '__new__';
	const targets = () => AppSettings.get('sync.targets', []);
	const mapping = () => AppSettings.get('sync.devices', {});
	const newStore = () => new PcbSyncStore.SyncStore({ onApplied: refreshApp });

	// After a pull: refresh only what changed, and never throw away what the user is doing.
	async function refreshApp(info) {
		const val = id => document.getElementById(id).value, formId = val('inp-id'), old = bomData.find(c => c.id === formId);
		const dirty = old ? (val('inp-label').trim().toUpperCase() !== old.label || val('inp-value') !== (old.value || '') || val('inp-desc') !== (old.desc || ''))
			: !!(val('inp-label') || val('inp-value') || val('inp-desc'));
		deviceList = await db.getDevices();
		updateDeviceDropdown();
		if (info && info.deviceId !== currentDeviceId) return;
		const ids = ((info && info.boards) || []).filter(id => id !== '__device__');
		const structural = (await Promise.all(ids.map(async id => !!(await db.getProject(id)) !== bomList.some(b => b.id === id)))).some(Boolean);
		if (!structural && !ids.includes(currentBomId)) return;   // other boards changed: nothing visible here
		cvManager.clearFeats();
		window._syncRefresh = true;   // keeps the net being drawn in Inspect, and the Inspect view when it is not shown
		try { await loadDeviceBoms(); } finally { window._syncRefresh = false; }
		const c = formId && bomData.find(x => x.id === formId);
		if (c && !dirty) {
			await fillFormFromData(c);
			const row = document.querySelector(`#bom-body tr[data-id="${CSS.escape(c.id)}"]`);
			if (row) row.classList.add('editing');
		} else if (dirty) SUI.toast('Changes from the server arrived. The form you are editing was left as it is.');
	}

	// Changing where a device syncs drops its history, so the next sync is a "first sync" again.
	async function assign(devId, targetId) {
		const map = await mapping();
		if (targetId) map[devId] = targetId; else delete map[devId];
		await AppSettings.set('sync.devices', map, 'sync');
		await newStore().setBase(devId, null);
	}

	// The password exists in plain text only while fn runs.
	async function session(targetId, fn, opts = {}) {
		const t = (await targets()).find(x => x.id === targetId);
		const secret = t && await V.getSecretFor(TYPE, t.id, ROLE);
		if (!V.fits(secret, (t && t.type) || 'webdav', t && t.url)) throw new Error('Choose a credential for this server (Edit).');
		if (opts.interactive === false && !(await V.getVault(secret.vaultId)).unlocked)   // background runs never ask for a passphrase
			throw new SyncCore.SyncError('locked', 'The credential vault is locked. Press the sync button to unlock it.');
		let clientId = await AppSettings.get('sync.clientId', null);
		if (!clientId) await AppSettings.set('sync.clientId', clientId = uuid(), 'sync');
		return V.withSecret(secret.id, pass => {
			const auth = SyncNextcloud.basicAuth(secret.username, pass);
			const target = t.type === 's3' ? new SyncS3.S3Target({ url: t.url, bucket: t.bucket, region: t.region, folder: t.folder, noEtag: t.noEtag, access: secret.username, secret: pass })
				: new SyncNextcloud.NextcloudTarget({ url: t.url, folder: t.folder, authHeader: () => auth });
			const engine = new SyncCore.SyncEngine({ target, store: newStore(), clientId, validate: PcbSyncStore.validate, clock: PcbSyncStore.makeClock() });
			return fn(engine, target);
		});
	}

	async function editTarget(cur) {
		const secrets = await V.listSecrets(), used = cur && await V.getSecretFor(TYPE, cur.id, ROLE);
		return SUI.ask({
			title: cur ? 'Edit sync server' : 'Add sync server', okText: 'Save',
			note: 'Data, photos included, is stored unencrypted on the server. It must allow this origin: ' + location.origin,
			fields: [
				{ name: 'name', label: 'Name', required: true, value: cur ? cur.name : '' },
				{ name: 'type', label: 'Type', type: 'select', value: (cur && cur.type) || 'webdav', options: [{ value: 'webdav', label: 'WebDAV / Nextcloud' }, { value: 's3', label: 'S3 / MinIO' }] },
				{ name: 'url', label: 'Server URL', required: true, value: cur ? cur.url : '', placeholder: 'https://',
					hintFn: v => (v.type === 's3' ? 'The S3 API endpoint, for example https://minio.example.com:9000 (not the web console).'
						: 'The WebDAV files URL, for example https://cloud.example.com/remote.php/dav/files/USER/') },
				{ name: 'bucket', label: 'Bucket', required: true, value: cur ? cur.bucket || '' : '', showIf: { field: 'type', eq: 's3' } },
				{ name: 'region', label: 'Region', value: cur ? cur.region || 'us-east-1' : 'us-east-1', showIf: { field: 'type', eq: 's3' }, hint: 'MinIO: leave us-east-1.' },
				{ name: 'folder', label: 'Folder', required: true, value: cur ? cur.folder : 'pcb-retrace' },
				{ name: 'secret', label: 'Credential', type: 'select', options: [], value: used ? used.id : undefined,
					optionsFn: v => [...secrets.filter(s => V.fits(s, v.type, v.url)).map(s => ({ value: s.id, label: `${s.label} (${s.username}, vault: ${s.vaultId})` })),
						{ value: NEW, label: 'Add a new credential…' }],
					hint: 'Only credentials of this type for this server are listed (S3: user name = access key). Manage them in Security & Credentials.' },
			],
			onSubmit: async v => {
				const u = new URL(v.url);
				if (u.protocol !== 'https:' && u.hostname !== 'localhost') throw new Error('Use an https:// address.');
				let secretId = v.secret;
				if (secretId === NEW) {
					const s = await VaultUI.addCredentialDialog({ usage: v.type, host: u.host, label: v.name });
					if (!s) throw new Error('No credential was added.');
					if (!V.fits(s, v.type, v.url)) throw new Error('That credential is for another server.');
					secretId = s.id;
				}
				const t = { id: cur ? cur.id : uuid(), name: v.name, type: v.type, url: v.url, folder: v.folder, ...(v.type === 's3' ? { bucket: v.bucket, region: v.region || 'us-east-1' } : {}) };
				await AppSettings.set('sync.targets', [...(await targets()).filter(x => x.id !== t.id), t], 'sync');
				await V.setRef(secretId, { consumerType: TYPE, consumerId: t.id, role: ROLE });
				if (cur && (cur.url !== t.url || cur.folder !== t.folder || cur.bucket !== t.bucket || cur.type !== t.type))
					for (const [dev, id] of Object.entries(await mapping())) if (id === t.id) await assign(dev, id);
				const pr = await session(t.id, (e, target) => (t.type === 's3' ? target.probe() : target.mkdirs('')));   // proves URL, credentials, CORS (and conditional writes for S3)
				if (t.type === 's3' && !!t.noEtag !== !pr.etag) {   // can the browser read ETag headers?
					t.noEtag = !pr.etag;
					await AppSettings.set('sync.targets', [...(await targets()).filter(x => x.id !== t.id), t], 'sync');
					if (t.noEtag) SUI.toast('This server hides the ETag header (CORS): sync will use a slower compatibility mode.', 'err');
				}
			},
		});
	}

	async function deleteTarget(t) {
		if (!(await SUI.confirm(`Remove “${t.name}”? Data on the server and in this browser stays.`, { title: 'Remove server', okText: 'Remove', danger: true }))) return;
		for (const [dev, id] of Object.entries(await mapping())) if (id === t.id) await assign(dev, null);
		await V.removeRefsFor(TYPE, t.id);
		await AppSettings.set('sync.targets', (await targets()).filter(x => x.id !== t.id), 'sync');
	}

	const syncDevice = (devId, targetId) => session(targetId, async engine => {
		const opts = {};
		if (!(await engine.store.getBase(devId))) {
			const p = await engine.sync(devId, { dryRun: true });
			const info = `Changes to bring here: ${p.pull}\nChanges to send: ${p.push}`;
			if (p.kinds['first-link']) {
				const r = await SUI.ask({ title: 'The copies differ', okText: 'Sync',
					note: info + `\n${p.kinds['first-link']} board(s) exist in both places with different content. They are not mixed: the copy you choose REPLACES the other. Export a ZIP first if unsure.`,
					fields: [{ name: 'prefer', label: 'Keep', type: 'select', value: 'remote',
						options: [{ value: 'remote', label: 'The server copy' }, { value: 'local', label: 'This browser’s copy' }] }] });
				if (!r) return null;
				opts.prefer = r.prefer;
			} else if (!(await SUI.confirm(info, { title: 'First sync of this device', okText: 'Sync' }))) return null;
		}
		const r = await engine.sync(devId, opts);
		SUI.toast(`Sync: ${r.action}` + (r.conflicts.length ? `, ${r.conflicts.length} conflict(s) logged` : ''), 'ok');
		return r;
	});

	// Background variants: no dialogs, no passphrase prompts. autoSync returns null while the first sync is still to be done by hand.
	const autoSync = (devId, targetId) => session(targetId, async engine => (await engine.store.getBase(devId)) ? engine.sync(devId) : null, { interactive: false });
	// Cheap check (one small GET): did anyone else commit since our last sync?
	const peek = (devId, targetId) => session(targetId, async (engine, target) => {
		const base = await engine.store.getBase(devId);
		if (!base) return true;
		const g = await target.get(devId + '/manifest.json');
		return !g || JSON.parse(new TextDecoder().decode(g.bytes)).rev !== base.rev;
	}, { interactive: false });

	const cleanup = (devId, targetId) => session(targetId, async engine => {
		const r = await engine.gc(devId);
		SUI.toast(r.skipped ? `Nothing removed: ${r.skipped}.` : `Removed ${r.deleted} unused object(s)` + (r.bytes ? ` (${(r.bytes / 1048576).toFixed(1)} MB)` : ''), r.skipped ? 'err' : 'ok');
	});

	const importDevice = targetId => session(targetId, async (engine, target) => {
		const found = [];
		for (const id of await target.list('')) {
			if (!safeId(id) || deviceList.some(d => d.id === id)) continue;
			const g = await target.get(id + '/manifest.json');
			if (g) found.push({ value: id, label: String(JSON.parse(new TextDecoder().decode(g.bytes)).device.name) });
		}
		if (!found.length) return SUI.toast('No other devices on this server.');
		const r = await SUI.ask({ title: 'Import device', okText: 'Import', fields: [{ name: 'id', label: 'Device', type: 'select', options: found }] });
		if (!r) return;
		await assign(r.id, targetId);
		await engine.sync(r.id);
		SUI.toast('Device imported', 'ok');
	});

	// The first version stored one account in 'sync.config'.
	async function migrate() {
		const old = await AppSettings.get('sync.config', null);
		if (!old) return;
		const id = 'nextcloud', secret = await V.getSecretFor(TYPE, id, ROLE);
		if (secret) await V.updateSecretMeta(secret.id, { usage: 'webdav', host: old.url, username: old.user });
		await AppSettings.set('sync.targets', [{ id, name: 'Nextcloud', url: old.url, folder: old.folder }], 'sync');
		const map = {};
		for (const d of deviceList) if (await newStore().getBase(d.id)) map[d.id] = id;
		await AppSettings.set('sync.devices', map, 'sync');
		await AppSettings.remove('sync.config');
	}

	let busy = false;
	async function render(el, api) {
		await migrate();
		const list = await targets(), map = await mapping(), autoMap = await AppSettings.get('sync.auto', {}), log = await newStore().getLog();
		const run = fn => async () => {
			if (busy) return;
			busy = true; api.refresh();
			try { await fn(); }
			catch (e) { if (e && e.code !== 'cancelled') SUI.toast(e.message || String(e), 'err'); }
			busy = false; api.refresh();
			window.dispatchEvent(new Event('pcb-sync-config'));
		};
		const btn = (label, fn, cls = '') => h('button', { class: 'sui-btn ' + cls, disabled: busy ? true : null, onclick: run(fn) }, label);

		el.append(h('h4', {}, 'Servers'));
		for (const t of list) {
			const s = await V.getSecretFor(TYPE, t.id, ROLE);
			el.append(h('div', { class: 'sui-card' },
				h('div', { class: 'sui-card-title' }, t.name),
				h('div', { class: 'sui-muted', style: 'word-break:break-all' }, `${t.type === 's3' ? 'S3 · ' : ''}${t.url}${t.bucket ? '/' + t.bucket : ''} → ${t.folder}`),
				t.noEtag ? h('div', { class: 'sui-muted' }, '⚠ ETag hidden by the server’s CORS rules: slower compatibility mode, fewer background checks.') : null,
				h('div', { class: 'sui-muted' }, s ? `Credential: ${s.label} (vault: ${s.vaultId})` : 'No credential'),
				h('div', { class: 'sui-actions' }, btn('Edit', () => editTarget(t)), btn('Import device…', () => importDevice(t.id)), btn('Remove', () => deleteTarget(t), 'danger'))));
		}
		el.append(btn('+ Add server', () => editTarget(null), 'primary'));

		el.append(h('h4', {}, 'Devices'));
		for (const d of deviceList) {
			const sel = h('select', { disabled: busy ? true : null }, h('option', { value: '' }, 'Not synchronized'),
				list.map(t => h('option', { value: t.id }, t.name)));
			sel.value = map[d.id] || '';
			sel.addEventListener('change', () => run(() => assign(d.id, sel.value))());
			const chk = h('input', { type: 'checkbox', style: 'width:auto;height:auto' });
			chk.checked = autoMap[d.id] !== false;
			chk.addEventListener('change', () => run(async () => { const m = await AppSettings.get('sync.auto', {}); m[d.id] = chk.checked; await AppSettings.set('sync.auto', m, 'sync'); })());
			el.append(h('div', { class: 'sui-card sui-card-top' }, h('strong', {}, d.name), h('span', { class: 'sui-grow' }), sel,
				map[d.id] ? h('label', { class: 'sui-muted', style: 'display:flex;gap:.3rem;align-items:center', title: 'Sync automatically in the background' }, chk, 'Auto') : null,
				map[d.id] ? btn('Sync now', () => syncDevice(d.id, map[d.id])) : null,
				map[d.id] ? btn('Clean up server', () => cleanup(d.id, map[d.id])) : null));
		}
		if (log.length) el.append(h('details', {}, h('summary', {}, `Conflicts (${log.length})`),
			log.map(l => h('div', { class: 'sui-card sui-muted', style: 'word-break:break-word' },
				`${new Date(l.time).toLocaleString()} · ${l.set} ${l.id} · ${l.kind}, ${l.winner} kept` + (l.lost ? ` · lost: ${JSON.stringify(l.lost).slice(0, 200)}` : '')))));
	}

	window.SyncUI = { mapping, targets, syncDevice, autoSync, peek, cleanup };
	VaultUI.registerConsumerResolver(TYPE, async id => { const t = (await targets()).find(x => x.id === id); return t ? 'Sync: ' + t.name : null; });
	SUI.registerCategory({ id: 'sync', title: 'Sync', order: 99, render,
		icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M17.5 19H9a7 7 0 1 1 6.7-9h1.8a4.5 4.5 0 1 1 0 9Z"/></svg>' });
})();
