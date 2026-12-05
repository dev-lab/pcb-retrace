/*
 * Copyright (c) 2025-2026 Taras Greben
 * SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial-pcb-retrace
 * See LICENSE file for details.
 */

/*
 * ai-db.js - Data-access layer for the AI subsystem (no network, no UI).
 * Requires db-core.js (v4 stores) and, for key handling, vault.js.
 *
 * IndexedDB has no foreign keys, so this module is the ONLY place that writes the
 * ai* stores: it enforces references and handles cascades.
 *   aiProfiles.providerId   -> aiProviders.id   (must exist)
 *   aiTaskRouting.taskId    -> aiTasks.id        (must exist)
 *   aiTaskRouting.profileId -> aiProfiles.id     (must exist; deleted with the profile)
 *   profile API key / proxy auth -> Vault secrets via secretRefs
 *        (consumerType 'aiProfile', roles 'api-key' and 'proxy-auth')
 *   aiUsageLog.*            -> soft links (rows survive deletion of what they describe)
 *
 * aiUsageLog is metadata only: it never stores prompts, images or keys.
 */
(function () {
	'use strict';

	const SEED_VERSION = 5;
	const CONSUMER = 'aiProfile';
	const FORBIDDEN_HEADERS = ['authorization', 'x-api-key', 'x-goog-api-key', 'cookie', 'proxy-authorization'];

	class AIDBError extends Error {
		// codes: invalid, not_found, exists
		constructor(code, msg) { super(msg || code); this.name = 'AIDBError'; this.code = code; }
	}
	const bad = m => new AIDBError('invalid', m);

	// authScheme: x-api-key | x-goog-api-key | bearer | none
	const PROVIDERS = [
		{ id: 'anthropic', name: 'Anthropic (Claude)', adapter: 'anthropic', defaultBaseUrl: 'https://api.anthropic.com',
			baseUrlEditable: false, authScheme: 'x-api-key', keyRequired: true, supportsVision: true, supportsJsonSchema: true,
			defaultTimeoutMs: 60000, modelHints: ['claude-haiku-4-5', 'claude-sonnet-4-5'] },
		{ id: 'gemini', name: 'Google Gemini', adapter: 'gemini', defaultBaseUrl: 'https://generativelanguage.googleapis.com',
			baseUrlEditable: false, authScheme: 'x-goog-api-key', keyRequired: true, supportsVision: true, supportsJsonSchema: true,
			defaultTimeoutMs: 60000, modelHints: ['gemini-flash-latest', 'gemini-flash-lite-latest', 'gemini-pro-latest'] },
		{ id: 'openai', name: 'OpenAI', adapter: 'openai-compat', defaultBaseUrl: 'https://api.openai.com/v1',
			baseUrlEditable: false, authScheme: 'bearer', keyRequired: true, supportsVision: true, supportsJsonSchema: true,
			defaultTimeoutMs: 60000, modelHints: ['gpt-4o-mini', 'gpt-4o'] },
		{ id: 'openrouter', name: 'OpenRouter', adapter: 'openai-compat', defaultBaseUrl: 'https://openrouter.ai/api/v1',
			baseUrlEditable: false, authScheme: 'bearer', keyRequired: true, supportsVision: true, supportsJsonSchema: false,
			defaultTimeoutMs: 90000, modelHints: [] },
		// Ollama, LM Studio, vLLM, LiteLLM, ... (key optional, sent only if one is attached, e.g. behind an auth proxy).
		{ id: 'custom', name: 'Custom / Ollama (OpenAI-compatible)', adapter: 'openai-compat', defaultBaseUrl: '',
			baseUrlEditable: true, authScheme: 'bearer', keyRequired: false, supportsVision: true, supportsJsonSchema: false,
			defaultTimeoutMs: 300000, modelHints: ['qwen2.5vl', 'llama3.2-vision', 'gemma3', 'llava'] },
		// Open WebUI "asynchronous chat processing": submit as a background job, poll, cancellable. Base URL ends with /api.
		{ id: 'openwebui', name: 'Open WebUI (background job)', adapter: 'openwebui-async', defaultBaseUrl: '',
			baseUrlEditable: true, authScheme: 'bearer', keyRequired: true, supportsVision: true, supportsJsonSchema: false,
			defaultTimeoutMs: 1800000, modelHints: [] },
	];
	const TASKS = [
		{ id: 'component-id', name: 'Identify component', description: 'Identify a PCB component from cropped photos (value, package, KiCad filter).',
			requiresVision: true, requiresJson: true },
	];

	const now = () => Date.now();
	const newId = () => (window.uuid ? window.uuid() : crypto.randomUUID());

	// ── DB (own connection) ────────────────────────────────────────────
	let _dbp = null;
	function db() {
		if (_dbp) return _dbp;
		_dbp = new Promise((resolve, reject) => {
			const req = indexedDB.open(PcbDbCore.DB_NAME, PcbDbCore.DB_VER);
			req.onupgradeneeded = e => PcbDbCore.setupDatabase(e.target.result, e.target.transaction);
			req.onsuccess = e => {
				const d = e.target.result;
				PcbDbCore.attachVersionHandler(d, () => { _dbp = null; });
				resolve(d);
			};
			req.onerror = () => { _dbp = null; reject(req.error); };
		});
		return _dbp;
	}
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
	const getRec = (s, k) => run(s, 'readonly', tx => tx.objectStore(s).get(k));
	const getAll = s => run(s, 'readonly', tx => tx.objectStore(s).getAll());
	const putRec = (s, r) => run(s, 'readwrite', tx => tx.objectStore(s).put(r));

	// ── Init / seeds ───────────────────────────────────────────────────
	// Providers and tasks are lookup tables owned by the app: they are re-seeded
	// (overwritten) whenever SEED_VERSION increases. User data is never touched.
	let _initP = null;
	function init() {
		if (!_initP) _initP = _init().catch(e => { _initP = null; throw e; });
		return _initP;
	}
	async function _init() {
		const v = await getRec('settings', 'ai.seedVersion');
		if (v && v.value >= SEED_VERSION) return;
		// v5: the Ollama provider was merged into Custom (OpenAI-compatible): move its profiles over.
		const ollama = (await getAll('aiProfiles')).filter(p => p.providerId === 'ollama');
		await run(['aiProviders', 'aiTasks', 'aiProfiles', 'settings'], 'readwrite', tx => {
			PROVIDERS.forEach(p => tx.objectStore('aiProviders').put(p));
			TASKS.forEach(t => tx.objectStore('aiTasks').put(t));
			ollama.forEach(p => tx.objectStore('aiProfiles').put(Object.assign({}, p, { providerId: 'custom' })));
			tx.objectStore('aiProviders').delete('ollama');
			tx.objectStore('settings').put({ key: 'ai.seedVersion', category: 'ai', value: SEED_VERSION, lastModified: now() });
		});
		// v3: drop stored provider-specific request parameters (thinking, search grounding ...). Free-tier keys answered
		// "out of quota" as soon as they were sent.
		const profs = (await getAll('aiProfiles')).filter(p => p.extraBody);
		if (profs.length) await run('aiProfiles', 'readwrite', tx => profs.forEach(p => tx.objectStore('aiProfiles').put(Object.assign({}, p, { extraBody: null }))));
	}

	const getProviders = () => getAll('aiProviders');
	const getProvider = id => getRec('aiProviders', id);
	const getTasks = () => getAll('aiTasks');
	const getTask = id => getRec('aiTasks', id);

	// ── Profiles ───────────────────────────────────────────────────────
	async function normalizeProfile(p, provider) {
		const name = String(p.name || '').trim();
		const model = String(p.model || '').trim();
		if (!name) throw bad('Profile name required');
		if (!model) throw bad('Model required');
		let baseUrl = p.baseUrl ? String(p.baseUrl).trim() : null;
		if (baseUrl) {
			let u; try { u = new URL(baseUrl); } catch (_) { throw bad('Base URL is not a valid URL'); }
			if (u.protocol !== 'http:' && u.protocol !== 'https:') throw bad('Base URL must be http(s)');
			baseUrl = baseUrl.replace(/\/+$/, '');
			if (!provider.baseUrlEditable && baseUrl !== provider.defaultBaseUrl)
				throw bad(`${provider.name} does not allow a custom base URL`);
		}
		if (!provider.defaultBaseUrl && !baseUrl) throw bad('Base URL required for this provider');
		const int = (v, label, min) => {
			if (v === null || v === undefined || v === '') return null;
			const n = Number(v); if (!Number.isInteger(n) || n < min) throw bad(`${label} must be an integer ≥ ${min}`);
			return n;
		};
		let temperature = null;
		if (p.temperature !== null && p.temperature !== undefined && p.temperature !== '') {
			temperature = Number(p.temperature);
			if (!isFinite(temperature) || temperature < 0 || temperature > 2) throw bad('Temperature must be between 0 and 2');
		}
		let extraHeaders = null;
		if (p.extraHeaders) {
			if (typeof p.extraHeaders !== 'object' || Array.isArray(p.extraHeaders)) throw bad('extraHeaders must be an object');
			extraHeaders = {};
			for (const [k, v] of Object.entries(p.extraHeaders)) {
				if (FORBIDDEN_HEADERS.includes(k.toLowerCase())) throw bad(`Header "${k}" may carry a secret: store it in the vault instead`);
				extraHeaders[k] = String(v);
			}
		}
		return {
			name, providerId: provider.id, baseUrl, model, extraBody: null,   // provider-specific request parameters are no longer supported
			maxOutputTokens: int(p.maxOutputTokens, 'Max output tokens', 1),
			temperature,
			timeoutMs: int(p.timeoutMs, 'Timeout', 1000) || provider.defaultTimeoutMs || 60000,
			extraHeaders,
			proxyAuthHeader: p.proxyAuthHeader ? String(p.proxyAuthHeader).trim() : null,
			enabled: p.enabled === undefined ? true : !!p.enabled,
		};
	}

	async function requireProvider(id) {
		const prov = await getProvider(id);
		if (!prov) throw new AIDBError('not_found', `Unknown provider "${id}"`);
		return prov;
	}

	// input: profile fields + optional { apiKey, vaultId } (stored in the vault)
	//        or { secretId } (attach an existing secret).
	async function createProfile(input) {
		const provider = await requireProvider(input.providerId);
		const fields = await normalizeProfile(input, provider);
		const t = now();
		const rec = Object.assign({ id: newId(), created: t, lastModified: t }, fields);
		if (input.secretId && !(await window.Vault.getSecretMeta(input.secretId))) throw new AIDBError('not_found', 'Secret not found');
		if (input.apiKey && !input.vaultId) throw bad('vaultId required to store an API key');
		await putRec('aiProfiles', rec);
		try {
			if (input.secretId) await window.Vault.setRef(input.secretId, { consumerType: CONSUMER, consumerId: rec.id, role: 'api-key' });
			else if (input.apiKey) await window.Vault.putSecret({ vaultId: input.vaultId, label: input.secretLabel || `${rec.name} key`,
				kind: 'api-key', value: input.apiKey, ref: { consumerType: CONSUMER, consumerId: rec.id, role: 'api-key' } });
		} catch (e) { // compensate: no half-created profiles (e.g. user cancelled the unlock prompt)
			await run('aiProfiles', 'readwrite', tx => tx.objectStore('aiProfiles').delete(rec.id));
			await window.Vault.removeRefsFor(CONSUMER, rec.id).catch(() => {});
			throw e;
		}
		return rec;
	}

	async function updateProfile(id, patch) {
		const cur = await getRec('aiProfiles', id);
		if (!cur) throw new AIDBError('not_found', 'Profile not found');
		const provider = await requireProvider(patch.providerId || cur.providerId);
		const fields = await normalizeProfile(Object.assign({}, cur, patch), provider);
		const rec = Object.assign({}, cur, fields, { id, created: cur.created, lastModified: now() });
		if (rec.providerId !== cur.providerId) await assertRoutingCompatible(id, provider);
		await putRec('aiProfiles', rec);
		return rec;
	}

	async function assertRoutingCompatible(profileId, provider) {
		const rows = await run('aiTaskRouting', 'readonly', tx => tx.objectStore('aiTaskRouting').index('profileId').getAll(profileId));
		for (const r of rows) {
			const task = await getTask(r.taskId);
			if (task && task.requiresVision && !provider.supportsVision) throw bad(`Profile is routed for "${task.name}", which needs vision`);
		}
	}

	// Removes the profile, its routing rows and its vault references. Secrets that
	// nothing else references are deleted too (unless keepSecrets).
	async function deleteProfile(id, { keepSecrets = false } = {}) {
		const V = window.Vault;
		const secrets = [];
		if (V) for (const role of ['api-key', 'proxy-auth']) {
			const m = await V.getSecretFor(CONSUMER, id, role);
			if (m) secrets.push(m.id);
		}
		await run(['aiProfiles', 'aiTaskRouting'], 'readwrite', tx => {
			tx.objectStore('aiProfiles').delete(id);
			tx.objectStore('aiTaskRouting').index('profileId').openKeyCursor(IDBKeyRange.only(id)).onsuccess = e => {
				const c = e.target.result;
				if (c) { tx.objectStore('aiTaskRouting').delete(c.primaryKey); c.continue(); }
			};
		});
		if (V) {
			await V.removeRefsFor(CONSUMER, id);
			if (!keepSecrets) for (const sid of secrets) if (!(await V.getRefsFor(sid)).length) await V.deleteSecret(sid);
		}
	}

	// Attach (secretId) or detach (null) the secret for a role.
	async function setProfileSecret(profileId, secretId, role = 'api-key') {
		if (!['api-key', 'proxy-auth'].includes(role)) throw bad('Unknown role');
		if (!(await getRec('aiProfiles', profileId))) throw new AIDBError('not_found', 'Profile not found');
		if (secretId === null) return window.Vault.removeRef(CONSUMER, profileId, role);
		if (!(await window.Vault.getSecretMeta(secretId))) throw new AIDBError('not_found', 'Secret not found');
		return window.Vault.setRef(secretId, { consumerType: CONSUMER, consumerId: profileId, role });
	}

	const getProfile = id => getRec('aiProfiles', id);
	async function listProfiles({ enabledOnly = false } = {}) {
		const all = (await getAll('aiProfiles')).sort((a, b) => a.name.localeCompare(b.name));
		return enabledOnly ? all.filter(p => p.enabled) : all;
	}
	// Profile + provider + key status (no plaintext)
	async function describeProfile(id) {
		const p = await getProfile(id);
		if (!p) return null;
		const [provider, key] = await Promise.all([getProvider(p.providerId), window.Vault ? window.Vault.getSecretFor(CONSUMER, id, 'api-key') : null]);
		return Object.assign({}, p, { provider, keyMeta: key || null, hasKey: !!key });
	}

	// ── Routing ────────────────────────────────────────────────────────
	// Replaces the ordered profile list for a task atomically (index 0 = default, rest = fallbacks).
	async function setRouting(taskId, profileIds) {
		const task = await getTask(taskId);
		if (!task) throw new AIDBError('not_found', `Unknown task "${taskId}"`);
		if (new Set(profileIds).size !== profileIds.length) throw bad('A profile can appear only once per task');
		for (const pid of profileIds) {
			const p = await getProfile(pid);
			if (!p) throw new AIDBError('not_found', 'Profile not found: ' + pid);
			const prov = await getProvider(p.providerId);
			if (task.requiresVision && !prov.supportsVision) throw bad(`"${p.name}" cannot be used for "${task.name}" (no vision support)`);
		}
		await run('aiTaskRouting', 'readwrite', tx => {
			const st = tx.objectStore('aiTaskRouting');
			st.index('taskId').openCursor(IDBKeyRange.only(taskId)).onsuccess = e => {
				const c = e.target.result;
				if (c) { c.delete(); c.continue(); return; }
				profileIds.forEach((pid, i) => st.add({ id: newId(), taskId, profileId: pid, priority: i, created: now() }));
			};
		});
	}
	async function getRouting(taskId) {
		const rows = await run('aiTaskRouting', 'readonly', tx => tx.objectStore('aiTaskRouting').index('taskId').getAll(taskId));
		return rows.sort((a, b) => a.priority - b.priority).map(r => r.profileId);
	}
	async function getRoutingProfiles(taskId) {
		const out = [];
		for (const pid of await getRouting(taskId)) { const p = await getProfile(pid); if (p) out.push(p); }
		return out;
	}

	// ── Usage log (metadata only) ──────────────────────────────────────
	// entry: { taskId, profileId, providerId, host, model, imageCount, bytesSent, inputTokens,
	//          outputTokens, status, latencyMs, promptVersion, boardId, componentId }
	async function logUsage(entry) {
		const rec = Object.assign({ imageCount: 0, bytesSent: 0, inputTokens: null, outputTokens: null,
			promptVersion: null, boardId: null, componentId: null }, entry, { id: newId(), timestamp: now() });
		await putRec('aiUsageLog', rec);
		return rec;
	}
	// Newest first.
	async function getUsage({ limit = 100, profileId = null } = {}) {
		return run('aiUsageLog', 'readonly', tx => new Promise(resolve => {
			const out = [];
			tx.objectStore('aiUsageLog').index('timestamp').openCursor(null, 'prev').onsuccess = e => {
				const c = e.target.result;
				if (!c || out.length >= limit) return resolve(out);
				if (!profileId || c.value.profileId === profileId) out.push(c.value);
				c.continue();
			};
		}));
	}
	async function pruneUsage({ olderThanMs = 90 * 86400000, maxRows = 5000 } = {}) {
		const all = await getAll('aiUsageLog');
		all.sort((a, b) => b.timestamp - a.timestamp);
		const cutoff = now() - olderThanMs;
		const doomed = all.filter((r, i) => i >= maxRows || r.timestamp < cutoff);
		if (!doomed.length) return 0;
		await run('aiUsageLog', 'readwrite', tx => doomed.forEach(r => tx.objectStore('aiUsageLog').delete(r.id)));
		return doomed.length;
	}
	async function clearUsage() { await run('aiUsageLog', 'readwrite', tx => tx.objectStore('aiUsageLog').clear()); }

	window.AIDB = {
		AIDBError, CONSUMER, init,
		getProviders, getProvider, getTasks, getTask,
		createProfile, updateProfile, deleteProfile, setProfileSecret, getProfile, listProfiles, describeProfile,
		setRouting, getRouting, getRoutingProfiles,
		logUsage, getUsage, pruneUsage, clearUsage,
	};
})();
