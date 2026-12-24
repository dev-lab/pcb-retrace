/*
 * Copyright (c) 2025-2026 Taras Greben
 * SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial-pcb-retrace
 * See LICENSE file for details.
 */

/*
 * vault.js - Generic credential vault (no UI, no AI dependency).
 * Requires db-core.js (window.PcbDbCore, window.uuid) and WebCrypto.
 *
 * Modes:
 *	passphrase	- AES-GCM key derived with PBKDF2-SHA256 (600k). Key lives in
 *			  memory only; auto-locks after N idle minutes (null = never).
 *	device		- random NON-EXTRACTABLE AES-GCM CryptoKey stored in IndexedDB.
 *			  No prompt. Protects copied profiles/backups, NOT malicious
 *			  scripts running on this origin (they can use, not copy, the key).
 *
 * Plaintext only ever exists inside withSecret()/withSecretFor() callbacks.
 * AES-GCM AAD = "vaultId:secretId:keyVersion" (ciphertext can't be moved).
 * Each browsing context (e.g. the Schema iframe) has its own unlock state.
 */
(function () {
	'use strict';

	const PBKDF2_ITER = 600000;
	const DEFAULT_AUTOLOCK = 15;
	const KINDS = ['api-key', 'password', 'token', 'zip-passphrase'];
	const VERIFIER_TEXT = 'pcb-retrace-vault-v1';
	const enc = new TextEncoder(), dec = new TextDecoder();

	class VaultError extends Error {
		// codes: locked, cancelled, bad_passphrase, not_found, invalid,
		//	  decrypt_failed, stale_key_version, not_empty, exists
		constructor(code, msg) { super(msg || code); this.name = 'VaultError'; this.code = code; }
	}

	// What a credential is for, and (optionally) the only server it may be sent to.
	const USAGES = { ai: 'AI service', webdav: 'WebDAV / Nextcloud', s3: 'S3 / MinIO', zip: 'ZIP passphrase', other: 'Other' };
	const usageOf = s => s.usage || (s.kind === 'api-key' || s.kind === 'token' ? 'ai' : s.kind === 'zip-passphrase' ? 'zip' : 'other');
	const hostOf = u => { try { return u ? new URL(/:\/\//.test(u) ? u : 'https://' + u).host : null; } catch (_) { return null; } };
	const fits = (s, usage, url) => !!s && usageOf(s) === usage && (!s.host || s.host === hostOf(url));

	const now = () => Date.now();
	const newId = () => (window.uuid ? window.uuid() : crypto.randomUUID());

	// ── DB (own connection; independent of Studio/Schema) ───────────────
	let _dbp = null;
	function db() {
		if (_dbp) return _dbp;
		_dbp = new Promise((resolve, reject) => {
			const req = indexedDB.open(PcbDbCore.DB_NAME, PcbDbCore.DB_VER);
			req.onupgradeneeded = e => PcbDbCore.setupDatabase(e.target.result, e.target.transaction);
			req.onsuccess = e => {
				const d = e.target.result;
				// Close on upgrade elsewhere; reopen lazily on next call.
				PcbDbCore.attachVersionHandler(d, () => { _dbp = null; });
				resolve(d);
			};
			req.onerror = () => { _dbp = null; reject(req.error); };
		});
		return _dbp;
	}

	// Run fn(tx) in one transaction. If fn returns an IDBRequest its result is returned.
	async function run(stores, mode, fn) {
		const d = await db();
		return new Promise((resolve, reject) => {
			const tx = d.transaction(stores, mode);
			let out;
			try { out = fn(tx); } catch (e) { try { tx.abort(); } catch (_) {} return reject(e); }
			tx.oncomplete = () => resolve(out instanceof IDBRequest ? out.result : out);
			tx.onerror = () => reject(tx.error);
			tx.onabort = () => reject(tx.error || new Error('transaction aborted'));
		});
	}
	const getRec = (store, key) => run(store, 'readonly', tx => tx.objectStore(store).get(key));
	const putRec = (store, rec) => run(store, 'readwrite', tx => tx.objectStore(store).put(rec));
	const getVaultRec = id => getRec('vaults', id);
	const getSecretRec = id => getRec('secrets', id);

	// ── Crypto ─────────────────────────────────────────────────────────
	async function deriveKey(pass, salt, iterations) {
		const base = await crypto.subtle.importKey('raw', enc.encode(pass), 'PBKDF2', false, ['deriveKey']);
		return crypto.subtle.deriveKey(
			{ name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
			base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
	}
	const aadSecret = (vaultId, secretId, ver) => `${vaultId}:${secretId}:${ver}`;
	const aadVerifier = (vaultId, ver) => `${vaultId}:verifier:${ver}`;

	async function seal(key, text, aad) {
		const iv = crypto.getRandomValues(new Uint8Array(12));
		const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(aad) }, key, enc.encode(text));
		return { ciphertext: new Uint8Array(ct), iv };
	}
	async function unseal(key, ciphertext, iv, aad) {
		try {
			return dec.decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(aad) }, key, ciphertext));
		} catch (_) { throw new VaultError('decrypt_failed', 'Could not decrypt (wrong key or corrupted data)'); }
	}
	async function makeVerifier(vaultId, key, ver) {
		const s = await seal(key, VERIFIER_TEXT, aadVerifier(vaultId, ver));
		return { verifier: s.ciphertext, verifierIv: s.iv };
	}
	async function checkVerifier(v, key) {
		try { return (await unseal(key, v.verifier, v.verifierIv, aadVerifier(v.id, v.keyVersion))) === VERIFIER_TEXT; }
		catch (_) { return false; }
	}
	async function keyFromPassphrase(v, pass) {
		if (v.mode !== 'passphrase') throw new VaultError('invalid', 'Vault is not in passphrase mode');
		const key = await deriveKey(pass, v.salt, v.kdfIterations);
		if (!(await checkVerifier(v, key))) throw new VaultError('bad_passphrase', 'Incorrect passphrase');
		return key;
	}

	// ── Unlock state, auto-lock, events ────────────────────────────────
	const keys = new Map();		// vaultId -> { key, timer }
	const pending = new Map();	// vaultId -> in-flight unlock promise
	const listeners = new Set();
	let prompter = null;

	const emit = (id, unlocked) => listeners.forEach(cb => { try { cb(id, unlocked); } catch (e) { console.error(e); } });

	function armTimer(v, entry) {
		clearTimeout(entry.timer);
		entry.timer = null;
		if (v.mode === 'passphrase' && v.autoLockMinutes) {
			entry.timer = setTimeout(() => lock(v.id), v.autoLockMinutes * 60000);
		}
	}
	function setKey(v, key) {
		const old = keys.get(v.id);
		if (old) clearTimeout(old.timer);
		const entry = { key, timer: null };
		keys.set(v.id, entry);
		armTimer(v, entry);
		if (!old) emit(v.id, true);
	}
	function touch(v) { const e = keys.get(v.id); if (e) armTimer(v, e); }

	function lock(vaultId) {
		const e = keys.get(vaultId);
		if (!e) return;
		clearTimeout(e.timer);
		keys.delete(vaultId);
		emit(vaultId, false);
	}

	async function unlock(vaultId, passphrase) {
		const v = await getVaultRec(vaultId);
		if (!v) throw new VaultError('not_found', 'Vault not found');
		if (v.mode === 'device') { setKey(v, v.deviceKey); return true; }
		setKey(v, await keyFromPassphrase(v, passphrase));
		return true;
	}

	async function ensureUnlocked(vaultId) {
		let v = await getVaultRec(vaultId);
		if (!v) throw new VaultError('not_found', 'Vault not found');
		const cached = keys.get(vaultId);
		if (cached) { touch(v); return { vault: v, key: cached.key }; }
		if (v.mode === 'device') { setKey(v, v.deviceKey); return { vault: v, key: v.deviceKey }; }
		if (!prompter) throw new VaultError('locked', 'Vault is locked');

		let p = pending.get(vaultId);
		if (!p) {
			p = (async () => {
				let retry = false;
				for (;;) {
					const pass = await prompter(vaultId, { retry });
					if (pass === null || pass === undefined) throw new VaultError('cancelled', 'Unlock cancelled');
					try { await unlock(vaultId, pass); return; }
					catch (e) { if (e.code !== 'bad_passphrase') throw e; retry = true; }
				}
			})().finally(() => pending.delete(vaultId));
			pending.set(vaultId, p);
		}
		await p;
		v = await getVaultRec(vaultId);
		const e = keys.get(vaultId);
		if (!e) throw new VaultError('locked', 'Vault locked again');
		return { vault: v, key: e.key };
	}

	// ── Vault management ───────────────────────────────────────────────
	const publicVault = v => v && ({
		id: v.id, mode: v.mode, autoLockMinutes: v.autoLockMinutes, keyVersion: v.keyVersion,
		created: v.created, lastModified: v.lastModified, unlocked: keys.has(v.id) || v.mode === 'device',
	});
	const meta = s => s && ({
		id: s.id, vaultId: s.vaultId, label: s.label, kind: s.kind, username: s.username, usage: usageOf(s), host: s.host || null,
		keyVersion: s.keyVersion, created: s.created, lastModified: s.lastModified, lastUsed: s.lastUsed,
	});

	async function createVault({ id = 'default', mode, passphrase, autoLockMinutes } = {}) {
		if (mode !== 'passphrase' && mode !== 'device') throw new VaultError('invalid', 'mode must be passphrase or device');
		if (await getVaultRec(id)) throw new VaultError('exists', `Vault "${id}" already exists`);
		const t = now();
		const rec = { id, mode, kdf: null, kdfIterations: null, salt: null, deviceKey: null,
			autoLockMinutes: null, keyVersion: 1, created: t, lastModified: t };
		let key;
		if (mode === 'passphrase') {
			if (!passphrase) throw new VaultError('invalid', 'Passphrase required');
			rec.kdf = 'PBKDF2-SHA256';
			rec.kdfIterations = PBKDF2_ITER;
			rec.salt = crypto.getRandomValues(new Uint8Array(16));
			rec.autoLockMinutes = autoLockMinutes === undefined ? DEFAULT_AUTOLOCK : autoLockMinutes;
			key = await deriveKey(passphrase, rec.salt, rec.kdfIterations);
		} else {
			key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
			rec.deviceKey = key;
		}
		Object.assign(rec, await makeVerifier(id, key, 1));
		await putRec('vaults', rec);
		setKey(rec, key);
		return publicVault(rec);
	}

	async function listVaults() {
		return (await run('vaults', 'readonly', tx => tx.objectStore('vaults').getAll())).map(publicVault);
	}
	async function getVault(id) { return publicVault(await getVaultRec(id)); }

	async function setAutoLock(vaultId, minutes) {
		const v = await getVaultRec(vaultId);
		if (!v) throw new VaultError('not_found');
		if (v.mode !== 'passphrase') throw new VaultError('invalid', 'Auto-lock applies to passphrase vaults only');
		v.autoLockMinutes = minutes || null;
		v.lastModified = now();
		await putRec('vaults', v);
		const e = keys.get(vaultId);
		if (e) armTimer(v, e);
	}

	// Decrypt everything with oldKey, re-encrypt with newKey at keyVersion+1,
	// write secrets + vault in ONE transaction (all-or-nothing).
	async function reencrypt(v, oldKey, newKey, patch) {
		const secrets = await run('secrets', 'readonly', tx => tx.objectStore('secrets').index('vaultId').getAll(v.id));
		const ver = v.keyVersion + 1;
		const plain = [];
		for (const s of secrets) {
			if (s.keyVersion !== v.keyVersion) throw new VaultError('stale_key_version', `Secret ${s.id} has unexpected keyVersion`);
			plain.push([s, await unseal(oldKey, s.ciphertext, s.iv, aadSecret(v.id, s.id, s.keyVersion))]);
		}
		const t = now();
		const nv = Object.assign({}, v, patch, { keyVersion: ver, lastModified: t });
		Object.assign(nv, await makeVerifier(v.id, newKey, ver));
		const rows = [];
		for (const [s, text] of plain) {
			const sealed = await seal(newKey, text, aadSecret(v.id, s.id, ver));
			rows.push(Object.assign({}, s, sealed, { keyVersion: ver, lastModified: t }));
		}
		await run(['vaults', 'secrets'], 'readwrite', tx => {
			rows.forEach(r => tx.objectStore('secrets').put(r));
			tx.objectStore('vaults').put(nv);
		});
		setKey(nv, newKey);
		return publicVault(nv);
	}

	async function changePassphrase(vaultId, oldPass, newPass) {
		const v = await getVaultRec(vaultId);
		if (!v) throw new VaultError('not_found');
		if (!newPass) throw new VaultError('invalid', 'New passphrase required');
		const oldKey = await keyFromPassphrase(v, oldPass);
		const salt = crypto.getRandomValues(new Uint8Array(16));
		const newKey = await deriveKey(newPass, salt, PBKDF2_ITER);
		return reencrypt(v, oldKey, newKey, { salt, kdf: 'PBKDF2-SHA256', kdfIterations: PBKDF2_ITER });
	}

	// opts: { toMode, passphrase (current, if leaving passphrase mode),
	//	   newPassphrase (if entering passphrase mode), autoLockMinutes }
	async function changeMode(vaultId, opts = {}) {
		const v = await getVaultRec(vaultId);
		if (!v) throw new VaultError('not_found');
		if (opts.toMode === v.mode || (opts.toMode !== 'passphrase' && opts.toMode !== 'device'))
			throw new VaultError('invalid', 'Invalid target mode');
		const oldKey = v.mode === 'device' ? v.deviceKey : await keyFromPassphrase(v, opts.passphrase);
		if (opts.toMode === 'device') {
			const newKey = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
			return reencrypt(v, oldKey, newKey, { mode: 'device', deviceKey: newKey,
				kdf: null, kdfIterations: null, salt: null, autoLockMinutes: null });
		}
		if (!opts.newPassphrase) throw new VaultError('invalid', 'New passphrase required');
		const salt = crypto.getRandomValues(new Uint8Array(16));
		const newKey = await deriveKey(opts.newPassphrase, salt, PBKDF2_ITER);
		return reencrypt(v, oldKey, newKey, { mode: 'passphrase', deviceKey: null, salt,
			kdf: 'PBKDF2-SHA256', kdfIterations: PBKDF2_ITER,
			autoLockMinutes: opts.autoLockMinutes === undefined ? DEFAULT_AUTOLOCK : opts.autoLockMinutes });
	}

	// ── Secrets ────────────────────────────────────────────────────────
	// ref (optional): { consumerType, consumerId, role } - replaces any existing ref for that slot.
	async function putSecret({ id, vaultId, label, kind = 'api-key', username = null, value, ref = null, usage, host } = {}) {
		if (!value) throw new VaultError('invalid', 'Secret value required');
		if (!KINDS.includes(kind)) throw new VaultError('invalid', `kind must be one of ${KINDS.join(', ')}`);
		if (!label) throw new VaultError('invalid', 'Label required');
		const { vault, key } = await ensureUnlocked(vaultId);
		let existing = null;
		if (id) {
			existing = await getSecretRec(id);
			if (existing && existing.vaultId !== vaultId) throw new VaultError('invalid', 'Secret belongs to another vault');
		}
		const sid = id || newId();
		const sealed = await seal(key, value, aadSecret(vaultId, sid, vault.keyVersion));
		const t = now();
		const rec = Object.assign({
			id: sid, vaultId, label, kind, username, usage: usage || (existing && existing.usage) || null,
			host: host !== undefined ? hostOf(host) : (existing && existing.host) || null, keyVersion: vault.keyVersion,
			created: existing ? existing.created : t, lastModified: t, lastUsed: existing ? existing.lastUsed : null,
		}, sealed);
		await putRec('secrets', rec);
		if (ref) await setRef(sid, ref);
		return meta(rec);
	}

	// Preferred accessor: plaintext exists only inside fn. Prompts via the
	// registered prompter if the vault is locked.
	async function withSecret(secretId, fn) {
		const rec = await getSecretRec(secretId);
		if (!rec) throw new VaultError('not_found', 'Secret not found');
		const { vault, key } = await ensureUnlocked(rec.vaultId);
		if (rec.keyVersion !== vault.keyVersion) throw new VaultError('stale_key_version');
		const value = await unseal(key, rec.ciphertext, rec.iv, aadSecret(rec.vaultId, rec.id, rec.keyVersion));
		try { return await fn(value, meta(rec)); }
		finally {
			run('secrets', 'readwrite', tx => {
				const st = tx.objectStore('secrets'), r = st.get(secretId);
				r.onsuccess = () => { if (r.result) { r.result.lastUsed = now(); st.put(r.result); } };
			}).catch(() => {});
		}
	}

	// Rename / change username without touching the encrypted value (no unlock needed).
	async function updateSecretMeta(id, { label, username, usage, host } = {}) {
		
		const rec = await getSecretRec(id);
		if (!rec) throw new VaultError('not_found', 'Secret not found');
		if (label !== undefined) { if (!label) throw new VaultError('invalid', 'Label required'); rec.label = label; }
		if (username !== undefined) rec.username = username || null;
		if (usage !== undefined) rec.usage = usage;
		if (host !== undefined) rec.host = hostOf(host);
		rec.lastModified = now();
		await putRec('secrets', rec);
		return meta(rec);
	}

	async function listSecrets({ vaultId } = {}) {
		const all = await run('secrets', 'readonly', tx => vaultId
			? tx.objectStore('secrets').index('vaultId').getAll(vaultId)
			: tx.objectStore('secrets').getAll());
		return all.map(meta);
	}
	async function getSecretMeta(id) { return meta(await getSecretRec(id)); }

	// ── References (who uses which secret) ─────────────────────────────
	async function setRef(secretId, { consumerType, consumerId, role }) {
		if (!consumerType || !consumerId || !role) throw new VaultError('invalid', 'consumerType, consumerId, role required');
		if (!(await getSecretRec(secretId))) throw new VaultError('not_found', 'Secret not found');
		await run('secretRefs', 'readwrite', tx => {
			const st = tx.objectStore('secretRefs');
			const r = st.index('consumer').get([consumerType, consumerId, role]);
			r.onsuccess = () => {
				if (r.result) { r.result.secretId = secretId; st.put(r.result); }
				else st.add({ id: newId(), secretId, consumerType, consumerId, role, created: now() });
			};
		});
	}
	// Removes the link only; the secret becomes an orphan (see listOrphans).
	async function removeRef(consumerType, consumerId, role) {
		await run('secretRefs', 'readwrite', tx => {
			const st = tx.objectStore('secretRefs');
			const r = st.index('consumer').getKey([consumerType, consumerId, role]);
			r.onsuccess = () => { if (r.result !== undefined) st.delete(r.result); };
		});
	}
	// Call when a consumer (e.g. an AI profile) is deleted.
	async function removeRefsFor(consumerType, consumerId) {
		await run('secretRefs', 'readwrite', tx => {
			const range = IDBKeyRange.bound([consumerType, consumerId, ''], [consumerType, consumerId, '\uffff']);
			tx.objectStore('secretRefs').index('consumer').openKeyCursor(range).onsuccess = e => {
				const c = e.target.result;
				if (c) { tx.objectStore('secretRefs').delete(c.primaryKey); c.continue(); }
			};
		});
	}
	async function getRefsFor(secretId) {
		return run('secretRefs', 'readonly', tx => tx.objectStore('secretRefs').index('secretId').getAll(secretId));
	}
	async function getSecretFor(consumerType, consumerId, role) {
		const ref = await run('secretRefs', 'readonly', tx => tx.objectStore('secretRefs').index('consumer').get([consumerType, consumerId, role]));
		return ref ? getSecretMeta(ref.secretId) : null;
	}
	async function withSecretFor(consumerType, consumerId, role, fn) {
		const m = await getSecretFor(consumerType, consumerId, role);
		if (!m) throw new VaultError('not_found', `No secret for ${consumerType}/${consumerId}/${role}`);
		return withSecret(m.id, fn);
	}
	async function listOrphans() {
		const [secrets, refs] = await Promise.all([listSecrets(), run('secretRefs', 'readonly', tx => tx.objectStore('secretRefs').getAll())]);
		const used = new Set(refs.map(r => r.secretId));
		return secrets.filter(s => !used.has(s.id));
	}

	// ── Deletion ───────────────────────────────────────────────────────
	function deleteSecretIn(tx, secretId) {
		tx.objectStore('secrets').delete(secretId);
		tx.objectStore('secretRefs').index('secretId').openKeyCursor(IDBKeyRange.only(secretId)).onsuccess = e => {
			const c = e.target.result;
			if (c) { tx.objectStore('secretRefs').delete(c.primaryKey); c.continue(); }
		};
	}
	async function deleteSecret(id) {
		await run(['secrets', 'secretRefs'], 'readwrite', tx => deleteSecretIn(tx, id));
	}
	async function deleteVault(id, { force = false } = {}) {
		const secs = await listSecrets({ vaultId: id });
		if (secs.length && !force) throw new VaultError('not_empty', `Vault contains ${secs.length} secret(s)`);
		await run(['vaults', 'secrets', 'secretRefs'], 'readwrite', tx => {
			secs.forEach(s => deleteSecretIn(tx, s.id));
			tx.objectStore('vaults').delete(id);
		});
		lock(id);
	}

	// ── Public API ─────────────────────────────────────────────────────
	let prompterSet = false;
	const api = {
		USAGES: Object.freeze(USAGES), usageOf, hostOf, fits,
		VaultError, KINDS: Object.freeze(KINDS.slice()),
		createVault, listVaults, getVault, deleteVault, setAutoLock, changePassphrase, changeMode,
		unlock, lock, lockAll: () => [...keys.keys()].forEach(lock),
		isUnlocked: id => keys.has(id),
		putSecret, updateSecretMeta, withSecret, withSecretFor, listSecrets, getSecretMeta, deleteSecret,
		setRef, removeRef, removeRefsFor, getRefsFor, getSecretFor, listOrphans,
		onLockChange: cb => { listeners.add(cb); return () => listeners.delete(cb); },
		setUnlockPrompter: fn => {
			if (prompterSet) throw new VaultError('invalid', 'The unlock prompt is already set');
			prompterSet = true; prompter = fn;
		},
	};
	Object.defineProperty(window, 'Vault', { value: Object.freeze(api), writable: false, configurable: false });
})();
