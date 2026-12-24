/*
 * Copyright (c) 2025-2026 Taras Greben
 * SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial-pcb-retrace
 * See LICENSE file for details.
 */

/*
 * sync-s3.js - Sync target for S3-compatible object stores (MinIO, AWS S3, ...). Implements the `target` interface of
 * sync-core.js with path-style URLs and AWS Signature V4 (WebCrypto, payload unsigned: use https).
 *
 * Safety depends on CONDITIONAL WRITES (If-None-Match: *, If-Match: <etag>) being honoured, because that is what makes
 * the manifest swap atomic. probe() checks this and the server dialog refuses a server that fails it.
 * The server's CORS rules must allow this page's origin, the methods GET PUT HEAD DELETE, the headers
 * Authorization, Content-Type, If-Match, If-None-Match, x-amz-content-sha256, x-amz-date, and EXPOSE the ETag header.
 * Objects go up in a single PUT (no multipart): a proxy that limits request bodies will be reported as "proxy".
 */
(function (root) {
	'use strict';
	const { SyncError } = root.SyncCore;
	const enc = new TextEncoder();
	const hex = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
	const uriEnc = s => encodeURIComponent(s).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
	const unxml = s => String(s).replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
	const strong = e => (e && !/^W\//.test(e.trim()) ? (/^"/.test(e.trim()) ? e.trim() : '"' + e.trim() + '"') : null);

	async function hmac(key, data) {
		const k = await crypto.subtle.importKey('raw', typeof key === 'string' ? enc.encode(key) : key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
		return new Uint8Array(await crypto.subtle.sign('HMAC', k, enc.encode(data)));
	}

	// -> { authorization, headers }. `headers` are signed as given (lower-case names); host is signed but must not be sent.
	async function sign({ method, host, path, query = '', headers = {}, region, access, secret, now = new Date(), payloadHash = 'UNSIGNED-PAYLOAD' }) {
		const amz = now.toISOString().replace(/[:-]|\.\d{3}/g, ''), day = amz.slice(0, 8);
		const h = { ...headers, host, 'x-amz-content-sha256': payloadHash, 'x-amz-date': amz };
		const names = Object.keys(h).sort();
		const canon = [method, path, query, names.map(n => n + ':' + String(h[n]).trim().replace(/\s+/g, ' ')).join('\n') + '\n', names.join(';'), payloadHash].join('\n');
		const scope = `${day}/${region}/s3/aws4_request`;
		const toSign = ['AWS4-HMAC-SHA256', amz, scope, hex(await crypto.subtle.digest('SHA-256', enc.encode(canon)))].join('\n');
		let k = await hmac('AWS4' + secret, day);
		for (const part of [region, 's3', 'aws4_request']) k = await hmac(k, part);
		const sig = hex(await hmac(k, toSign));
		const { host: _h, ...send } = h;
		return { authorization: `AWS4-HMAC-SHA256 Credential=${access}/${scope}, SignedHeaders=${names.join(';')}, Signature=${sig}`, headers: send };
	}

	class S3Target {
		// o: { url (endpoint), bucket, region='us-east-1', folder='pcb-retrace', access, secret, timeout, fetch }
		constructor(o) {
			if (!o || !o.url || !o.bucket || !o.access || !o.secret) throw new Error('S3Target needs url, bucket, access key and secret key');
			this.endpoint = o.url.replace(/\/+$/, ''); this.host = new URL(this.endpoint).host;
			this.bucket = o.bucket; this.region = o.region || 'us-east-1';
			this.rootName = String(o.folder || 'pcb-retrace').replace(/^\/+|\/+$/g, '');
			this.access = o.access; this.secret = o.secret; this.timeout = o.timeout || 60000; this.noEtag = !!o.noEtag;
			this.fetch = o.fetch || ((...a) => globalThis.fetch(...a));
			this.stats = { requests: 0, bytesUp: 0, bytesDown: 0, writes: 0 };
		}
		key(path) { return [this.rootName, ...String(path || '').split('/').filter(Boolean)].filter(Boolean).join('/'); }

		async _req(method, key, { query = [], headers = {}, body, timeout } = {}) {
			const path = '/' + [this.bucket, ...key.split('/')].filter(Boolean).map(uriEnc).join('/');
			const q = query.map(([k, v]) => [uriEnc(k), uriEnc(v)]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).map(([k, v]) => k + '=' + v).join('&');
			const s = await sign({ method, host: this.host, path, query: q, headers, region: this.region, access: this.access, secret: this.secret });
			const ctrl = new AbortController(), timer = setTimeout(() => ctrl.abort(), timeout || this.timeout);
			this.stats.requests++;
			if (method !== 'GET' && method !== 'HEAD') this.stats.writes++;
			if (body && body.length) this.stats.bytesUp += body.length;
			try {
				const res = await this.fetch(this.endpoint + path + (q ? '?' + q : ''), { method, headers: { ...s.headers, authorization: s.authorization }, body, credentials: 'omit', cache: 'no-store', signal: ctrl.signal });
				const bytes = new Uint8Array(await res.arrayBuffer());
				this.stats.bytesDown += bytes.length;
				return { status: res.status, headers: res.headers, bytes, text: () => new TextDecoder().decode(bytes) };
			} catch (e) {
				throw new SyncError('network', e && e.name === 'AbortError' ? 'The request timed out' : ((e && e.message) || 'Network error'));
			} finally { clearTimeout(timer); }
		}

		_fail(r, what) {
			const s = r.status;   // 409 = a concurrent conditional write: retry like 412
			const kind = s === 412 || s === 409 ? 'precondition' : s === 401 || s === 403 ? 'auth' : s === 413 ? 'proxy' : s === 507 ? 'quota' : 'server';
			return new SyncError(kind, `${what} failed (HTTP ${s})` + (kind === 'auth' ? ': check the access key, secret key and bucket policy' : ''), { status: s });
		}

		async stat(path) {
			const r = await this._req('HEAD', this.key(path));
			if (r.status === 404) return null;
			if (r.status !== 200) throw this._fail(r, 'HEAD');
			const lm = r.headers.get('last-modified');
			return { etag: strong(r.headers.get('etag')), mtime: lm ? Date.parse(lm) : null, size: Number(r.headers.get('content-length')) };
		}

		async _get(path, needEtag = true) {
			const r = await this._req('GET', this.key(path), { timeout: 300000 });
			if (r.status === 404) return null;
			if (r.status !== 200) throw this._fail(r, 'GET');
			const etag = strong(r.headers.get('etag'));
			if (!etag && needEtag) throw new SyncError('server', 'The ETag header is not readable: add ETag to the CORS exposed headers of the server.');
			return { bytes: r.bytes, etag };
		}

		async _put(path, bytes, c = {}) {
			const headers = { 'content-type': 'application/octet-stream' };
			if (c.ifMatch) headers['if-match'] = c.ifMatch;
			if (c.ifNoneMatch) headers['if-none-match'] = c.ifNoneMatch;
			const r = await this._req('PUT', this.key(path), { headers, body: bytes, timeout: 300000 });
			if (r.status !== 200 && r.status !== 201 && r.status !== 204) throw this._fail(r, 'PUT');
			let etag = strong(r.headers.get('etag')), mtime = null;
			if (c.wantMtime || !etag) { const s = await this.stat(path); if (s) { etag = etag || s.etag; mtime = s.mtime; } }
			return { etag, mtime };
		}
		// Compatibility mode for servers whose CORS rules hide the ETag header (many NAS products): an ETag cannot be used to
		// swap the manifest then, so every revision is a new object manifests/<n>.json, created only if absent
		// (If-None-Match: *). The highest n is the current manifest and its "etag" is the synthetic string "rev:<n>".
		_man(path) { const m = this.noEtag ? String(path).match(/^(.*?)\/?manifest\.json$/) : null; return m ? (m[1] ? m[1] + '/' : '') : null; }
		async get(path) {
			const d = this._man(path);
			if (d === null) return this._get(path, !this.noEtag);   // only the manifest needs an ETag, and not in compatibility mode
			const n = (await this.list(d + 'manifests')).filter(x => /^\d{10}\.json$/.test(x)).sort().pop();
			const g = n && await this._get(d + 'manifests/' + n, false);
			return g ? { bytes: g.bytes, etag: 'rev:' + n.slice(0, 10) } : null;
		}
		async put(path, bytes, c = {}) {
			const d = this._man(path);
			if (d === null) return this._put(path, bytes, c);
			const n = String((c.ifMatch ? parseInt(String(c.ifMatch).slice(4), 10) : 0) + 1).padStart(10, '0');
			const r = await this._put(d + 'manifests/' + n + '.json', bytes, { ifNoneMatch: '*', wantMtime: c.wantMtime });
			return { etag: 'rev:' + n, mtime: r.mtime };
		}
		putLarge(path, bytes) { return this._put(path, bytes, { ifNoneMatch: '*' }); }

		// keys (and, with a delimiter, sub-prefixes) below a prefix
		async _list(prefix, delimiter) {
			const keys = [], prefixes = [];
			let token = null;
			do {
				const query = [['list-type', '2'], ['prefix', prefix]];
				if (delimiter) query.push(['delimiter', '/']);
				if (token) query.push(['continuation-token', token]);
				const r = await this._req('GET', '', { query });
				if (r.status === 404) return { keys, prefixes };
				if (r.status !== 200) throw this._fail(r, 'LIST');
				const x = r.text();
				for (const m of x.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
					const k = m[1].match(/<Key>([\s\S]*?)<\/Key>/), lm = m[1].match(/<LastModified>([\s\S]*?)<\/LastModified>/), sz = m[1].match(/<Size>(\d+)<\/Size>/);
					if (k) keys.push({ key: unxml(k[1]), mtime: lm ? Date.parse(lm[1]) : null, size: sz ? +sz[1] : 0 });
				}
				for (const m of x.matchAll(/<CommonPrefixes>\s*<Prefix>([\s\S]*?)<\/Prefix>/g)) prefixes.push(unxml(m[1]));
				const next = x.match(/<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/);
				token = /<IsTruncated>true<\/IsTruncated>/.test(x) && next ? unxml(next[1]) : null;
			} while (token);
			return { keys, prefixes };
		}

		async list(dir) { return (await this.listDetailed(dir)).map(x => x.name); }

		async listDetailed(dir) {
			const k = this.key(dir), prefix = k ? k + '/' : '';
			const { keys, prefixes } = await this._list(prefix, true);
			return [...keys.map(o => ({ name: o.key.slice(prefix.length), mtime: o.mtime, size: o.size, isDir: false })),
				...prefixes.map(x => ({ name: x.slice(prefix.length).replace(/\/$/, ''), isDir: true }))].filter(o => o.name);
		}

		async mkdirs() {}   // folders do not exist in object stores

		async remove(path) {
			const k = this.key(path);
			const { keys } = await this._list(k + '/', false);
			for (const x of [...keys.map(o => o.key), k]) await this._del(x);
		}
		async _del(key) { const r = await this._req('DELETE', key); if (r.status >= 300 && r.status !== 404) throw this._fail(r, 'DELETE'); }
		del(path) { return this._del(this.key(path)); }

		async ping() {
			try { await this._req('HEAD', '', { timeout: 15000 }); return true; } catch (_) { return false; }
		}

		// Does the server honour conditional writes, and does the browser get to read ETags? -> { etag }. Leaves nothing behind.
		async probe() {
			this.noEtag = false;
			const p = '.probe-' + Math.random().toString(36).slice(2, 10), bad = new SyncError('server',
				'This server does not honour conditional writes (If-None-Match / If-Match). Sync would not be safe with several browsers. Use a newer server version or WebDAV.');
			const refuses = async fn => { try { await fn(); return false; } catch (e) { if (e.kind === 'precondition') return true; throw e; } };
			let etag = true;
			try {
				const a = await this.put(p, enc.encode('1'), { ifNoneMatch: '*' });
				if (!(await refuses(() => this.put(p, enc.encode('2'), { ifNoneMatch: '*' })))) throw bad;
				etag = !!a.etag;
				if (etag) {
					if (!(await refuses(() => this.put(p, enc.encode('3'), { ifMatch: '"0000"' })))) throw bad;
					await this.put(p, enc.encode('4'), { ifMatch: a.etag });
				}
			} finally { try { await this._req('DELETE', this.key(p)); } catch (_) {} }
			return { etag };
		}
	}

	root.SyncS3 = { S3Target, sign };
})(typeof window !== 'undefined' ? window : globalThis);
