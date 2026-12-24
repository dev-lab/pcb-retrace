/*
 * Copyright (c) 2025-2026 Taras Greben
 * SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial-pcb-retrace
 * See LICENSE file for details.
 */

/*
 * ai-ui.js - "AI" settings category: profiles, per-task routing, usage log.
 * Requires settings-ui.js, vault.js, vault-ui.js, ai-db.js, ai-core.js.
 */
(function () {
	'use strict';
	const SUI = window.SettingsUI, V = window.Vault, h = SUI.h;

	const HOSTED_NOTE = 'Hosted AI service: the provider receives these images and the prompt and handles them under its own terms. ' +
		'Retention, logging and use for model training differ by provider and plan, and free tiers often allow training use. ' +
		'OpenRouter also forwards the request to the model vendor you chose, so both sets of terms apply. ' +
		'Avoid sending boards you consider sensitive unless you have checked the terms.';
	const NONE = '__none__', NEW = '__new__';
	const testResults = new Map();	// profileId -> last test result (session only)
	const testRuns = new Map();	// profileId -> AbortController of a running test
	const OWUI_NOTE = 'Open WebUI: requests run as a background job and are polled, so slow models are not cut off by proxy timeouts, ' +
		'and a request can be cancelled. Base URL is the API root, e.g. https://host/api (no /v1). The key is an Open WebUI API key ' +
		'(Settings → Account). A temporary chat is created for each request and deleted afterwards.';

	// ── helpers ────────────────────────────────────────────────────────
	const act = (api, fn) => async () => {
		try { await fn(); }
		catch (e) { if (!(e && (e.code === 'cancelled' || e.kind === 'cancelled'))) SUI.toast((e && e.message) || String(e), 'err'); }
		api.refresh();
	};
	const hostOf = (p, prov) => { try { return new URL(p.baseUrl || prov.defaultBaseUrl).host; } catch (_) { return p.baseUrl || prov.defaultBaseUrl || '?'; } };

	function parseHeaders(text) {
		const t = (text || '').trim();
		if (!t) return null;
		const out = {};
		for (const line of t.split('\n')) {
			if (!line.trim()) continue;
			const i = line.indexOf(':');
			if (i <= 0) throw new Error(`Header line must look like "Name: value": ${line.trim()}`);
			out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
		}
		return Object.keys(out).length ? out : null;
	}
	const headersToText = o => (o ? Object.entries(o).map(([k, v]) => `${k}: ${v}`).join('\n') : '');
	const num = (s, label) => {
		if (s === '' || s === undefined) return null;
		const n = Number(s);
		if (!isFinite(n)) throw new Error(`${label} must be a number`);
		return n;
	};
	const httpsMixed = url => typeof location !== 'undefined' && location.protocol === 'https:' && /^http:\/\//i.test(url || '')
		&& !/^http:\/\/(localhost|127\.0\.0\.1|\[::1\])([:/]|$)/i.test(url);

	// ── profile dialog (create + edit) ─────────────────────────────────
	async function profileDialog(existing) {
		const [providers, secrets, vaults, tasks] = await Promise.all([
			AIDB.getProviders(), V.listSecrets(), V.listVaults(), AIDB.getTasks()]);
		const provById = Object.fromEntries(providers.map(p => [p.id, p]));
		const cur = existing ? await AIDB.describeProfile(existing.id) : null;
		const fixedProv = cur ? provById[cur.providerId] : null;
		const editableIds = providers.filter(p => p.baseUrlEditable).map(p => p.id);
		const provOf = v => fixedProv || provById[v.provider] || providers[0];
		let fetched = null; // { providerId, count } after a successful model fetch

		// Ask the endpoint for its models (key = unsaved input, or an existing vault credential), then let the user pick.
		const fetchModels = async (v, ctx) => {
			const prov = provOf(v);
			const call = key => AI.listModels({ providerId: prov.id, baseUrl: prov.baseUrlEditable ? (v.baseUrl || null) : null,
				apiKey: key, extraHeaders: parseHeaders(v.headers) });
			let models;
			if (v.secret === NEW) {
				if (!v.newKey) throw new Error('Enter the API key first.');
				models = await call(v.newKey);
			} else if (v.secret !== NONE) models = await V.withSecret(v.secret, call); // may ask to unlock the vault
			else models = await call(null);
			if (!models.length) throw new Error('The server returned no models.');
			fetched = { providerId: prov.id, count: models.length };
			ctx.refresh();
			const pick = await SUI.ask({ title: `Models (${models.length})`, okText: 'Select',
				fields: [{ name: 'm', label: 'Model', type: 'list', value: v.model || '', required: true, submitOnPick: true,
					options: models.map(m => ({ value: m.id, label: m.id,
						sub: [m.name && m.name !== m.id ? m.name : null, m.vision === false ? 'text only' : null].filter(Boolean).join(' · ') })) }] });
			if (pick) ctx.set('model', pick.m);
		};

		const fields = [{ name: 'name', label: 'Profile name', value: cur ? cur.name : '', required: true, placeholder: 'e.g. Gemini Flash (free)' }];
		if (fixedProv) fields.push({ type: 'note', text: `Provider: ${fixedProv.name}` });
		else fields.push({ name: 'provider', label: 'Provider', type: 'select', value: 'gemini',
			options: providers.map(p => ({ value: p.id, label: p.name })) });

		if (!fixedProv) fields.push({ type: 'note', text: OWUI_NOTE, showIf: { field: 'provider', eq: 'openwebui' } });
		else if (fixedProv.id === 'openwebui') fields.push({ type: 'note', text: OWUI_NOTE });

		const HOSTED = ['gemini', 'anthropic', 'openai', 'openrouter'];
		if (!fixedProv) fields.push({ type: 'note', warn: true, text: HOSTED_NOTE, showIf: { field: 'provider', in: HOSTED } });
		else if (HOSTED.includes(fixedProv.id)) fields.push({ type: 'note', warn: true, text: HOSTED_NOTE });

		if (!fixedProv || fixedProv.baseUrlEditable) fields.push({
			name: 'baseUrl', label: 'Base URL', value: cur && cur.baseUrl ? cur.baseUrl : '',
			placeholder: 'e.g. https://ollama.example.com/v1 or https://openwebui.example.com/api',
			showIf: fixedProv ? undefined : { field: 'provider', in: editableIds },
			hintFn: v => {
				const url = v.baseUrl || (provOf(v).defaultBaseUrl);
				if (httpsMixed(url)) return '⚠ Browsers block http:// endpoints from an https:// page. Use HTTPS (e.g. an ingress) or run the app from http://localhost.';
				return provOf(v).defaultBaseUrl ? `Empty = ${provOf(v).defaultBaseUrl}`
					: provOf(v).id === 'openwebui' ? 'Required. The API root, ending in /api.' : 'Required. Include the /v1 path.';
			} });

		fields.push({ name: 'model', label: 'Model', value: cur ? cur.model : 'gemini-flash-latest', required: true,
			button: { label: 'Fetch list', onClick: fetchModels },
			hintFn: v => {
				if (fetched && fetched.providerId === provOf(v).id) return `${fetched.count} models available — press “Fetch list” to pick one.`;
				const hs = provOf(v).modelHints || [];
				return (hs.length ? 'Examples: ' + hs.join(', ') + '. ' : '') + '“Fetch list” shows what your key can actually use.';
			} });

		// API key
		const urlOf = v => (provOf(v).baseUrlEditable && v.baseUrl) || provOf(v).defaultBaseUrl;
		fields.push({ name: 'secret', label: 'API key', type: 'select', value: cur && cur.keyMeta ? cur.keyMeta.id : NONE, options: [],
			optionsFn: v => [{ value: NONE, label: 'None' },
				...secrets.filter(x => V.fits(x, 'ai', urlOf(v))).map(x => ({ value: x.id, label: `${x.label} (vault: ${x.vaultId})` })),
				{ value: NEW, label: 'Add a new key…' }],
			hintFn: v => (v.secret === NONE && provOf(v).keyRequired) ? '⚠ This provider needs a key.' : (provOf(v).keyRequired ? '' : 'Optional for this provider.') });
		fields.push({ name: 'newKey', label: 'New API key', type: 'password', required: true, showIf: { field: 'secret', eq: NEW } });
		if (vaults.length > 1) fields.push({ name: 'keyVault', label: 'Store key in vault', type: 'select', value: vaults[0].id,
			options: vaults.map(v => ({ value: v.id, label: `${v.id} (${v.mode})` })), showIf: { field: 'secret', eq: NEW } });
		if (!vaults.length) fields.push({ type: 'note', text: 'You have no vault yet — you will be asked to create one when you save.', showIf: { field: 'secret', eq: NEW } });

		// Advanced
		fields.push({ type: 'note', text: 'Advanced (all optional)' });
		fields.push({ name: 'maxTokens', label: 'Max output tokens', type: 'number', value: cur && cur.maxOutputTokens ? cur.maxOutputTokens : '' });
		fields.push({ name: 'temperature', label: 'Temperature (0–2)', type: 'number', value: cur && cur.temperature !== null ? cur.temperature : '' });
		fields.push({ name: 'timeoutSec', label: 'Timeout (seconds)', type: 'number', value: cur ? Math.round(cur.timeoutMs / 1000) : '',
			hint: 'Empty = provider default (local models may need more).' });
		fields.push({ name: 'headers', label: 'Extra headers (one "Name: value" per line)', type: 'textarea', value: headersToText(cur && cur.extraHeaders),
			hint: 'Not secret! Keys belong in the API key field.' });
		fields.push({ name: 'enabled', label: 'Enabled', type: 'checkbox', value: cur ? cur.enabled : true });

		return SUI.ask({
			title: cur ? 'Edit AI profile' : 'Add AI profile', fields, okText: 'Save',
			onSubmit: async v => {
				const prov = provOf(v);
				const data = {
					name: v.name, model: v.model, providerId: prov.id,
					baseUrl: prov.baseUrlEditable ? (v.baseUrl || null) : null,
					maxOutputTokens: num(v.maxTokens, 'Max output tokens'), temperature: num(v.temperature, 'Temperature'),
					timeoutMs: v.timeoutSec === '' ? null : Math.round(num(v.timeoutSec, 'Timeout') * 1000),
					extraHeaders: parseHeaders(v.headers), enabled: !!v.enabled,
				};
				let vaultId = null;
				if (v.secret === NEW) {
					vaultId = v.keyVault || (vaults[0] && vaults[0].id);
					if (!vaultId) {
						const nv = await VaultUI.createVaultDialog();
						if (!nv) throw new Error('A vault is needed to store the key.');
						vaultId = nv.id;
					}
				}
				if (!cur) {
					const p = await AIDB.createProfile(Object.assign(data, {
						apiKey: v.secret === NEW ? v.newKey : undefined, vaultId,
						secretId: v.secret !== NONE && v.secret !== NEW ? v.secret : undefined, secretLabel: `${v.name} key` }));
					for (const t of tasks) { // first profile becomes the default for every task it can serve
						if (t.requiresVision && !prov.supportsVision) continue;
						if (!(await AIDB.getRouting(t.id)).length) await AIDB.setRouting(t.id, [p.id]);
					}
					return p;
				}
				if (cur.keyMeta) {
					const hostOf2 = u => { try { return new URL(u || prov.defaultBaseUrl).host; } catch (_) { return ''; } };
					if (hostOf2(data.baseUrl) !== hostOf2(cur.baseUrl) &&
						!(await SUI.confirm(`This profile has an API key. After this change the key will be sent to ${hostOf2(data.baseUrl) || '(empty)'}. Continue?`,
							{ title: 'Send key to a different server?', okText: 'Continue', danger: true })))
						throw new Error('Cancelled');
				}
				await AIDB.updateProfile(cur.id, data);
				const curKey = cur.keyMeta ? cur.keyMeta.id : NONE;
				if (v.secret === NEW) await V.putSecret({ vaultId, label: `${v.name} key`, kind: 'api-key', value: v.newKey, usage: 'ai', host: data.baseUrl || prov.defaultBaseUrl,
					ref: { consumerType: AIDB.CONSUMER, consumerId: cur.id, role: 'api-key' } });
				else if (v.secret !== curKey) await AIDB.setProfileSecret(cur.id, v.secret === NONE ? null : v.secret);
				return cur;
			},
		});
	}

	// ── sections ───────────────────────────────────────────────────────
	async function profileCard(p, prov, api) {
		const d = await AIDB.describeProfile(p.id);
		const tr = testResults.get(p.id);
		const testing = testRuns.get(p.id);
		const btn = (label, fn, cls = '') => h('button', { class: 'sui-btn ' + cls, onclick: act(api, fn) }, label);
		const keyBadge = d.hasKey ? h('span', { class: 'sui-badge ok' }, 'key set')
			: prov.keyRequired ? h('span', { class: 'sui-badge warn' }, 'no key') : h('span', { class: 'sui-badge' }, 'no key needed');
		return h('div', { class: 'sui-card' },
			h('div', { class: 'sui-card-top' },
				h('span', { class: 'sui-card-title' }, p.name),
				h('span', { class: 'sui-badge blue' }, prov.name), keyBadge,
				p.enabled ? null : h('span', { class: 'sui-badge warn' }, 'disabled')),
			h('div', { class: 'sui-muted' }, `${p.model} · ${hostOf(p, prov)}`),
			tr ? h('div', { class: tr.ok ? 'sui-muted' : 'sui-err' },
				tr.ok ? `✔ Works (${tr.latencyMs} ms) — reply: “${tr.text}”` : `✖ ${tr.kind || 'error'}: ${tr.error}`) : null,
			testing ? h('div', { class: 'sui-muted' }, 'Testing… slow models can take minutes. Press “Cancel test” to stop.') : null,
			h('div', { class: 'sui-actions' },
				btn(testing ? 'Cancel test' : 'Test', async () => {
					const running = testRuns.get(p.id);
					if (running) { running.abort(); return; }
					const ctl = new AbortController();
					testRuns.set(p.id, ctl);
					testResults.delete(p.id);
					api.refresh(); // shows the "Cancel test" state
					try {
						const r = await AI.testProfile(p.id, { signal: ctl.signal });
						if (r.kind === 'cancelled') SUI.toast('Test cancelled');
						else testResults.set(p.id, r);
					} finally { testRuns.delete(p.id); }
				}),
				btn('Edit', () => profileDialog(p)),
				btn(p.enabled ? 'Disable' : 'Enable', () => AIDB.updateProfile(p.id, { enabled: !p.enabled })),
				btn('Delete', async () => {
					if (await SUI.confirm(`Delete profile “${p.name}”?` + (d.hasKey ? '\nIts API key is deleted too unless another profile uses it.' : ''),
						{ title: 'Delete profile', okText: 'Delete', danger: true })) { await AIDB.deleteProfile(p.id); testResults.delete(p.id); }
				}, 'danger')));
	}

	async function routingCard(task, profiles, provById, api) {
		const ids = await AIDB.getRouting(task.id);
		const byId = Object.fromEntries(profiles.map(p => [p.id, p]));
		const btn = (label, fn, cls = '', title = '') => h('button', { class: 'sui-btn ' + cls, title, onclick: act(api, fn) }, label);
		const save = list => AIDB.setRouting(task.id, list);
		const card = h('div', { class: 'sui-card' },
			h('div', { class: 'sui-card-title' }, task.name),
			h('div', { class: 'sui-muted' }, task.description));
		if (!ids.length) card.append(h('div', { class: 'sui-note warn', style: 'margin-top:.5rem' },
			'No profile assigned: this feature is unavailable until you add one below.'));
		ids.forEach((pid, i) => {
			const p = byId[pid];
			if (!p) return;
			const swap = j => () => { const l = ids.slice(); [l[j], l[i]] = [l[i], l[j]]; return save(l); };
			const bs = 'min-width:2rem;padding:.35rem .4rem';
			const b = (label, fn, cls, title, disabled) => h('button', { class: 'sui-btn ' + cls, style: bs, title,
				disabled: disabled ? true : null, onclick: act(api, fn) }, label);
			card.append(h('div', { style: 'display:flex;gap:.5rem;align-items:center;margin-top:.5rem;padding-top:.5rem;border-top:1px solid #f1f5f9' },
				h('div', { style: 'flex:1;min-width:0' },
					h('div', { class: 'sui-card-top' },
						h('span', { class: 'sui-badge ' + (i === 0 ? 'ok' : '') }, i === 0 ? 'default' : `fallback ${i}`),
						h('strong', { style: 'word-break:break-word' }, p.name),
						p.enabled ? null : h('span', { class: 'sui-badge warn' }, 'disabled — skipped')),
					h('div', { class: 'sui-muted', style: 'word-break:break-all' }, p.model)),
				h('div', { style: 'display:flex;gap:.3rem;flex:none' },
					b('▲', swap(i - 1), '', 'Move up', i === 0),
					b('▼', swap(i + 1), '', 'Move down', i === ids.length - 1),
					b('✕', () => save(ids.filter(x => x !== pid)), 'danger', 'Remove', false))));
		});
		const candidates = profiles.filter(p => !ids.includes(p.id) && (!task.requiresVision || provById[p.providerId].supportsVision));
		card.append(h('div', { class: 'sui-actions' }, btn('+ Add profile', async () => {
			if (!candidates.length) { SUI.toast('No other profile available — add one above first.'); return; }
			const r = await SUI.ask({ title: `Add to “${task.name}”`, okText: 'Add',
				note: 'Profiles are tried in order. If one fails or runs out of quota, the next one is used.',
				fields: [{ name: 'p', label: 'Profile', type: 'select', options: candidates.map(p => ({ value: p.id, label: `${p.name} — ${p.model}` })) }] });
			if (r) await save(ids.concat(r.p));
		})));
		return card;
	}

	async function usageSection(profiles, api) {
		const names = Object.fromEntries(profiles.map(p => [p.id, p.name]));
		const log = await AIDB.getUsage({ limit: 50 });
		const det = h('details', {}, h('summary', {}, `Recent requests (${log.length})`));
		det.append(h('div', { class: 'sui-muted' }, 'Metadata only — prompts, images and keys are never stored.'));
		if (log.length) {
			const ok = s => s === 'ok';
			det.append(h('div', {}, log.map(l => h('div', { class: 'sui-card', style: 'padding:.5rem .7rem;margin-top:.4rem' },
				h('div', { class: 'sui-card-top' },
					h('span', { class: 'sui-badge ' + (ok(l.status) ? 'ok' : 'warn') }, l.status),
					h('strong', {}, names[l.profileId] || '(deleted)'),
					h('span', { class: 'sui-grow' }),
					h('span', { class: 'sui-muted' }, `${l.latencyMs} ms`)),
				h('div', { class: 'sui-muted' }, new Date(l.timestamp).toLocaleString() + ' · ' + l.taskId),
				h('div', { class: 'sui-muted', style: 'word-break:break-all' },
					[l.model, l.host].filter(Boolean).join(' @ ')),
				h('div', { class: 'sui-muted' },
					`${l.imageCount} image${l.imageCount === 1 ? '' : 's'} · tokens in/out ${l.inputTokens ?? '–'} / ${l.outputTokens ?? '–'}`)))));
			det.append(h('div', { class: 'sui-actions' }, h('button', { class: 'sui-btn danger', onclick: act(api, async () => {
				if (await SUI.confirm('Clear the request log?', { title: 'Clear log', okText: 'Clear', danger: true })) await AIDB.clearUsage();
			}) }, 'Clear log')));
		}
		return det;
	}

	async function renderAI(el, api) {
		await AIDB.init();
		const [profiles, providers, tasks] = await Promise.all([AIDB.listProfiles(), AIDB.getProviders(), AIDB.getTasks()]);
		const provById = Object.fromEntries(providers.map(p => [p.id, p]));

		el.append(h('div', { class: 'sui-note' },
			'Nothing is sent anywhere until you add a profile and use an AI feature. When you do, cropped photos and a fixed prompt go ' +
			'directly from your browser to the provider you choose — never through a PCB ReTrace server. You always see what will be sent first.'));

		el.append(h('h4', {}, 'Profiles'));
		if (!profiles.length) el.append(h('div', { class: 'sui-card sui-muted' },
			'No AI profile yet. Add one (for example Google Gemini Flash with a free AI Studio key, Claude Haiku, or your own Ollama).'));
		for (const p of profiles) el.append(await profileCard(p, provById[p.providerId], api));
		el.append(h('button', { class: 'sui-btn primary', onclick: act(api, () => profileDialog(null)) }, '+ Add profile'));

		el.append(h('h4', {}, 'Which profile handles which task'));
		for (const t of tasks) el.append(await routingCard(t, profiles, provById, api));

		el.append(h('h4', {}, 'Activity'));
		el.append(await usageSection(profiles, api));
	}

	if (window.VaultUI) VaultUI.registerConsumerResolver('aiProfile', async id => { const p = await AIDB.getProfile(id); return p ? p.name : null; });
	SUI.registerCategory({ id: 'ai', title: 'AI', icon: '🤖', order: 10, render: renderAI });
	window.AIUI = { profileDialog };
})();
