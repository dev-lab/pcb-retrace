/*
 * Copyright (c) 2025-2026 Taras Greben
 * SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial-pcb-retrace
 * See LICENSE file for details.
 */

/* db-core.js - Shared database initialization and schema definitions */

// Global UUID generator shared across all components
window.uuid = function() {
	return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function(c) {
		var r = Math.random() * 16 | 0, v = c === 'x' ? r : (r & 0x3 | 0x8);
		return v.toString(16);
	});
};

// Escape text for HTML. Use for EVERY value that comes from imported files, libraries, or an AI model.
window.escHtml = s => String(s === null || s === undefined ? '' : s).replace(/[&<>"'`]/g,
	c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;', '`': '&#96;' })[c]);
// Identifiers that are placed inside onclick="...('ID')" must never contain quotes or markup.
window.safeId = s => (/^[A-Za-z0-9_.:\/-]{1,120}$/.test(String(s)) ? String(s) : '');
// Only http(s) links (blocks javascript: and data: URLs).
window.safeUrl = u => (/^https?:\/\//i.test(String(u || '').trim()) ? String(u).trim() : '');
// Only valid hex colors (#RGB, #RGBA, #RRGGBB, #RRGGBBAA). Defaults to black if invalid.
window.safeColor = c => (/^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(String(c || '').trim()) ? String(c).trim() : '#000000');
// Throws if any "id" / "...Id" field of imported data is not a safe identifier.
window.assertSafeIds = function assertSafeIds(o) {
	if (Array.isArray(o)) { o.forEach(assertSafeIds); return; }
	if (!o || typeof o !== 'object') return;
	for (const [k, v] of Object.entries(o)) {
		if ((k === 'id' || /Id$/.test(k)) && v !== null && v !== undefined && typeof v !== 'object' && !window.safeId(v))
			throw new Error(`Unsafe identifier in the imported data (field "${k}")`);
		if (v && typeof v === 'object') assertSafeIds(v);
	}
};
window.assertSafeNames = function assertSafeNames(data) {
	const SAFE_TOKEN = /^[^<>"'`&\s]{1,64}$/;
	const boards = data.boards || [data];
	for (const b of boards) {
		for (const c of b.components || []) if (!SAFE_TOKEN.test(c.label || '')) throw new Error(`Unsafe component reference: ${clip(c.label, 30)}`);
		for (const n of b.nets || []) {
			if (!SAFE_TOKEN.test(n.name || '')) throw new Error(`Unsafe net name: ${clip(n.name, 30)}`);
			for (const nd of n.nodes || []) if (!SAFE_TOKEN.test(nd.label || '')) throw new Error(`Unsafe node name: ${clip(nd.label, 30)}`);
		}
	}
};

