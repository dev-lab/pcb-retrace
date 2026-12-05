/*
 * Copyright (c) 2025-2026 Taras Greben
 * SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial-pcb-retrace
 * See LICENSE file for details.
 */

/*
 * ai-core.js - Provider adapters + task client. Requires ai-db.js and vault.js.
 *
 *   await AI.run({ taskId, system, parts, jsonSchema?, profileId?, signal?, onWait?,
 *                  promptVersion?, boardId?, componentId? })
 *     -> { text, json, usage:{inputTokens,outputTokens}, profileId, providerId, model, attempts }
 *   parts: [{type:'text', text}, {type:'image', blob|data(base64), mime}]
 *   await AI.testProfile(profileId) -> { ok, latencyMs, text } | { ok:false, error }
 *
 * Errors are AIError with .kind:
 *   rate_limit      per-minute style limit; .retryAfterMs / .resetAt when known
 *   quota_exhausted daily / credit limit; retrying soon will not help
 *   auth            bad/missing key, vault locked
 *   network         unreachable, CORS, mixed content
 *   timeout, server (5xx / overloaded), bad_request (incl. model not found, blocked content),
 *   parse           model answered, but not with valid JSON
 *   no_profile      nothing configured/usable for the task
 *   cancelled       user cancelled (abort signal or unlock prompt) - never retried / never falls back
 *
 * Flow: profiles for the task are tried in routing order. Per profile, rate_limit and
 * server errors are retried in memory with backoff (short waits only); anything else
 * (and exhausted retries) falls through to the next profile. A persistent queue can be
 * layered on top using err.kind / err.retryAfterMs / err.earliestRetryAt.
 * Keys exist in plaintext only inside Vault.withSecret callbacks, for one request.
 */
