/*
 * Copyright (c) 2025-2026 Taras Greben
 * SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial-pcb-retrace
 * See LICENSE file for details.
 */

/*
 * vault-ui.js - Unlock prompt + "Security & Credentials" settings category.
 * Requires vault.js and settings-ui.js.
 *
 * Reusable from other features (AI profiles, sync targets, ZIP export...):
 *	VaultUI.createVaultDialog() -> vault | null
 *	VaultUI.addCredentialDialog({vaultId?, kind?, label?, ref?}) -> secret meta | null
 *	VaultUI.registerConsumerResolver(type, async id => friendlyName)
 */
(function () {
	'use strict';
	const SUI = window.SettingsUI, V = window.Vault, h = SUI.h;

	const NAME_RE = /^[A-Za-z0-9 _.\-]{1,40}$/;
	const KIND_LABEL = { 'api-key': 'API key', 'password': 'Password', 'token': 'Token', 'zip-passphrase': 'ZIP passphrase' };
	const AUTOLOCK = [
		{ value: '1', label: '1 minute' }, { value: '5', label: '5 minutes' }, { value: '15', label: '15 minutes' },
		{ value: '30', label: '30 minutes' }, { value: '60', label: '1 hour' }, { value: '0', label: 'Never' },
	];
	const DEVICE_WARN = 'Device key: no prompt. A random, non-exportable key is kept in this browser alongside your encrypted credentials. ' +
		'It prevents keys from leaking into exports, logs, or screenshots, but it cannot protect against someone with access to your computer profile, ' +
		'nor in the event of page tampering (such as from a rogue browser extension). For stronger protection, use a passphrase.';
	const PASS_NOTE = 'The passphrase is never stored. If you forget it, saved credentials cannot be recovered.';

	function strength(p) {
		if (!p) return '';
		const score = (p.length >= 20 ? 3 : p.length >= 12 ? 2 : p.length >= 8 ? 1 : 0)
			+ (/[A-Z]/.test(p) ? 1 : 0) + (/[0-9]/.test(p) ? 1 : 0) + (/[^A-Za-z0-9]/.test(p) ? 1 : 0);
		return score >= 5 ? '🟢 Strong' : score >= 3 ? '🟡 Moderate' : '🔴 Weak';
	}
	const fmt = ms => (ms ? new Date(ms).toLocaleString() : 'never');
	const passwordFields = (showMode, label = 'Passphrase') => [
		{ name: 'pass', label, type: 'password', autocomplete: 'new-password', showIf: showMode, hintFn: v => strength(v.pass || '') },
		{ name: 'pass2', label: 'Confirm passphrase', type: 'password', autocomplete: 'new-password', showIf: showMode },
	];
	const checkNewPass = v => {
		if ((v.pass || '').length < 8) return 'Passphrase must be at least 8 characters';
		if (v.pass !== v.pass2) return 'Passphrases do not match';
	};

	// ── Unlock prompt (used by Vault.withSecret when a vault is locked) ──
	V.setUnlockPrompter(async (vaultId, { retry }) => {
		const r = await SUI.ask({
			title: 'Unlock credentials',
			note: retry ? '⚠ Incorrect passphrase. Try again.' : `Enter the passphrase for vault “${vaultId}”.`,
			fields: [{ name: 'pass', label: 'Passphrase', type: 'password', autocomplete: 'current-password', required: true }],
			okText: 'Unlock',
		});
		return r ? r.pass : null;
	});

	// ── Friendly names for "used by" ───────────────────────────────────
	const resolvers = new Map();
	const registerConsumerResolver = (type, fn) => resolvers.set(type, fn);
	async function consumerLabel(ref) {
		let name = null;
		const r = resolvers.get(ref.consumerType);
		if (r) { try { name = await r(ref.consumerId); } catch (_) {} }
		return `${name || ref.consumerType + ' ' + String(ref.consumerId).slice(0, 8)} · ${ref.role}`;
	}

	const usageOptions = () => Object.entries(V.USAGES).map(([value, label]) => ({ value, label }));

	// ── Dialogs ────────────────────────────────────────────────────────
	async function createVaultDialog(o = {}) {
		const pw = { field: 'mode', eq: 'passphrase' };
		return SUI.ask({
			title: 'New vault',
			fields: [
				{ name: 'id', label: 'Name', value: o.id || 'default', required: true },
				{ name: 'mode', label: 'Protection', type: 'select', value: o.mode || 'passphrase', options: [
					{ value: 'device', label: 'Device key (no prompt)' }, { value: 'passphrase', label: 'Passphrase (more secure)' }] },
				{ type: 'note', warn: true, text: DEVICE_WARN, showIf: { field: 'mode', eq: 'device' } },
				...passwordFields(pw),
				{ name: 'autolock', label: 'Auto-lock after idle', type: 'select', value: '15', options: AUTOLOCK, showIf: pw },
				{ type: 'note', text: PASS_NOTE, showIf: pw },
			],
			okText: 'Create',
			validate: v => !NAME_RE.test(v.id) ? 'Name: 1–40 letters, digits, space, . _ -' : (v.mode === 'passphrase' ? checkNewPass(v) : null),
			onSubmit: v => V.createVault({ id: v.id, mode: v.mode, passphrase: v.pass,
				autoLockMinutes: v.mode === 'passphrase' ? (parseInt(v.autolock, 10) || null) : undefined }),
		});
	}

	async function addCredentialDialog(o = {}) {
		const vaults = await V.listVaults();
		if (!vaults.length) {
			const nv = await createVaultDialog();
			if (!nv) return null;
			vaults.push(nv);
		}
		const defVault = o.vaultId || vaults[0].id;
		const fields = [];
		if (!o.vaultId && vaults.length > 1)
			fields.push({ name: 'vault', label: 'Vault', type: 'select', value: defVault,
				options: vaults.map(v => ({ value: v.id, label: `${v.id} (${v.mode})` })) });
		fields.push({ name: 'label', label: 'Label', value: o.label || '', required: true, placeholder: 'e.g. Google AI Studio key' });
		if (!o.usage) fields.push({ name: 'usage', label: 'Used for', type: 'select', value: 'ai', options: usageOptions() });
		fields.push({ name: 'host', label: 'Server (the credential is only sent there)', value: o.host || '', placeholder: 'https://cloud.example.com',
			hint: 'Required for WebDAV and S3. Optional otherwise.' });
		fields.push({ name: 'username', label: 'Username (optional)' });
		fields.push({ name: 'value', label: 'Secret', type: 'password', required: true, autocomplete: 'off' });
		return SUI.ask({
			title: 'Add credential', fields, okText: 'Save',
			validate: v => ['webdav', 's3'].includes(o.usage || v.usage) && !(V.hostOf(v.host) && v.username) ? 'WebDAV and S3 need a server and a user name (for S3: the access key)' : null,
			onSubmit: v => {
				const usage = o.usage || v.usage;
				return V.putSecret({ vaultId: v.vault || defVault, label: v.label, usage, host: v.host,
					kind: o.kind || { ai: 'api-key', zip: 'zip-passphrase' }[usage] || 'password', username: v.username || null, value: v.value, ref: o.ref });
			},
		});
	}

	function editCredentialDialog(s) {
		return SUI.ask({
			title: 'Edit credential',
			fields: [
				{ name: 'label', label: 'Label', value: s.label, required: true },
				{ name: 'usage', label: 'Used for', type: 'select', value: s.usage, options: usageOptions() },
				{ name: 'host', label: 'Server (the credential is only sent there)', value: s.host || '' },
				{ name: 'username', label: 'Username (optional)', value: s.username || '' },
				{ name: 'value', label: 'New secret', type: 'password', hint: 'Leave empty to keep the current secret.' },
			],
			okText: 'Save',
			onSubmit: v => v.value
				? V.putSecret({ id: s.id, vaultId: s.vaultId, label: v.label, kind: s.kind, username: v.username || null, value: v.value, usage: v.usage, host: v.host })
				: V.updateSecretMeta(s.id, { label: v.label, username: v.username || null, usage: v.usage, host: v.host }),
		});
	}

	// ── Settings category ──────────────────────────────────────────────
	const act = (api, fn) => async () => {
		try { await fn(); }
		catch (e) { if (!(e && e.code === 'cancelled')) SUI.toast((e && e.message) || String(e), 'err'); }
		api.refresh();
	};

	function vaultCard(v, count, api) {
		const unlocked = v.mode === 'device' || v.unlocked;
		const btn = (label, fn, cls = '') => h('button', { class: 'sui-btn ' + cls, onclick: act(api, fn) }, label);
		const actions = [];

		if (v.mode === 'passphrase') {
			actions.push(unlocked
				? btn('Lock now', async () => V.lock(v.id))
				: btn('Unlock', () => SUI.ask({ title: 'Unlock vault', note: `Vault “${v.id}”`, okText: 'Unlock',
					fields: [{ name: 'pass', label: 'Passphrase', type: 'password', required: true, autocomplete: 'current-password' }],
					onSubmit: x => V.unlock(v.id, x.pass) })));
			actions.push(btn('Auto-lock', () => SUI.ask({ title: 'Auto-lock', okText: 'Save',
				fields: [{ name: 'm', label: 'Lock after idle', type: 'select', value: String(v.autoLockMinutes || 0), options: AUTOLOCK }],
				onSubmit: x => V.setAutoLock(v.id, parseInt(x.m, 10) || null) })));
			actions.push(btn('Change passphrase', () => SUI.ask({ title: 'Change passphrase', okText: 'Change',
				note: 'All credentials in this vault are re-encrypted.',
				fields: [{ name: 'old', label: 'Current passphrase', type: 'password', required: true, autocomplete: 'current-password' },
					...passwordFields(null, 'New passphrase')],
				validate: checkNewPass,
				onSubmit: x => V.changePassphrase(v.id, x.old, x.pass) })));
			actions.push(btn('Switch to device key', () => SUI.ask({ title: 'Switch to device key', okText: 'Switch', danger: true,
				note: DEVICE_WARN,
				fields: [{ name: 'old', label: 'Current passphrase', type: 'password', required: true, autocomplete: 'current-password' }],
				onSubmit: x => V.changeMode(v.id, { toMode: 'device', passphrase: x.old }) })));
		} else {
			actions.push(btn('Switch to passphrase', () => SUI.ask({ title: 'Switch to passphrase', okText: 'Switch',
				note: 'All credentials in this vault are re-encrypted. ' + PASS_NOTE,
				fields: [...passwordFields(null, 'New passphrase'),
					{ name: 'autolock', label: 'Auto-lock after idle', type: 'select', value: '15', options: AUTOLOCK }],
				validate: checkNewPass,
				onSubmit: x => V.changeMode(v.id, { toMode: 'passphrase', newPassphrase: x.pass, autoLockMinutes: parseInt(x.autolock, 10) || null }) })));
		}
		actions.push(btn('Delete', async () => {
			const ok = await SUI.confirm(count
				? `Delete vault “${v.id}” and its ${count} credential(s)? This cannot be undone.`
				: `Delete empty vault “${v.id}”?`, { title: 'Delete vault', okText: 'Delete', danger: true });
			if (ok) await V.deleteVault(v.id, { force: true });
		}, 'danger'));

		return h('div', { class: 'sui-card' },
			h('div', { class: 'sui-card-top' },
				h('span', { class: 'sui-card-title' }, v.id),
				h('span', { class: 'sui-badge blue' }, v.mode === 'device' ? 'device key' : 'passphrase'),
				h('span', { class: 'sui-badge ' + (unlocked ? 'ok' : 'warn') }, unlocked ? 'unlocked' : 'locked'),
				h('span', { class: 'sui-grow' }),
				h('span', { class: 'sui-muted' }, `${count} credential${count === 1 ? '' : 's'}`)),
			h('div', { class: 'sui-actions' }, actions));
	}

	async function credentialCard(s, refs, api) {
		const labels = await Promise.all(refs.map(consumerLabel));
		const btn = (label, fn, cls = '') => h('button', { class: 'sui-btn ' + cls, onclick: act(api, fn) }, label);
		return h('div', { class: 'sui-card' },
			h('div', { class: 'sui-card-top' },
				h('span', { class: 'sui-card-title' }, s.label),
				h('span', { class: 'sui-badge' }, V.USAGES[s.usage] || s.usage),
				s.host ? h('span', { class: 'sui-badge blue' }, s.host) : null,
				refs.length ? null : h('span', { class: 'sui-badge warn' }, 'unused'),
				h('span', { class: 'sui-grow' }),
				h('span', { class: 'sui-muted' }, 'vault: ' + s.vaultId)),
			s.username ? h('div', { class: 'sui-muted' }, 'User: ' + s.username) : null,
			labels.length ? h('div', { class: 'sui-muted' }, 'Used by: ' + labels.join('; ')) : null,
			h('div', { class: 'sui-muted' }, 'Last used: ' + fmt(s.lastUsed)),
			h('div', { class: 'sui-actions' },
				btn('Edit', () => editCredentialDialog(s)),
				btn('Delete', async () => {
					const ok = await SUI.confirm(refs.length
						? `“${s.label}” is used by: ${labels.join('; ')}.\nThose features will stop working until you assign another credential.`
						: `Delete “${s.label}”?`, { title: 'Delete credential', okText: 'Delete', danger: true });
					if (ok) await V.deleteSecret(s.id);
				}, 'danger')));
	}

	async function renderSecurity(el, api) {
		const [vaults, secrets] = await Promise.all([V.listVaults(), V.listSecrets()]);
		const refs = new Map();
		await Promise.all(secrets.map(async s => refs.set(s.id, await V.getRefsFor(s.id))));
		const btn = (label, fn, cls = '') => h('button', { class: 'sui-btn ' + cls, onclick: act(api, fn) }, label);

		el.append(h('div', { class: 'sui-note' },
			'Credentials are encrypted before they are stored in this browser and are never included in device or board exports.'));

		el.append(h('h4', {}, 'Vaults'));
		if (!vaults.length) el.append(h('div', { class: 'sui-card sui-muted' }, 'No vault yet. Create one to store API keys and passwords.'));
		for (const v of vaults) el.append(vaultCard(v, secrets.filter(s => s.vaultId === v.id).length, api));
		el.append(btn('+ New vault', () => createVaultDialog(), 'primary'));

		el.append(h('h4', {}, 'Credentials'));
		if (!secrets.length) el.append(h('div', { class: 'sui-card sui-muted' }, 'No credentials saved.'));
		for (const s of secrets) el.append(await credentialCard(s, refs.get(s.id) || [], api));
		const bar = h('div', { class: 'sui-actions' }, btn('+ Add credential', () => addCredentialDialog(), 'primary'));
		const orphans = secrets.filter(s => !(refs.get(s.id) || []).length);
		if (orphans.length) bar.append(btn(`Delete ${orphans.length} unused`, async () => {
			if (await SUI.confirm(`Delete ${orphans.length} credential(s) that nothing uses?\n\n` + orphans.map(o => '• ' + o.label).join('\n'),
				{ title: 'Delete unused', okText: 'Delete', danger: true }))
				for (const o of orphans) await V.deleteSecret(o.id);
		}, 'danger'));
		el.append(bar);
	}

	SUI.registerCategory({ id: 'security', title: 'Security & Credentials', icon: '🔐', order: 90, render: renderSecurity });
	V.onLockChange(() => { if (SUI.isOpen() && SUI.currentCategory() === 'security') SUI.refresh(); });

	window.VaultUI = { createVaultDialog, addCredentialDialog, registerConsumerResolver };
})();
