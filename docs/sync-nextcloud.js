/*
 * Copyright (c) 2025-2026 Taras Greben
 * SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial-pcb-retrace
 * See LICENSE file for details.
 */

/*
 * sync-nextcloud.js - Sync target for Nextcloud (and other WebDAV servers). Implements the `target` interface of
 * sync-core.js. Everything it does was verified by sync-probe.html against a real server:
 *   - conditional PUT (If-Match / If-None-Match) is evaluated atomically; a concurrent writer gets 412 or 423
 *   - the ETag of a PUT or GET response is readable and strong; the Date header is NOT readable, so the server's clock is
 *     read from getlastmodified (PROPFIND) when the engine asks for it
 *   - a proxy in front of the server may refuse request bodies above ~1 MB with an error page that carries no CORS
 *     headers, which the browser reports as a plain network error. Big objects therefore use Nextcloud's chunked upload
 *     (dav/uploads: MKCOL session, PUT chunks, MOVE .file to the destination), 512 KB per request.
 *
 * Paths given to the methods are relative to the sync folder (default "pcb-retrace").
 * Credentials come from authHeader(): () => "Basic ..." (or a promise), so the caller decides how long a plaintext
 * password lives (e.g. inside Vault.withSecret for the whole sync session).
 */
(function (root) {
	'use strict';

	const C = root.SyncCore;
	const { SyncError, classifyStatus, pool } = C;
	const PF = '<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:getetag/><d:getlastmodified/><d:getcontentlength/><d:resourcetype/></d:prop></d:propfind>';

	// ── small helpers ──────────────────────────────────────────────────
	const enc = new TextEncoder();
	function basicAuth(user, pass) {
		const b = enc.encode(user + ':' + pass);
		let s = '';
		for (const x of b) s += String.fromCharCode(x);
		return 'Basic ' + btoa(s);
	}
	const unxml = s => String(s).replace(/&quot;/g, '"').replace(/&apos;|&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
	const tag = (block, name) => { const m = block.match(new RegExp('<(?:[\\w-]+:)?' + name + '(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[\\w-]+:)?' + name + '>', 'i')); return m ? unxml(m[1]).trim() : null; };
	const strong = e => (e && !/^W\//.test(e.trim()) ? quote(e) : null);
	const quote = e => { e = e.trim(); return /^"/.test(e) ? e : '"' + e + '"'; };

	// Namespace-agnostic multistatus parser (works without DOMParser, so it runs in Node tests too).
	function parseMulti(xml) {
		const out = [];
		for (const m of String(xml).matchAll(/<(?:[\w-]+:)?response[\s>][\s\S]*?<\/(?:[\w-]+:)?response>/gi)) {
			const b = m[0], mt = tag(b, 'getlastmodified');
			out.push({
				href: tag(b, 'href') || '',
				etag: (() => { const e = tag(b, 'getetag'); return e ? quote(e) : null; })(),
				mtime: mt ? Date.parse(mt) : null,
				size: (() => { const s = tag(b, 'getcontentlength'); return s === null ? null : Number(s); })(),
				isDir: /<(?:[\w-]+:)?collection[\s/>]/i.test(b),
			});
		}
		return out;
	}

	class NextcloudTarget {
		// o: { url, authHeader, folder='pcb-retrace', chunkKB=512, parallel=3, timeout=60000, fetch }
		constructor(o) {
			if (!o || !o.url || !o.authHeader) throw new Error('NextcloudTarget needs url and authHeader');
			this.base = o.url.replace(/\/+$/, '') + '/';
			this.rootName = String(o.folder || 'pcb-retrace').replace(/^\/+|\/+$/g, '');
			this.auth = o.authHeader;
			this.fetch = o.fetch || ((...a) => globalThis.fetch(...a));
			this.chunkSize = Math.max(64, o.chunkKB || 512) * 1024;
			this.parallel = o.parallel || 3;
			this.timeout = o.timeout || 60000;
			const m = this.base.match(/^(.*\/remote\.php\/dav)\/files\/([^/]+)\//);
			this.uploads = m ? m[1] + '/uploads/' + m[2] + '/' : null;   // chunked upload endpoint (Nextcloud only)
			this._dirs = new Set();
			this.stats = { requests: 0, bytesUp: 0, bytesDown: 0, writes: 0 };
		}

		// absolute URL of a path inside the sync folder
		url(path, isDir) {
			const segs = [this.rootName, ...String(path || '').split('/').filter(Boolean)].filter(Boolean).map(encodeURIComponent);
			return this.base + segs.join('/') + (isDir && segs.length ? '/' : '');
		}

		async _req(method, url, { headers = {}, body, timeout } = {}) {
			const authorization = await this.auth();   // a locked vault etc. must not be mistaken for a network error
			const ctrl = new AbortController();
			const timer = setTimeout(() => ctrl.abort(), timeout || this.timeout);
			this.stats.requests++;
			if (/^(PUT|MKCOL|MOVE|DELETE)$/.test(method)) this.stats.writes++;
			if (body && body.length) this.stats.bytesUp += body.length;
			try {
				const res = await this.fetch(url, { method, headers: { Authorization: authorization, ...headers }, body, credentials: 'omit', cache: 'no-store', signal: ctrl.signal });
				const bytes = new Uint8Array(await res.arrayBuffer());
				this.stats.bytesDown += bytes.length;
				return { status: res.status, headers: res.headers, bytes, text: () => new TextDecoder().decode(bytes) };
			} catch (e) {
				throw new SyncError('network', e && e.name === 'AbortError' ? 'The request timed out' : ((e && e.message) || 'Network error'), { timeout: !!(e && e.name === 'AbortError') });
			} finally { clearTimeout(timer); }
		}

		_fail(r, what) {
			const kind = classifyStatus(r.status);
			let msg = `${what} failed (HTTP ${r.status})`;
			if (r.status === 409) msg += ': a parent folder is missing';
			if (kind === 'auth') msg += ': check the user name and app password';
			if (kind === 'proxy') msg += ': the server or a proxy refused the request size';
			return new SyncError(kind, msg, { status: r.status });
		}

		// ── interface ──────────────────────────────────────────────────
		async stat(path) {
			const r = await this._req('PROPFIND', this.url(path), { headers: { Depth: '0', 'Content-Type': 'application/xml; charset=utf-8' }, body: PF });
			if (r.status === 404) return null;
			if (r.status !== 207) throw this._fail(r, 'PROPFIND');
			const e = parseMulti(r.text())[0];
			return e ? { etag: e.etag, mtime: e.mtime, size: e.size, isDir: e.isDir } : null;
		}

		// -> { bytes, etag } | null.  The ETag of the GET response is used when strong; otherwise (a proxy weakened it, or it is not
		// readable) it is taken from PROPFIND and only trusted if it was the same before and after the download.
		async get(path) {
			let before = null;
			for (let attempt = 0; attempt < 4; attempt++) {
				if (this._weak && !before) before = await this.stat(path);
				const r = await this._req('GET', this.url(path), { timeout: 300000 });
				if (r.status === 404) return null;
				if (r.status !== 200) throw this._fail(r, 'GET');
				const e = strong(r.headers.get('etag'));
				if (e) return { bytes: r.bytes, etag: e };
				this._weak = true;   // from now on: stat before AND after the download
				const after = await this.stat(path);
				if (before && after && before.etag === after.etag) return { bytes: r.bytes, etag: after.etag };
				before = after;
			}
			throw new SyncError('precondition', 'The file kept changing while it was being read');
		}

		async put(path, bytes, c = {}) {
			const headers = { 'Content-Type': 'application/octet-stream' };
			if (c.ifMatch) headers['If-Match'] = c.ifMatch;
			if (c.ifNoneMatch) headers['If-None-Match'] = c.ifNoneMatch;
			const r = await this._req('PUT', this.url(path), { headers, body: bytes, timeout: 120000 });
			if (r.status === 200 || r.status === 201 || r.status === 204) {
				let etag = strong(r.headers.get('etag')), mtime = null;
				if (c.wantMtime || !etag) { const s = await this.stat(path); if (s) { etag = etag || s.etag; mtime = s.mtime; } }
				return { etag, mtime };
			}
			throw this._fail(r, 'PUT');
		}

		// Create-only upload of a big object. Nextcloud: chunked upload, so no single request exceeds chunkSize.
		async putLarge(path, bytes) {
			if (!this.uploads) return this.put(path, bytes, { ifNoneMatch: '*' });
			const dest = this.url(path);
			const session = this.uploads + 'pcb-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10) + '/';
			const hdr = { Destination: dest, 'OC-Total-Length': String(bytes.length) };
			const drop = () => this._req('DELETE', session).catch(() => {});
			const mk = await this._req('MKCOL', session, { headers: { Destination: dest } });
			if (mk.status !== 201) throw this._fail(mk, 'Starting the chunked upload');
			try {
				const parts = [];
				for (let o = 0, n = 1; o < bytes.length; o += this.chunkSize, n++) parts.push({ n, o });
				await pool(parts, this.parallel, async ({ n, o }) => {
					const r = await this._req('PUT', session + String(n).padStart(5, '0'),
						{ headers: { ...hdr, 'Content-Type': 'application/octet-stream' }, body: bytes.subarray(o, Math.min(o + this.chunkSize, bytes.length)), timeout: 300000 });
					if (r.status < 200 || r.status > 299) throw this._fail(r, `Uploading chunk ${n}`);
				});
				const mv = await this._req('MOVE', session + '.file', { headers: { ...hdr, Overwrite: 'F' }, timeout: 300000 });
				if (mv.status === 412) { await drop(); throw new SyncError('precondition', 'The file already exists', { status: 412 }); }
				if (mv.status < 200 || mv.status > 299) throw this._fail(mv, 'Assembling the chunks');
			} catch (e) { await drop(); throw e; }
		}

		async list(dir) { return (await this.listDetailed(dir)).map(x => x.name); }

		async listDetailed(dir) {
			const r = await this._req('PROPFIND', this.url(dir, true), { headers: { Depth: '1', 'Content-Type': 'application/xml; charset=utf-8' }, body: PF });
			if (r.status === 404) return [];
			if (r.status !== 207) throw this._fail(r, 'PROPFIND');
			const self = decodeURIComponent(new URL(this.url(dir, true)).pathname).replace(/\/+$/, '');
			const names = [];
			for (const e of parseMulti(r.text())) {
				const p = decodeURIComponent(e.href.replace(/^https?:\/\/[^/]+/, '')).replace(/\/+$/, '');
				if (p === self) continue;
				names.push({ name: p.slice(p.lastIndexOf('/') + 1), mtime: e.mtime, size: e.size, isDir: e.isDir });
			}
			return names;
		}

		async mkdirs(dir) {
			const parts = [this.rootName, ...String(dir || '').split('/').filter(Boolean)].filter(Boolean);
			for (let i = 1; i <= parts.length; i++) {
				const key = parts.slice(0, i).join('/');
				if (this._dirs.has(key)) continue;
				const r = await this._req('MKCOL', this.base + parts.slice(0, i).map(encodeURIComponent).join('/') + '/');
				if (r.status !== 201 && r.status !== 405) throw this._fail(r, 'Creating a folder');   // 405 = exists
				this._dirs.add(key);
			}
		}

		async remove(path) {
			const r = await this._req('DELETE', this.url(path));
			if (r.status === 404) return;
			if (r.status < 200 || r.status > 299) throw this._fail(r, 'DELETE');
			for (const k of [...this._dirs]) if (k === [this.rootName, path].join('/') || k.startsWith([this.rootName, path].join('/') + '/')) this._dirs.delete(k);
		}

		async del(path) { return this.remove(path); }

		// true if the server answers at all (any HTTP status). Used to tell "a proxy blocked this upload" from "offline".
		async ping() {
			try { await this._req('PROPFIND', this.base, { headers: { Depth: '0' }, body: PF, timeout: 15000 }); return true; }
			catch (_) { return false; }
		}
	}

	const api = { NextcloudTarget, basicAuth, parseMulti };
	root.SyncNextcloud = api;
})(typeof window !== 'undefined' ? window : globalThis);