(function () {
	'use strict';

	class AIError extends Error {
		constructor(kind, message, extra) { super(message); this.name = 'AIError'; this.kind = kind; Object.assign(this, extra || {}); }
	}

	const config = {
		maxWaitMs: 60000,       // longest in-memory wait before giving up on a profile
		maxRateRetries: 2,
		maxServerRetries: 1,
		openwebui: {
			pollMs: 2000, pollMaxMs: 5000,        // poll interval grows from pollMs to pollMaxMs
			callTimeoutMs: 60000,                  // each individual HTTP call (create, submit, poll)
			stopTimeoutMs: 10000, cleanupMaxMs: 8000,
			maxPollFailures: 5,                    // consecutive failed polls tolerated (the job lives on the server)
			debug: false,
			extra: {
				tools: [],   // without this Open WebUI adds tools, and Ollama rejects models that do not support them
				features: { web_search: false, code_interpreter: false, image_generation: false, memory: false },
				background_tasks: { title_generation: false, tags_generation: false, follow_up_generation: false },
			},
			omit: [],                                                                                                    // keys removed from the submit payload (for experiments)
		},
		sleep: (ms, signal) => new Promise((resolve, reject) => {
			const t = setTimeout(resolve, ms);
			if (signal) signal.addEventListener('abort', () => { clearTimeout(t); reject(new AIError('cancelled', 'Cancelled')); }, { once: true });
		}),
	};

	// ── helpers ────────────────────────────────────────────────────────
	function parseRetryAfter(headers) {
		const v = headers.get('retry-after');
		if (!v) return null;
		if (/^\d+(\.\d+)?$/.test(v)) return Math.round(parseFloat(v) * 1000);
		const d = Date.parse(v);
		return isNaN(d) ? null : Math.max(0, d - Date.now());
	}
	// "1m30s", "34s", "500ms", "1.5s", "6m0s"
	function parseDuration(s) {
		if (typeof s !== 'string') return null;
		let ms = 0, found = false;
		for (const m of s.matchAll(/(\d+(?:\.\d+)?)(ms|s|m|h)/g)) {
			found = true;
			ms += parseFloat(m[1]) * ({ ms: 1, s: 1000, m: 60000, h: 3600000 })[m[2]];
		}
		return found ? Math.round(ms) : null;
	}
	function earliestReset(headers) {
		const times = [];
		for (const [k, v] of headers.entries()) {
			if (!/ratelimit.*reset/i.test(k)) continue;
			const d = Date.parse(v);
			if (!isNaN(d) && d > Date.now()) times.push(d);
			else { const dur = parseDuration(v); if (dur !== null) times.push(Date.now() + dur); }
		}
		return times.length ? Math.min(...times) : null;
	}

	const PROXY_HINT = 'Raise its read timeout (nginx ingress: annotations nginx.ingress.kubernetes.io/proxy-read-timeout and proxy-send-timeout, in seconds) and this profile\'s timeout (Settings → AI → Advanced).';

	// HTTP error -> AIError
	function mapHttpError(status, headers, bodyText) {
		let body = null; try { body = JSON.parse(bodyText); } catch (_) {}
		const e = body && (body.error || body);
		// Proxy error pages (nginx 504 ...) are HTML: show their text, not their markup.
		const plain = String(bodyText || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
		let msg = (e && (e.message || (typeof e.detail === 'string' ? e.detail : '') || (typeof e === 'string' ? e : ''))) || plain || ('HTTP ' + status);
		const code = String((e && (e.code || e.type || e.status)) || '');
		const lower = (msg + ' ' + code).toLowerCase();

		let retryAfterMs = parseRetryAfter(headers);
		const quotaIds = [];
		if (e && Array.isArray(e.details)) for (const d of e.details) {          // Google RPC details
			if (d && typeof d.retryDelay === 'string') { const ms = parseDuration(d.retryDelay); if (ms !== null && retryAfterMs === null) retryAfterMs = ms; }
			if (d && Array.isArray(d.violations)) d.violations.forEach(v => quotaIds.push(String(v.quotaId || v.quotaMetric || '')));
		}
		const resetAt = earliestReset(headers) || (retryAfterMs !== null ? Date.now() + retryAfterMs : null);

		let kind;
		if (status === 401 || status === 403) kind = 'auth';
		else if (status === 402) kind = 'quota_exhausted';
		else if (status === 429) {
			if (quotaIds.some(q => /perday|daily/i.test(q))) kind = 'quota_exhausted';
			else if (quotaIds.some(q => /perminute/i.test(q))) kind = 'rate_limit';
			else if (/insufficient_quota|billing|credit|per day|daily/.test(lower)) kind = 'quota_exhausted';
			else kind = 'rate_limit';
		} else if (status === 400) {
			if (/credit balance|insufficient|billing/.test(lower)) kind = 'quota_exhausted';
			else if (/api key not valid|api_key_invalid|invalid api key|invalid x-api-key/.test(lower)) kind = 'auth';
			else kind = 'bad_request';
		} else if (status === 408 || status === 504) kind = 'timeout';   // a gateway gave up waiting: retrying only repeats the wait
		else if (status >= 500) kind = 'server';
		else kind = 'bad_request';
		if (status === 504) msg += ' — a proxy or ingress in front of the model stopped waiting. ' + PROXY_HINT;
		return new AIError(kind, msg, { status, retryAfterMs, resetAt });
	}

	function extractJson(text) {
		let s = String(text || '').trim();
		const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
		if (fence) s = fence[1].trim();
		try { return JSON.parse(s); } catch (_) {}
		const a = s.indexOf('{'), b = s.lastIndexOf('}');
		if (a >= 0 && b > a) { try { return JSON.parse(s.slice(a, b + 1)); } catch (_) {} }
		throw new AIError('parse', 'The model did not return valid JSON', { text });
	}

	async function toBase64(blob) {
		const buf = new Uint8Array(await blob.arrayBuffer());
		let bin = '';
		for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
		return btoa(bin);
	}
	async function normalizeParts(parts) {
		const out = [];
		for (const p of parts || []) {
			if (p.type === 'text') out.push({ type: 'text', text: String(p.text) });
			else if (p.type === 'image') {
				const data = p.data || (p.blob ? await toBase64(p.blob) : null);
				if (!data) throw new AIError('bad_request', 'Image part has no data');
				out.push({ type: 'image', mime: p.mime || (p.blob && p.blob.type) || 'image/jpeg', data });
			} else throw new AIError('bad_request', 'Unknown part type: ' + p.type);
		}
		return out;
	}

	// Merge user parameters into the request body: objects merge recursively, everything else replaces.
	const isObj = v => v && typeof v === 'object' && !Array.isArray(v);
	function deepMerge(base, extra) {
		for (const [k, v] of Object.entries(extra)) {
			if (isObj(v) && isObj(base[k])) deepMerge(base[k], v);
			else base[k] = JSON.parse(JSON.stringify(v));
		}
		return base;
	}

	// ── adapters: build(ctx) -> {url, headers, body}; parse(json, ctx) -> {text, json?, usage} ──
	const withSchema = (system, schema) => (system ? system + '\n\n' : '') +
		'Respond with ONLY a JSON object that matches this JSON Schema, no prose, no code fences:\n' + JSON.stringify(schema);

	const ADAPTERS = {
		anthropic: {
			build({ baseUrl, model, system, parts, jsonSchema, profile }) {
				const body = {
					model, max_tokens: profile.maxOutputTokens || 2048,
					messages: [{ role: 'user', content: parts.map(p => p.type === 'text'
						? { type: 'text', text: p.text }
						: { type: 'image', source: { type: 'base64', media_type: p.mime, data: p.data } }) }],
				};
				if (system) body.system = system;
				if (profile.temperature !== null && profile.temperature !== undefined) body.temperature = profile.temperature;
				if (jsonSchema) {   // forced tool call = reliable structured output
					body.tools = [{ name: 'respond', description: 'Return the result', input_schema: jsonSchema }];
					body.tool_choice = { type: 'tool', name: 'respond' };
				}
				return { url: baseUrl + '/v1/messages', body, headers: {
					'anthropic-version': '2023-06-01',
					'anthropic-dangerous-direct-browser-access': 'true' } };
			},
			parse(j) {
				const blocks = Array.isArray(j.content) ? j.content : [];
				const tool = blocks.find(b => b.type === 'tool_use');
				const text = blocks.filter(b => b.type === 'text').map(b => b.text).join('');
				if (!tool && !text) throw new AIError('parse', 'Empty response from model');
				return { text: tool ? JSON.stringify(tool.input) : text, json: tool ? tool.input : undefined,
					usage: { inputTokens: j.usage ? j.usage.input_tokens : null, outputTokens: j.usage ? j.usage.output_tokens : null } };
			},
		},

		gemini: {
			build({ baseUrl, model, system, parts, jsonSchema, profile }) {
				const m = model.replace(/^models\//, '');
				const gen = {};
				if (profile.maxOutputTokens) gen.maxOutputTokens = profile.maxOutputTokens;
				if (profile.temperature !== null && profile.temperature !== undefined) gen.temperature = profile.temperature;
				if (jsonSchema) gen.responseMimeType = 'application/json';
				const body = { contents: [{ role: 'user', parts: parts.map(p => p.type === 'text'
					? { text: p.text } : { inlineData: { mimeType: p.mime, data: p.data } }) }] };
				const sys = jsonSchema ? withSchema(system, jsonSchema) : system;
				if (sys) body.systemInstruction = { parts: [{ text: sys }] };
				if (Object.keys(gen).length) body.generationConfig = gen;
				return { url: `${baseUrl}/v1beta/models/${encodeURIComponent(m)}:generateContent`, body, headers: {} };
			},
			parse(j) {
				if (j.promptFeedback && j.promptFeedback.blockReason)
					throw new AIError('bad_request', 'Blocked by provider: ' + j.promptFeedback.blockReason);
				const c = j.candidates && j.candidates[0];
				const text = c && c.content && Array.isArray(c.content.parts) ? c.content.parts.map(p => p.text || '').join('') : '';
				if (!text) {
					if (c && /SAFETY|RECITATION|BLOCK|PROHIBITED/i.test(c.finishReason || ''))
						throw new AIError('bad_request', 'Blocked by provider: ' + c.finishReason);
					throw new AIError('parse', 'Empty response from model');
				}
				const u = j.usageMetadata || {};
				return { text, usage: { inputTokens: u.promptTokenCount ?? null, outputTokens: u.candidatesTokenCount ?? null } };
			},
		},

		'openai-compat': {   // OpenAI, OpenRouter, Ollama (/v1), LM Studio, vLLM...
			build({ baseUrl, model, system, parts, jsonSchema, profile, provider }) {
				const sys = jsonSchema ? withSchema(system, jsonSchema) : system;
				const messages = [];
				if (sys) messages.push({ role: 'system', content: sys });
				messages.push({ role: 'user', content: parts.map(p => p.type === 'text'
					? { type: 'text', text: p.text }
					: { type: 'image_url', image_url: { url: `data:${p.mime};base64,${p.data}` } }) });
				const body = { model, messages };
				if (profile.maxOutputTokens) body.max_tokens = profile.maxOutputTokens;
				if (profile.temperature !== null && profile.temperature !== undefined) body.temperature = profile.temperature;
				if (jsonSchema && provider.supportsJsonSchema) body.response_format = { type: 'json_object' };
				return { url: baseUrl + '/chat/completions', body, headers: {} };
			},
			parse(j) {
				const ch = j.choices && j.choices[0];
				let text = ch && ch.message ? ch.message.content : '';
				if (Array.isArray(text)) text = text.map(p => p.text || '').join('');
				if (!text) {
					if (ch && ch.finish_reason === 'content_filter') throw new AIError('bad_request', 'Blocked by provider content filter');
					throw new AIError('parse', 'Empty response from model');
				}
				const u = j.usage || {};
				return { text, usage: { inputTokens: u.prompt_tokens ?? null, outputTokens: u.completion_tokens ?? null } };
			},
		},
		// Open WebUI asynchronous chat processing. Instead of one long HTTP request, the request is submitted as a
		// background job (chat_id + message id + session_id) and polled. No connection stays open, so reverse-proxy
		// timeouts do not apply, and the job can be stopped. Uses a temporary chat that is deleted afterwards.
		// execute() replaces build()/fetch/parse for this adapter.
		'openwebui-async': {
			async execute({ baseUrl, model, system, parts, jsonSchema, profile, provider, headers, signal, meta }) {
				const T = config.openwebui;
				const newId = () => (window.uuid ? window.uuid() : crypto.randomUUID());
				const deadline = Date.now() + (profile.timeoutMs || provider.defaultTimeoutMs || 1800000);
				const call = (method, path, body, ms = T.callTimeoutMs, sig = signal) =>
					doFetch(baseUrl + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }, ms, sig);
				const ok = r => r.status >= 200 && r.status < 300;
				const json = (r, what) => {
					if (!ok(r)) throw mapHttpError(r.status, r.headers, r.text);
					try { return JSON.parse(r.text); } catch (_) { throw new AIError('server', `Open WebUI returned a non-JSON reply (${what})`); }
				};
				const clean = s => String(s || '').replace(/<details type="reasoning"[\s\S]*?<\/details>/gi, '')
					.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
				const jobError = err => {
					const text = typeof err === 'string' ? err : (err && (err.content || err.message)) || JSON.stringify(err);
					const l = text.toLowerCase();
					// never 'server': that kind is retried, and repeating a 15-minute job is not wanted
					const kind = /quota|credit|billing|insufficient/.test(l) ? 'quota_exhausted'
						: /rate.?limit|too many requests|429/.test(l) ? 'rate_limit'
						: /unauthorized|invalid api key|401|403/.test(l) ? 'auth' : 'bad_request';
					return new AIError(kind, 'Open WebUI job failed: ' + text);
				};

				let chatId = null, taskId = null, finished = false, tasksOk = true;
				const taskIds = new Set();

				// Stop the background job: chat-level endpoint first, then per-task endpoints.
				const stopJob = async () => {
					const post = async path => { try { return ok(await call('POST', path, undefined, T.stopTimeoutMs, null)); } catch (_) { return false; } };
					if (await post(`/tasks/chat/${chatId}/stop`)) return;
					if (taskId) taskIds.add(taskId);
					try {
						const r = await call('GET', `/tasks/chat/${chatId}`, undefined, T.stopTimeoutMs, null);
						if (ok(r)) (JSON.parse(r.text).task_ids || []).forEach(i => taskIds.add(i));
					} catch (_) {}
					for (const id of taskIds) await post(`/tasks/stop/${id}`);
				};
				const cleanup = async () => {
					const work = (async () => {
						if (!finished) await stopJob();
						await call('DELETE', `/v1/chats/${chatId}`, undefined, T.stopTimeoutMs, null);   // may be forbidden: ignored
					})().catch(() => {});
					await Promise.race([work, new Promise(r => setTimeout(r, T.cleanupMaxMs))]);
				};

				try {
					// 1. messages exactly as for any OpenAI-compatible server (images stay out of the stored chat)
					const body = ADAPTERS['openai-compat'].build({ baseUrl, model, system, parts, jsonSchema, profile, provider }).body;
					const userText = parts.filter(p => p.type === 'text').map(p => p.text).join('\n').slice(0, 2000);
					const nImg = parts.filter(p => p.type === 'image').length;
					const userId = newId(), asstId = newId(), sessionId = newId();
					const ts = Math.floor(Date.now() / 1000);

					// 2. temporary chat that the job writes its answer into
					const created = json(await call('POST', '/v1/chats/new', { folder_id: null, chat: {
						title: 'PCB ReTrace request (temporary)', models: [model], timestamp: Date.now(),
						history: { currentId: asstId, messages: {
							[userId]: { id: userId, parentId: null, childrenIds: [asstId], role: 'user', models: [model], timestamp: ts,
								content: userText + (nImg ? `\n[${nImg} image(s) not stored]` : '') },
							[asstId]: { id: asstId, parentId: userId, childrenIds: [], role: 'assistant', model, content: '', timestamp: ts },
						} } } }), 'create chat');
					chatId = created && created.id;
					if (!chatId) throw new AIError('server', 'Open WebUI did not return a chat id');

					// 3. submit the job; it returns {status, task_id} at once
					const payloadObj = Object.assign({}, body, { stream: true, chat_id: chatId,	id: asstId,	session_id: sessionId }, T.extra);
					(T.omit || []).forEach(k => delete payloadObj[k]);
					const payload = JSON.stringify(payloadObj);
					if (T.debug) console.log('[owui] submit payload', JSON.stringify(payloadObj,
						(k, v) => (k === 'url' && typeof v === 'string' && v.startsWith('data:') ? '[image]' : v), 1));
					meta.bytesSent = payload.length;
					let sub, subText = '';
					try {
						const r = await doFetch(baseUrl + '/chat/completions', { method: 'POST', headers, body: payload }, T.callTimeoutMs, signal);
						subText = r.text;
						if (T.debug) console.log('[owui] submit reply', r.status, r.text);
						sub = json(r, 'submit');
					} catch (e) {
						if (e instanceof AIError && e.kind === 'timeout') throw new AIError('bad_request',
							'Open WebUI did not accept the job within ' + Math.round(T.callTimeoutMs / 1000) + ' s. Its version may not support asynchronous chat processing.');
						throw e;
					}
					if (sub && Array.isArray(sub.choices)) {   // answered synchronously (OpenAI shape)
						finished = true;
						return ADAPTERS['openai-compat'].parse(sub, { profile, provider });
					}
					if (sub && sub.message && typeof sub.message.content === 'string' && sub.message.content) {   // synchronous, Ollama shape
						finished = true;
						return { text: sub.message.content, usage: { inputTokens: sub.prompt_eval_count ?? null, outputTokens: sub.eval_count ?? null } };
					}
					if (sub && Array.isArray(sub.task_ids)) sub.task_ids.forEach(i => taskIds.add(i));   // newer versions: {status, task_ids, chat_id}
					taskId = sub && (sub.task_id || (Array.isArray(sub.task_ids) && sub.task_ids[0]));
					if (!taskId) throw new AIError('bad_request', 'Open WebUI did not start a background job. Its reply was: ' + String(subText).replace(/\s+/g, ' ').slice(0, 400));

					// 4. poll
					let fails = 0;
					const tol = async fn => {   // tolerate short network trouble: the job keeps running on the server
						try { const r = await fn(); fails = 0; return r; }
						catch (e) {
							if (e instanceof AIError && ['network', 'timeout', 'server'].includes(e.kind) && ++fails <= T.maxPollFailures) return undefined;
							throw e;
						}
					};
					const getRunning = async () => {   // true / false / null (cannot tell)
						const r = await call('GET', `/tasks/chat/${chatId}`);
						if (ok(r)) {
							try { const j = JSON.parse(r.text); if (Array.isArray(j.task_ids)) { j.task_ids.forEach(i => taskIds.add(i)); return j.task_ids.length > 0; } } catch (_) {}
						}
						tasksOk = false;   // endpoint missing or forbidden: rely on the message's "done" flag only
						return null;
					};
					const readMsg = async () => {
						const c = json(await call('GET', `/v1/chats/${chatId}`), 'read chat');
						const m = c && c.chat && c.chat.history && c.chat.history.messages && c.chat.history.messages[asstId];
						return m || {};
					};

					let wait = T.pollMs, n = 0, idle = 0;
					for (;;) {
						await config.sleep(wait, signal);   // rejects with 'cancelled' on abort
						wait = Math.min(T.pollMaxMs, Math.round(wait * 1.25));
						if (Date.now() > deadline) throw new AIError('timeout', `The Open WebUI job did not finish within ${Math.round((profile.timeoutMs || provider.defaultTimeoutMs) / 60000)} min and was cancelled. Raise this profile's timeout (Settings → AI → Advanced).`);
						n++;
						let running = null;
						if (tasksOk) { const r = await tol(getRunning); running = r === undefined ? null : r; }
						if (running === true) { idle = 0; if (n % 5) continue; }   // still working: look at the chat only now and then
						const msg = await tol(readMsg);
						if (msg === undefined) continue;
						if (msg.error) { if (T.debug) console.log('[owui] failed message', JSON.stringify(msg, null, 1)); throw jobError(msg.error); }
						const content = clean(msg.content);
						if (content && (msg.done === true || running === false)) {
							finished = true;
							const u = msg.usage || {};
							return { text: content, usage: { inputTokens: u.prompt_tokens ?? u.prompt_eval_count ?? null,
								outputTokens: u.completion_tokens ?? u.eval_count ?? null } };
						}
						if (running === false && ++idle >= 2) throw new AIError('bad_request', 'The Open WebUI job ended without a result (stopped on the server?).');
					}
				} finally {
					if (chatId) await cleanup();   // not finished (cancel, timeout, error) -> stop the job first
				}
			},
		},
	};

	function applyAuth(headers, provider, apiKey) {
		if (!apiKey) return;
		if (provider.authScheme === 'x-api-key') headers['x-api-key'] = apiKey;
		else if (provider.authScheme === 'x-goog-api-key') headers['x-goog-api-key'] = apiKey;
		else if (provider.authScheme === 'bearer') headers['authorization'] = 'Bearer ' + apiKey;
	}

	// ── model listing: request(ctx) -> {url, headers}; parse(json, ctx) -> {models:[{id,name,vision}], next} ──
	const NOT_CHAT = /embed|whisper|tts|dall-e|moderation|davinci|babbage|transcribe|realtime|audio|gpt-image|sora/i;
	const LIST = {
		anthropic: {
			request: ({ base, cursor }) => ({ url: `${base}/v1/models?limit=1000` + (cursor ? '&after_id=' + encodeURIComponent(cursor) : ''),
				headers: { 'anthropic-version': '2023-06-01', 'anthropic-dangerous-direct-browser-access': 'true' } }),
			parse: j => ({ models: (j.data || []).map(m => ({ id: m.id, name: m.display_name || m.id, vision: true })),
				next: j.has_more ? j.last_id || null : null }),
		},
		gemini: {
			request: ({ base, cursor }) => ({ url: `${base}/v1beta/models?pageSize=1000` + (cursor ? '&pageToken=' + encodeURIComponent(cursor) : ''), headers: {} }),
			parse: j => ({ models: (j.models || [])
				.filter(m => !m.supportedGenerationMethods || m.supportedGenerationMethods.includes('generateContent'))
				.map(m => ({ id: String(m.name).replace(/^models\//, ''), name: m.displayName || null, vision: true }))
				.filter(m => !/aqa|imagen|veo|-image/i.test(m.id)),
				next: j.nextPageToken || null }),
		},
		'openai-compat': {   // OpenAI, OpenRouter, Ollama (/v1/models), LM Studio, vLLM
			request: ({ base }) => ({ url: base + '/models', headers: {} }),
			parse: (j, { provider }) => ({ models: (Array.isArray(j.data) ? j.data : []).filter(m => m && m.id)
				.filter(m => provider.id !== 'openai' || !NOT_CHAT.test(m.id))
				.map(m => ({ id: m.id, name: m.name || null,
					vision: m.architecture && Array.isArray(m.architecture.input_modalities) ? m.architecture.input_modalities.includes('image') : null })),
				next: null }),
		},
	};
	LIST['openwebui-async'] = LIST['openai-compat'];   // GET {base}/models
	function sortModels(models, provider) {   // vendors: newest version first; local servers: A-Z
		const cmp = (a, b) => a.id.localeCompare(b.id, undefined, { numeric: true });
		return models.sort(['anthropic', 'gemini', 'openai'].includes(provider.id) ? (a, b) => cmp(b, a) : cmp);
	}

	// Ask the endpoint which models it offers. The key is passed in by the caller
	// (e.g. from Vault.withSecret or a not-yet-saved input) and is never stored here.
	async function listModels({ providerId, baseUrl = null, apiKey = null, extraHeaders = null, timeoutMs = 20000, signal = null }) {
		await AIDB.init();
		const provider = await AIDB.getProvider(providerId);
		if (!provider) throw new AIError('bad_request', 'Unknown provider');
		if (provider.keyRequired && !apiKey) throw new AIError('auth', 'An API key is needed to list models');
		const base = (baseUrl || provider.defaultBaseUrl || '').replace(/\/+$/, '');
		if (!base) throw new AIError('bad_request', 'Base URL required');
		const lister = LIST[provider.adapter];
		const seen = new Map();
		let cursor = null;
		for (let page = 0; page < 10; page++) {
			const req = lister.request({ base, cursor });
			const headers = Object.assign({}, extraHeaders || {}, req.headers);
			applyAuth(headers, provider, apiKey);
			const res = await doFetch(req.url, { method: 'GET', headers }, timeoutMs, signal);
			if (res.status < 200 || res.status >= 300) throw mapHttpError(res.status, res.headers, res.text);
			let json;
			try { json = JSON.parse(res.text); } catch (_) { throw new AIError('server', 'Provider returned a non-JSON response'); }
			const out = lister.parse(json, { provider });
			out.models.forEach(m => { if (!/embed/i.test(m.id) && !seen.has(m.id)) seen.set(m.id, m); });
			cursor = out.next;
			if (!cursor) break;
		}
		return sortModels([...seen.values()], provider);
	}

	// ── transport ──────────────────────────────────────────────────────
	function checkMixedContent(url) {
		if (typeof location !== 'undefined' && location.protocol === 'https:' && /^http:\/\//i.test(url)
			&& !/^http:\/\/(localhost|127\.0\.0\.1|\[::1\])([:/]|$)/i.test(url))
			throw new AIError('network', 'Browsers block http:// endpoints from an https:// page (mixed content). ' +
				'Put the service behind HTTPS, or use a local copy of the app over http://localhost.');
	}

	async function doFetch(url, init, timeoutMs, signal) {
		checkMixedContent(url);
		const ctrl = new AbortController();
		const started = Date.now();
		let timedOut = false;
		const timer = setTimeout(() => { timedOut = true; ctrl.abort(); }, timeoutMs);
		const onAbort = () => ctrl.abort();
		if (signal) { if (signal.aborted) ctrl.abort(); else signal.addEventListener('abort', onAbort, { once: true }); }
		try {
			const res = await fetch(url, Object.assign({}, init, { signal: ctrl.signal }));
			const text = await res.text();
			return { status: res.status, headers: res.headers, text };
		} catch (e) {
			if (e instanceof AIError) throw e;
			if (signal && signal.aborted) throw new AIError('cancelled', 'Cancelled');
			if (timedOut) throw new AIError('timeout', `No response after ${Math.round(timeoutMs / 1000)}s`);
			let host = url; try { host = new URL(url).host; } catch (_) {}
			// A reply that never arrives is not a CORS problem: CORS and DNS failures are immediate. When the connection dies only after
			// a long wait, a reverse proxy (nginx answers 504 after 60 s) has cut it; its error page carries no CORS headers, so the
			// browser hides the status and reports a network error.
			const waited = Date.now() - started;
			if (waited >= 20000) throw new AIError('timeout', `No readable answer from ${host} after ${Math.round(waited / 1000)} s. A reverse proxy or ingress in front of the model most likely gave up (nginx sends 504 Gateway Time-out after 60 s by default; the browser hides that reply because it has no CORS headers). ` + PROXY_HINT, { proxyTimeout: true });
			throw new AIError('network', `Could not reach ${host}. Check the URL, that the server allows this page's origin (CORS), and your connection.`);
		} finally {
			clearTimeout(timer);
			if (signal) signal.removeEventListener('abort', onAbort);
		}
	}

	// Run fn(apiKey, proxyAuth) with plaintext secrets available only inside the callbacks.
	async function withKeys(profile, provider, fn) {
		const V = window.Vault;
		try {
			const key = V ? await V.getSecretFor('aiProfile', profile.id, 'api-key') : null;
			const prox = V ? await V.getSecretFor('aiProfile', profile.id, 'proxy-auth') : null;
			if (!key && provider.keyRequired) throw new AIError('auth', `No API key is set for profile "${profile.name}"`);
			const inner = k => prox ? V.withSecret(prox.id, px => fn(k, px)) : fn(k, null);
			return await (key ? V.withSecret(key.id, inner) : inner(null));
		} catch (e) {
			if (e instanceof AIError) throw e;
			if (e && e.name === 'VaultError') {
				if (e.code === 'cancelled') throw new AIError('cancelled', 'Unlock cancelled');
				throw new AIError('auth', e.code === 'locked' ? 'The credential vault is locked' : 'Could not read the stored key: ' + e.message);
			}
			throw e;
		}
	}

	// One HTTP attempt against one profile. `meta` is filled in for logging even on failure.
	async function attempt(profile, provider, req, signal, meta) {
		const adapter = ADAPTERS[provider.adapter];
		if (!adapter) throw new AIError('bad_request', 'Unknown adapter: ' + provider.adapter);
		const baseUrl = (profile.baseUrl || provider.defaultBaseUrl).replace(/\/+$/, '');
		if (adapter.execute) {   // job-style adapters run their own request flow
			try { meta.host = new URL(baseUrl).host; } catch (_) { meta.host = baseUrl; }
			const out = await withKeys(profile, provider, async (apiKey, proxy) => {
				const headers = Object.assign({ 'content-type': 'application/json' }, profile.extraHeaders || {});
				applyAuth(headers, provider, apiKey);
				if (proxy) headers[profile.proxyAuthHeader || 'X-Proxy-Auth'] = proxy;
				return adapter.execute({ baseUrl, model: profile.model, system: req.system, parts: req.parts, jsonSchema: req.jsonSchema,
					profile, provider, headers, signal, meta });
			});
			if (req.jsonSchema && out.json === undefined) out.json = extractJson(out.text);
			return out;
		}
		const built = adapter.build({ baseUrl, model: profile.model, system: req.system, parts: req.parts,
			jsonSchema: req.jsonSchema, profile, provider });
		const body = JSON.stringify(built.body);
		meta.bytesSent = body.length;
		try { meta.host = new URL(built.url).host; } catch (_) { meta.host = baseUrl; }

		const res = await withKeys(profile, provider, async (apiKey, proxy) => {
			const headers = Object.assign({ 'content-type': 'application/json' }, profile.extraHeaders || {}, built.headers);
			applyAuth(headers, provider, apiKey);
			if (proxy) headers[profile.proxyAuthHeader || 'X-Proxy-Auth'] = proxy;
			return doFetch(built.url, { method: 'POST', headers, body }, profile.timeoutMs || 60000, signal);
		});
		if (res.status < 200 || res.status >= 300) throw mapHttpError(res.status, res.headers, res.text);
		let json;
		try { json = JSON.parse(res.text); } catch (_) { throw new AIError('server', 'Provider returned a non-JSON response'); }
		const out = adapter.parse(json, { profile, provider });
		if (req.jsonSchema && out.json === undefined) out.json = extractJson(out.text);
		return out;
	}

	// ── public: run ────────────────────────────────────────────────────
	async function run(opts) {
		const { taskId, system = '', jsonSchema = null, profileId = null, signal = null, onWait = null,
			promptVersion = null, boardId = null, componentId = null } = opts;
		await AIDB.init();   // seeds providers/tasks on first use; memoized
		const parts = await normalizeParts(opts.parts);
		const imageCount = parts.filter(p => p.type === 'image').length;
		if (signal && signal.aborted) throw new AIError('cancelled', 'Cancelled');

		let profiles;
		if (profileId) {
			const p = await AIDB.getProfile(profileId);
			if (!p) throw new AIError('no_profile', 'Profile not found');
			profiles = [p];
		} else {
			profiles = (await AIDB.getRoutingProfiles(taskId)).filter(p => p.enabled);
		}
		const usable = [];
		for (const p of profiles) {
			const provider = await AIDB.getProvider(p.providerId);
			if (!provider) continue;
			if (imageCount && !provider.supportsVision) continue;
			usable.push({ profile: p, provider });
		}
		if (!usable.length) throw new AIError('no_profile',
			profileId ? 'This profile cannot be used for the request' : `No enabled AI profile is configured for "${taskId}". Add one in Settings → AI.`);

		const attempts = [];
		let lastErr = null, idx = -1;
		for (const { profile, provider } of usable) {
			++idx;
			let rateTries = 0, serverTries = 0;
			for (;;) {
				if (opts.onAttempt) { try { opts.onAttempt({ profile, provider, index: idx, total: usable.length, attempts: attempts.slice() }); } catch (_) {} }
				const t0 = Date.now();
				const meta = { bytesSent: 0, host: '' };
				let out = null, err = null;
				try { out = await attempt(profile, provider, { system, parts, jsonSchema }, signal, meta); }
				catch (e) { err = e instanceof AIError ? e : new AIError('network', (e && e.message) || String(e)); }
				const latencyMs = Date.now() - t0;
				AIDB.logUsage({ taskId, profileId: profile.id, providerId: provider.id, host: meta.host, model: profile.model,
					imageCount, bytesSent: meta.bytesSent, inputTokens: out ? out.usage.inputTokens : null,
					outputTokens: out ? out.usage.outputTokens : null, status: err ? err.kind : 'ok', latencyMs,
					promptVersion, boardId, componentId }).catch(() => {});   // logging must never break a request
				attempts.push({ profileId: profile.id, profileName: profile.name, kind: err ? err.kind : 'ok', message: err ? err.message : null,
					retryAfterMs: err ? err.retryAfterMs ?? null : null, resetAt: err ? err.resetAt ?? null : null, latencyMs });

				if (out) return Object.assign({}, out, { profileId: profile.id, providerId: provider.id, model: profile.model, attempts });

				lastErr = err;
				if (err.kind === 'cancelled') { err.attempts = attempts; throw err; }

				let waitMs = null;
				if (err.kind === 'rate_limit' && rateTries < config.maxRateRetries) {
					waitMs = err.retryAfterMs !== null && err.retryAfterMs !== undefined ? err.retryAfterMs + 250 : 2000 * Math.pow(2, rateTries);
					rateTries++;
				} else if (err.kind === 'server' && serverTries < config.maxServerRetries) {
					waitMs = 2000; serverTries++;
				}
				if (waitMs === null || waitMs > config.maxWaitMs) break;   // fall through to the next profile
				if (onWait) { try { onWait({ profile, waitMs, kind: err.kind }); } catch (_) {} }
				await config.sleep(waitMs, signal);                        // rejects with 'cancelled' on abort
			}
		}
		lastErr.attempts = attempts;
		const times = attempts.map(a => a.resetAt || (a.retryAfterMs !== null ? Date.now() + a.retryAfterMs : null)).filter(Boolean);
		lastErr.earliestRetryAt = times.length ? Math.min(...times) : null;
		throw lastErr;
	}

	async function testProfile(profileId, { signal = null } = {}) {
		const t0 = Date.now();
		try {
			const r = await run({ taskId: 'connection-test', profileId, signal, system: 'You are a connectivity probe.',
				parts: [{ type: 'text', text: 'Reply with the single word: OK' }] });
			return { ok: true, latencyMs: Date.now() - t0, text: r.text.trim().slice(0, 80) };
		} catch (e) { return { ok: false, kind: e.kind, error: e.message, latencyMs: Date.now() - t0 }; }
	}

	window.AI = { AIError, config, run, testProfile, listModels, deepMerge, extractJson, mapHttpError, parseDuration, ADAPTERS };
})();