window.PcbDbCore = {
	DB_NAME: 'PcbReTrace',
	DB_VER: 6,

	// SECURITY: these stores hold credentials / sensitive metadata and must NEVER
	// be included in device/board ZIP exports. Export code only dumps an explicit
	// whitelist of stores; keep it that way.
	PRIVATE_STORES: ['vaults', 'secrets', 'secretRefs', 'aiUsageLog', 'aiJobs'],

	/**
	 * Every connection (Studio, Schema iframe, Vault) must call this right after
	 * opening, otherwise a version upgrade in another tab/frame blocks forever.
	 * Default behaviour: close and reload so the page reconnects at the new version.
	 */
	attachVersionHandler: function(database, onClose) {
		database.onversionchange = function() {
			database.close();
			if (onClose) onClose();
			else { console.warn('[db] upgraded elsewhere, reloading'); location.reload(); }
		};
	},

	// One shared, lazily opened connection for modules that only need simple reads/writes.
	// Reopens by itself after an upgrade elsewhere closed it.
	connect: (function () {
		let p = null;
		return function () {
			if (p) return p;
			p = new Promise(function (resolve, reject) {
				const req = indexedDB.open(window.PcbDbCore.DB_NAME, window.PcbDbCore.DB_VER);
				req.onupgradeneeded = function (e) { window.PcbDbCore.setupDatabase(e.target.result, e.target.transaction); };
				req.onsuccess = function (e) {
					const d = e.target.result;
					window.PcbDbCore.attachVersionHandler(d, function () { p = null; });
					resolve(d);
				};
				req.onerror = function () { p = null; reject(req.error); };
			});
			return p;
		};
	})(),

	setupDatabase: function(d, tx) {
		if (d.objectStoreNames.contains('projects')) d.deleteObjectStore('projects');
		if (!d.objectStoreNames.contains('devices')) d.createObjectStore('devices', {keyPath: 'id'});
		if (!d.objectStoreNames.contains('boards')) {
			const bs = d.createObjectStore('boards', {keyPath: 'id'});
			bs.createIndex('deviceId', 'deviceId', {unique: false});
		}
		if (!d.objectStoreNames.contains('components')) {
			const cs = d.createObjectStore('components', {keyPath: 'id'});
			cs.createIndex('boardId', 'boardId', {unique: false});
		}
		if (!d.objectStoreNames.contains('images')) {
			const is = d.createObjectStore('images', {keyPath: 'id'});
			is.createIndex('boardId', 'boardId', {unique: false});
		}
		if (!d.objectStoreNames.contains('overlappedImages')) {
			const os = d.createObjectStore('overlappedImages', {keyPath: 'id'});
			os.createIndex('fromImageId', 'fromImageId');
		}
		if (!d.objectStoreNames.contains('nets')) {
			d.createObjectStore('nets', {keyPath: 'id'});
		}

		const netsStore = tx.objectStore('nets');
		if (!netsStore.indexNames.contains('projectId')) {
			netsStore.createIndex('projectId', 'projectId', {unique: false});
		}

		if (!d.objectStoreNames.contains('pinDirections')) {
			d.createObjectStore('pinDirections', {keyPath: 'id'});
		}
		if (!d.objectStoreNames.contains('symbolTypes')) {
			const st = d.createObjectStore('symbolTypes', {keyPath: 'id'});
			st.createIndex('parentId', 'parentId', {unique: false});
		}
		if (!d.objectStoreNames.contains('kicadSymbols')) {
			const ks = d.createObjectStore('kicadSymbols', {keyPath: 'id'});
			ks.createIndex('library', 'library', {unique: false});
			ks.createIndex('pinCount', 'pinCount', {unique: false});
		} else {
			const ks = tx.objectStore('kicadSymbols');
			if (!ks.indexNames.contains('pinCount')) {
				ks.createIndex('pinCount', 'pinCount', {unique: false});
			}
		}
		if (!d.objectStoreNames.contains('componentTypes')) {
			const ct = d.createObjectStore('componentTypes', {keyPath: 'id'});
			ct.createIndex('symbolTypeId', 'symbolTypeId', {unique: false});
		}
		if (!d.objectStoreNames.contains('componentTypeKicadSymbols')) {
			const ck = d.createObjectStore('componentTypeKicadSymbols', {keyPath: 'id'});
			ck.createIndex('componentTypeId', 'componentTypeId', {unique: false});
			ck.createIndex('kicadSymbolId', 'kicadSymbolId', {unique: false});
		}
		if (!d.objectStoreNames.contains('componentTypePins')) {
			const cp = d.createObjectStore('componentTypePins', {keyPath: 'id'});
			cp.createIndex('componentTypeId', 'componentTypeId', {unique: false});
		}
		if (!d.objectStoreNames.contains('schemas')) {
			const ss = d.createObjectStore('schemas', {keyPath: 'id'});
			ss.createIndex('deviceId', 'deviceId', {unique: false});
			ss.createIndex('boardId', 'boardId', {unique: false});
		}
		if (!d.objectStoreNames.contains('schemaComponents')) {
			const sc = d.createObjectStore('schemaComponents', {keyPath: 'id'});
			sc.createIndex('schemaId', 'schemaId', {unique: false});
			sc.createIndex('componentId', 'componentId', {unique: false});
		}

		// ══════════════ v4 ══════════════════════════════════════════════
		// Generic key-value settings (theme, default passives, AI options...)
		if (!d.objectStoreNames.contains('settings')) {
			const s = d.createObjectStore('settings', {keyPath: 'key'});
			s.createIndex('category', 'category', {unique: false});
		}

		// ── Credential vault (generic; used by AI, sync, ZIP passphrases...) ──
		// vaults:     id, mode('passphrase'|'device'), kdf, kdfIterations, salt,
		//             verifier, verifierIv, deviceKey(CryptoKey), autoLockMinutes,
		//             keyVersion, created, lastModified
		if (!d.objectStoreNames.contains('vaults')) {
			d.createObjectStore('vaults', {keyPath: 'id'});
		}
		// secrets:    id, vaultId, label, kind, username, ciphertext, iv,
		//             keyVersion, created, lastModified, lastUsed
		if (!d.objectStoreNames.contains('secrets')) {
			const s = d.createObjectStore('secrets', {keyPath: 'id'});
			s.createIndex('vaultId', 'vaultId', {unique: false});
		}
		// secretRefs: id, secretId, consumerType, consumerId, role, created
		//             one secret per (consumerType, consumerId, role)
		if (!d.objectStoreNames.contains('secretRefs')) {
			const r = d.createObjectStore('secretRefs', {keyPath: 'id'});
			r.createIndex('secretId', 'secretId', {unique: false});
			r.createIndex('consumer', ['consumerType', 'consumerId', 'role'], {unique: true});
		}

		// ── AI subsystem ──
		if (!d.objectStoreNames.contains('aiProviders')) {
			const p = d.createObjectStore('aiProviders', {keyPath: 'id'});
			p.createIndex('adapter', 'adapter', {unique: false});
		}
		if (!d.objectStoreNames.contains('aiProfiles')) {
			const p = d.createObjectStore('aiProfiles', {keyPath: 'id'});
			p.createIndex('providerId', 'providerId', {unique: false});
		}
		if (!d.objectStoreNames.contains('aiTasks')) {
			d.createObjectStore('aiTasks', {keyPath: 'id'});
		}
		if (!d.objectStoreNames.contains('aiTaskRouting')) {
			const r = d.createObjectStore('aiTaskRouting', {keyPath: 'id'});
			r.createIndex('taskId', 'taskId', {unique: false});
			r.createIndex('profileId', 'profileId', {unique: false});
			r.createIndex('taskPriority', ['taskId', 'priority'], {unique: true});
		}
		if (!d.objectStoreNames.contains('aiUsageLog')) {
			const u = d.createObjectStore('aiUsageLog', {keyPath: 'id'});
			u.createIndex('timestamp', 'timestamp', {unique: false});
			u.createIndex('taskId', 'taskId', {unique: false});
			u.createIndex('profileId', 'profileId', {unique: false});
			u.createIndex('boardId', 'boardId', {unique: false});
			u.createIndex('componentId', 'componentId', {unique: false});
		}
		// Persistent retry queue (empty until the queue feature exists)
		if (!d.objectStoreNames.contains('aiJobs')) {
			const j = d.createObjectStore('aiJobs', {keyPath: 'id'});
			j.createIndex('status', 'status', {unique: false});
			j.createIndex('taskId', 'taskId', {unique: false});
			j.createIndex('boardId', 'boardId', {unique: false});
			j.createIndex('componentId', 'componentId', {unique: false});
			j.createIndex('statusNext', ['status', 'nextAttemptAt'], {unique: false});
		}

		// ══════════════ v5 ══════════════════════════════════════════════
		// Reference data (not user data): SMD marking code -> device name, imported from CSV by marking-db.js.
		// Never exported with devices/boards (export code only dumps an explicit whitelist of stores).
		// rows: {mk (normalised marking), pn, pk (normalised package), pkg, ty, mf, ds}
		if (!d.objectStoreNames.contains('partMarkings')) {
			const m = d.createObjectStore('partMarkings', {autoIncrement: true});
			m.createIndex('mk', 'mk', {unique: false});
		}

		// ══════════════ v6 ══════════════════════════════════════════════
		// Reference data: component packages (footprints) imported from the KiCad footprint libraries by package-db.js.
		// Linked to partMarkings by package name (aliases). Never exported with devices/boards.
		// rows: {id "Lib:Name", name, library, label, aliases[], description, tags, kind, padCount, widthMm, heightMm,
		//        pitchMm, svg2d (2D picture), model3dRef (3D model name), model3d (reserved)}
		if (!d.objectStoreNames.contains('packages')) {
			const p = d.createObjectStore('packages', {keyPath: 'id'});
			p.createIndex('alias', 'aliases', {unique: false, multiEntry: true});
			p.createIndex('name', 'name', {unique: false});
			p.createIndex('library', 'library', {unique: false});
		}
	}
};
