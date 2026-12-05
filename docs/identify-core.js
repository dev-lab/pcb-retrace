/*
 * Copyright (c) 2025-2026 Taras Greben
 * SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial-pcb-retrace
 * See LICENSE file for details.
 */

/*
 * identify-core.js - Logic for "Identify component with AI" (no UI, no network).
 *   - which images show the component and where (via stitch homographies)
 *   - crop windows (physical size kept consistent across images of different resolution)
 *   - prompt + JSON schema, result normalisation
 *   - deterministic KiCad selector + description composition
 *
 * Homography convention (as in studio.js): H maps SOURCE-image pixels -> TARGET-image pixels.
 * The model never writes the KiCad filter (it would invent symbol names): it returns structured
 * fields and buildKicadFilter() derives the selector, using only keys the symbol picker supports
 * (lib: name: ref: desc:).
 */
(function () {
	'use strict';

	const PROMPT_VERSION = 'component-id/6';
	const DEFAULT_FRAC = 0.06;          // default crop side = 6% of the source image's longer side
	const IDENT = [1, 0, 0, 0, 1, 0, 0, 0, 1];
	const TYPES = ['resistor', 'capacitor', 'inductor', 'diode', 'zener', 'led', 'transistor', 'mosfet', 'ic', 'connector',
		'crystal', 'fuse', 'switch', 'potentiometer', 'ferrite_bead', 'varistor', 'transformer', 'relay', 'other'];

	const SCHEMA = {
		type: 'object',
		properties: {
			analysis: { type: 'string', description: 'Think first, in 2-6 sentences: what you see (body, number of leads, package), then each marking read character by character with the plausible alternative readings for easily confused characters, then what that suggests.' },
			type: { type: 'string', enum: TYPES, description: 'Component category' },
			value: { type: 'string', description: 'The BOM value. PASSIVE parts: electrical value in compact notation (10k, 4k7, 100nF, 22uF/16V, 4.7uH). Transistors, diodes, ICs, regulators, connectors and other named parts: the device type name (BC547, 1N4148, LM358, PMBT3904), only if it is printed on the part or you are certain. Empty string otherwise (use candidates).' },

			package: { type: 'string', description: 'ONLY the package name, normalised: 0603, SOT-23, SOT-323, SOIC-8, DIP-8, TO-92, axial, radial ... Empty string if unsure.' },
			markings: { type: 'string', description: 'ONLY text, codes or colour bands printed on the component body itself, exactly as seen, e.g. "W1M" or "103". Empty string if nothing is legible. Never the reference designator, never silkscreen text from the board, never a sentence.' },
			description: { type: 'string', description: 'Only extra properties that are NOT in another field, for example "NPN, 40V", "N-channel", "Schottky 30V". Never mention the package, the marking, the part name, the reference designator or the component type here, and never write a generic text such as "SOT-23 transistor" (the program composes that from the other fields). Empty string if there is nothing extra.' },
			candidates: { type: 'array', description: 'Most likely devices when the marking is legible but the device is not certain (typical for short SMD codes), best first, at most 3. Empty if value already holds a certain device name or nothing is plausible.',
				items: { type: 'object', properties: { part_number: { type: 'string' }, confidence: { type: 'number' }, basis: { type: 'string', description: 'Why, for example: SMD code 12W on SOT-23 is listed for this device' } }, required: ['part_number', 'confidence'] } },
			polarized: { type: 'boolean', description: 'true if the part has polarity (electrolytic/tantalum capacitor, diode, LED ...).' },
			pin_count: { type: 'integer', description: 'Number of pins/leads, if known.' },
			confidence: { type: 'number', description: '0..1, for the overall identification' },
			crop_ok: { type: 'boolean', description: 'false if the component is cut off, off-centre or too small to read.' },
			suggested_bbox: { type: 'object', description: 'Only when crop_ok is false: tight box around the component as fractions (0..1) of image 1.',
				properties: { x: { type: 'number' }, y: { type: 'number' }, w: { type: 'number' }, h: { type: 'number' } }, required: ['x', 'y', 'w', 'h'] },
			notes: { type: 'string', description: 'Anything the user should double-check.' },
		},
		required: ['analysis', 'type', 'value', 'confidence', 'crop_ok'],
	};

	const SYSTEM_PROMPT = [
		'You are an expert electronics technician identifying ONE component on a printed circuit board from cropped photographs.',
		'All images show the SAME component, which is at the centre of each image, photographed from the same side of the board at different zoom levels. Use all of them together.',
		'The reference designator (for example Q2) is given only so you know which part is meant. It is printed on the board, not on the component. Ignore all text on the board around the component (silkscreen labels, reference designators, pin numbers): never put it into "markings", "value" or "description".',
		'"markings" is ONLY text, a code or colour bands printed on the component body itself. If the body shows nothing legible, return an empty string. It is a data field, never a sentence: put explanations into "analysis" or "notes".',
		'First fill "analysis": describe what you see (body, number of leads, package size), then read every marking character by character. Say which alternative readings are plausible for easily confused characters (0/O, 1/I/l, 5/S, 8/B, 2/Z, 6/G, W/M/N). Only after that decide.',
		'Read printed markings exactly (part numbers, SMD codes, colour bands). Decode SMD codes where the convention is standard (a resistor marked 103 is 10k, 4R7 is 4.7 ohm, 472 is 4.7k).',
		'Keep what you READ apart from what you INFER. For transistors, diodes, ICs and other named parts "value" is a device name that is printed on the part or that you are certain about. When a marking is legible but the device is not certain (typical for SMD transistors, diodes and small ICs marked with a short code), list the most likely devices in "candidates", best first, each with a confidence and the basis (for example: SMD code 12W on SOT-23 is listed for this device), and leave "value" empty. Never present an inferred device as a reading.',
		'Put every code you read into "markings", exactly as printed (separate lines with a space). A local database of marking codes is checked against it afterwards, so a precise reading matters more than a guess. If the user message lists database matches, use one only when the printed marking and the package in the images agree with it.',
		'Use compact engineering notation for values (10k, 4k7, 100nF, 22uF/16V, 4.7uH).',
		'For passive parts "value" is the electrical value.',
		'Keep the fields separate and normalised: "package" is only the package name, "markings" only what is printed, "value" only the value or device name. Never repeat any of them in "description", and never write a generic description derived from the other fields: "description" holds only extra properties (for example "NPN, 40V") or an empty string.',
		'If the component is cut off, off-centre or too small to read, set crop_ok to false and give suggested_bbox as fractions (0..1) of image 1: x,y is the top-left corner, w,h the size of a tight box around the component.',
		'Respond with the JSON object only, with "analysis" as its first field.',
	].join('\n');

	// ── geometry ───────────────────────────────────────────────────────
	function project(h, x, y) {
		if (!h || h.length < 9) return null;
		const z = h[6] * x + h[7] * y + h[8];
		if (Math.abs(z) < 1e-4) return null;
		return { x: (h[0] * x + h[1] * y + h[2]) / z, y: (h[3] * x + h[4] * y + h[5]) / z };
	}
	function invert3(m) {
		if (!m || m.length !== 9) return null;
		const det = m[0] * (m[4] * m[8] - m[7] * m[5]) - m[1] * (m[3] * m[8] - m[5] * m[6]) + m[2] * (m[3] * m[7] - m[4] * m[6]);
		if (Math.abs(det) < 1e-10) return null;
		const d = 1 / det;
		return [(m[4] * m[8] - m[5] * m[7]) * d, (m[2] * m[7] - m[1] * m[8]) * d, (m[1] * m[5] - m[2] * m[4]) * d,
			(m[5] * m[6] - m[3] * m[8]) * d, (m[0] * m[8] - m[2] * m[6]) * d, (m[2] * m[3] - m[0] * m[5]) * d,
			(m[3] * m[7] - m[4] * m[6]) * d, (m[1] * m[6] - m[0] * m[7]) * d, (m[0] * m[4] - m[1] * m[3]) * d];
	}
	// Pixels in the target image per source pixel, measured around (x,y).
	function localScale(h, x, y, d = 10) {
		const p0 = project(h, x, y), px = project(h, x + d, y), py = project(h, x, y + d);
		if (!p0 || !px || !py) return null;
		const s = (Math.hypot(px.x - p0.x, px.y - p0.y) + Math.hypot(py.x - p0.x, py.y - p0.y)) / (2 * d);
		return isFinite(s) && s > 0 ? s : null;
	}
	const isMirrored = h => h[0] * h[4] - h[1] * h[3] < 0;

	// Which images show the component, and where. Source image first, then same-side images
	// (highest resolution first), then the other side. Same-side images start selected.
	function buildCandidates({ srcId, x, y, images, paths, dims, backIds }) {
		const back = backIds || new Set();
		const srcBack = back.has(srcId);
		const nameOf = id => (images.find(i => i.id === id) || {}).name || id;
		const mk = (id, H, pt, scale, isSource, mirrored) => {
			const d = dims[id] || { w: 0, h: 0 };
			const sameSide = !mirrored && back.has(id) === srcBack;
			return { imgId: id, name: nameOf(id), H, pt, scale, isSource, mirrored, w: d.w, h: d.h,
				sameSide, selected: sameSide, zoom: 1, pan: { x: 0, y: 0 } };
		};
		const cards = [mk(srcId, IDENT, { x, y }, 1, true, false)];
		for (const p of paths || []) {
			const pt = project(p.H, x, y);
			const d = dims[p.id];
			if (!pt || !isFinite(pt.x) || !isFinite(pt.y)) continue;
			if (d && (pt.x < 0 || pt.y < 0 || pt.x > d.w || pt.y > d.h)) continue;   // component not visible in that image
			const scale = localScale(p.H, x, y);
			if (!scale) continue;
			cards.push(mk(p.id, p.H, pt, scale, false, isMirrored(p.H)));
		}
		const [first, ...rest] = cards;
		rest.sort((a, b) => (b.sameSide - a.sameSide) || (b.w * b.h - a.w * a.h));
		return [first, ...rest];
	}

	// Square crop window (in the card's own pixels). The same physical area is shown in every
	// image: areaSrc is in SOURCE pixels and is converted with the local scale of the homography.
	function windowFor(card, center, areaSrc) {
		const c = card.isSource ? center : project(card.H, center.x, center.y);
		if (!c) return null;
		return { cx: c.x + card.pan.x, cy: c.y + card.pan.y, side: (areaSrc * card.scale) / card.zoom };
	}

	// Model said crop_ok=false and gave a bbox (fractions of image 1 = first selected card).
	// Returns the new { center (source px), areaSrc } or null.
	function applyBbox(card1, center, areaSrc, bbox) {
		const win = windowFor(card1, center, areaSrc);
		if (!win || !bbox) return null;
		const cx1 = win.cx - win.side / 2 + (bbox.x + bbox.w / 2) * win.side;
		const cy1 = win.cy - win.side / 2 + (bbox.y + bbox.h / 2) * win.side;
		let side1 = Math.max(bbox.w, bbox.h) * win.side * 1.25;
		side1 = Math.min(win.side * 1.5, Math.max(win.side * 0.15, side1));
		let nc;
		if (card1.isSource) nc = { x: cx1, y: cy1 };
		else {
			const inv = invert3(card1.H);
			nc = inv && project(inv, cx1, cy1);
			if (!nc) return null;
		}
		return { center: nc, areaSrc: side1 / card1.scale };
	}

	// Draw the window into a size x size 2D context. Parts outside the image stay grey.
	function drawCrop(ctx, bmp, win, size) {
		ctx.fillStyle = '#808080';
		ctx.fillRect(0, 0, size, size);
		ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
		const sx = win.cx - win.side / 2, sy = win.cy - win.side / 2;
		const x0 = Math.max(0, sx), y0 = Math.max(0, sy);
		const x1 = Math.min(bmp.width, sx + win.side), y1 = Math.min(bmp.height, sy + win.side);
		if (x1 <= x0 || y1 <= y0) return false;
		const k = size / win.side;
		ctx.drawImage(bmp, x0, y0, x1 - x0, y1 - y0, (x0 - sx) * k, (y0 - sy) * k, (x1 - x0) * k, (y1 - y0) * k);
		return true;
	}
	// Small components are a few hundred source pixels: enlarge them (smoothly) to at least 512 px, because vision
	// models read fine print much better from larger images. Cap at 1280 px.
	const exportSize = win => Math.max(512, Math.min(1280, Math.round(win.side)));
	let canvasFactory = size => { const c = document.createElement('canvas'); c.width = c.height = size; return c; };
	const setCanvasFactory = f => { canvasFactory = f; };
	function cropToBlob(bmp, win) {
		const size = exportSize(win);
		const c = canvasFactory(size);
		drawCrop(c.getContext('2d'), bmp, win, size);
		return new Promise((res, rej) => c.toBlob(b => (b ? res(b) : rej(new Error('Could not encode the crop'))), 'image/jpeg', 0.92));
	}

	// ── prompt ─────────────────────────────────────────────────────────
	const cleanRef = s => String(s || '').replace(/[^A-Za-z0-9_.\-]/g, '').slice(0, 24);
	const cleanHint = s => String(s || '').replace(/\s+/g, ' ').trim().slice(0, 300);

	// crops: [{ name, blob }]  -> provider-neutral parts for AI.run
	function buildParts({ ref, hint, crops, dbHints }) {
		const r = cleanRef(ref), hnt = cleanHint(hint);
		const intro = `Reference designator: ${r || 'unknown'}.` + (hnt ? ` User hint: ${hnt}` : '') +
			` ${crops.length} image${crops.length === 1 ? '' : 's'} follow${crops.length === 1 ? 's' : ''}.`;
		const parts = [{ type: 'text', text: intro }];
		if (dbHints && dbHints.length) {
			const list = dbHints.slice(0, 8).map(x => tok(x.partNumber) + (x.package ? ' (' + String(x.package).replace(/[\r\n]+/g, ' ').slice(0, 20) + ')' : '')).join(', ');
			parts.push({ type: 'text', text: `A marking database lists these devices for the code read earlier: ${list}. They are suggestions only.` });
		}
		crops.forEach((c, i) => {
			parts.push({ type: 'text', text: `Image ${i + 1} (${String(c.name).replace(/[\r\n]+/g, ' ').slice(0, 60)}):` });
			parts.push({ type: 'image', blob: c.blob, mime: 'image/jpeg' });
		});
		return parts;
	}
	// Exactly what will be sent, as text (images replaced by a marker) - shown in the review step.
	function promptPreview(parts) {
		let n = 0;
		return 'SYSTEM:\n' + SYSTEM_PROMPT + '\n\nUSER:\n' + parts.map(p => (p.type === 'text' ? p.text : `[image ${++n}: JPEG crop]`)).join('\n') +
			'\n\nREQUIRED JSON SCHEMA:\n' + JSON.stringify(SCHEMA, null, 1);
	}

	// ── result handling ────────────────────────────────────────────────
	const conf01 = v => {
		let c = Number(v);
		if (!isFinite(c) || c < 0) return 0;
		if (c > 1) return c <= 100 ? c / 100 : 1;
		return c;
	};

	// A marking is a short code. Drop the reference designator and anything that reads like prose.
	function cleanMarkings(v, ref) {
		let s = typeof v === 'string' || typeof v === 'number' ? String(v).replace(/\s+/g, ' ').trim() : '';
		const r = cleanRef(ref).toUpperCase();
		if (r) s = s.split(' ').filter(w => w.replace(/[^A-Za-z0-9]/g, '').toUpperCase() !== r).join(' ').trim();
		if (/\b[a-z]{4,}\b/.test(s) || s.length > 40 || s.split(' ').length > 6) return '';   // lowercase words = a sentence, not a code
		return s;
	}

	function normalizeResult(raw, ref) {
		const o = raw && typeof raw === 'object' ? raw : {};
		const str = (v, max) => {
			if (Array.isArray(v)) v = v.filter(x => typeof x === 'string' || typeof x === 'number').join(' ');   // weaker models return lists
			return (typeof v === 'string' || typeof v === 'number') ? String(v).replace(/[<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, max) : '';
		};
		let type = str(o.type, 30).toLowerCase().replace(/[\s-]+/g, '_');
		if (!TYPES.includes(type)) type = 'other';
		let value = str(o.value, 40).replace(/^["'`]+|["'`]+$/g, '');
		if (/^(n\/?a|unknown|none|unreadable|not (?:readable|visible|determinable)|\?+|-+)$/i.test(value)) value = '';
		let bbox = null;
		const b = o.suggested_bbox;
		const bn = b && ['x', 'y', 'w', 'h'].map(k => Number(b[k]));
		if (bn && bn.every(v => isFinite(v))) {
			const [bx, by, bw, bh] = bn;
			const w = Math.min(1, Math.max(0, bw)), h = Math.min(1, Math.max(0, bh));
			if (w >= 0.02 && h >= 0.02) bbox = { x: Math.min(1 - w, Math.max(0, bx)), y: Math.min(1 - h, Math.max(0, by)), w, h };
		}
		const pinN = Number(o.pin_count);
		const pins = Number.isInteger(pinN) && pinN >= 1 && pinN <= 1000 ? pinN : null;
		const seen = new Set(), candidates = [];   // inferred devices, best first (never treated as a reading)
		for (const c of Array.isArray(o.candidates) ? o.candidates : []) {
			if (!c || typeof c !== 'object') continue;
			const pn = str(c.part_number, 40).replace(/[^A-Za-z0-9_.+\-\/]/g, '');
			if (!pn || seen.has(pn.toLowerCase())) continue;
			seen.add(pn.toLowerCase());
			candidates.push({ partNumber: pn, confidence: conf01(c.confidence), basis: str(c.basis, 160) });
			if (candidates.length >= 5) break;
		}
		return { analysis: str(o.analysis, 2000), type, value, partNumber: str(o.part_number, 40), package: str(o.package, 30), markings: cleanMarkings(o.markings, ref),
			description: str(o.description, 160), candidates, polarized: typeof o.polarized === 'boolean' ? o.polarized : null, pinCount: pins,
			confidence: conf01(o.confidence), cropOk: !(o.crop_ok === false || String(o.crop_ok).toLowerCase() === 'false'), suggestedBbox: bbox, notes: str(o.notes, 300) };
	}

	// Removes the reference designator (e.g. "Q7") that models like to echo into the description.
	function stripRef(desc, ref) {
		const r = cleanRef(ref);
		let s = String(desc || '');
		if (r) s = s.replace(new RegExp('(^|[^A-Za-z0-9])' + r.replace(/[.*+?^${}()|[\]\\\-]/g, '\\$&') + '(?![A-Za-z0-9])', 'gi'), '$1');
		return s.replace(/\(\s*\)/g, ' ').replace(/\s{2,}/g, ' ').replace(/\s+([,.;:])/g, '$1').replace(/^[\s,.;:\-–]+|[\s,.;:\-–]+$/g, '').trim();
	}

	// Package names are kept in their own field: remove them from free text (models and databases like to repeat them).
	const PKG_RX = /\b(?:SOT|SC|SOD|SOIC|SSOP|TSSOP|MSOP|VSSOP|QFN|DFN|TQFP|LQFP|QFP|BGA|DIP|PDIP|TO|DO|SMA|SMB|SMC|SOP|LGA|WLCSP|MELF)[-\s]?\d+[A-Z]*(?:-\d+[A-Z]*)?(?![A-Za-z0-9])|\b(?:0201|0402|0603|0805|1005|1206|1210|1608|2012|3216|2512)\b/gi;
	function stripPackages(desc) {
		return String(desc || '').replace(PKG_RX, ' ').replace(/\(\s*\)/g, ' ').replace(/\s{2,}/g, ' ').replace(/\s+([,.;:])/g, '$1').replace(/^[\s,.;:\-–]+|[\s,.;:\-–]+$/g, '').trim();
	}
	const cleanDescription = (desc, ref) => stripPackages(stripRef(desc, ref));
	const TYPE_LABEL = { mosfet: 'MOSFET', ic: 'IC', led: 'LED', ferrite_bead: 'ferrite bead', other: '' };
	const typeLabel = t => (t in TYPE_LABEL ? TYPE_LABEL[t] : String(t || '').replace(/_/g, ' '));

	// Parts whose NAME is what identifies them: it goes into the BOM Value (and so onto the schematic),
	// while passives keep their electrical value there (10k, 100nF, 4.7uH ...).
	const NAMED_TYPES = ['transistor', 'mosfet', 'ic', 'diode', 'zener', 'led', 'connector', 'switch', 'relay', 'transformer', 'other'];
	const suggestedValue = r => (NAMED_TYPES.includes(r.type) ? (r.partNumber || r.value || '') : (r.value || ''));

	// Selector for the KiCad symbol picker. Only emits keys the picker understands
	// (lib: name: ref: pins:); never invented symbol names. pins: is added where the pin count
	// is informative (not for 2-pin passives, and not for connectors, whose name already encodes it).
	const tok = s => String(s || '').replace(/[^A-Za-z0-9_.+\-]/g, '');
	const PIN_TYPES = ['transistor', 'mosfet', 'ic', 'switch', 'relay', 'transformer', 'potentiometer', 'other'];
	function buildKicadFilter(r) {
		const f = baseFilter(r);
		return f && PIN_TYPES.includes(r.type) && Number.isInteger(r.pinCount) && r.pinCount >= 1 && r.pinCount < 1000 ? `${f} pins:${r.pinCount}` : f;
	}
	function baseFilter(r) {
		const pn = tok(r.partNumber);
		const ident = pn || tok(r.value);   // identified: a part name will be in the BOM Value
		const fp = r.package ? ' fp:' + tok(r.package) : '';   // package (matched against the symbols' footprint filters)
		switch (r.type) {
			case 'resistor': return 'lib:device ref:R';
			case 'potentiometer': return 'lib:device name:R_Potentiometer';
			case 'capacitor': return r.polarized ? 'lib:device name:C_Polarized' : 'lib:device ref:C';
			case 'inductor': return 'lib:device ref:L';
			case 'ferrite_bead': return 'lib:device name:FerriteBead';
			case 'diode': return 'lib:device ref:D';
			case 'zener': return 'lib:device name:D_Zener';
			case 'led': return 'lib:device ref:D name:LED';
			// A name criterion only helps while the part is NOT identified. Once the Value holds the part name, the
			// Value is matched against symbol names by the normal resolve logic, so no selector is written.
			case 'transistor': return ident ? '' : 'lib:device ref:Q' + fp;
			case 'mosfet': return ident ? '' : 'lib:device ref:Q name:MOS' + fp;
			case 'ic': return ident ? '' : 'ref:U' + fp;
			case 'connector': return r.pinCount && r.pinCount < 100 ? `lib:connector name:Conn_01x${String(r.pinCount).padStart(2, '0')}` : 'lib:connector';
			case 'crystal': return 'lib:device name:Crystal';
			case 'fuse': return 'lib:device name:Fuse';
			case 'varistor': return 'lib:device name:Varistor';
			case 'transformer': return 'lib:device name:Transformer';
			case 'switch': return 'lib:switch';
			case 'relay': return 'lib:relay';
			default: return ident ? '' : '';
		}
	}
	// BOM description convention: free text first, selector in a trailing [ ... ] segment.
	// BOM description convention: free text, then "(package marking)", then the selector in a trailing [ ... ] segment.
	// e.g. "NPN transistor | GP, 75V, 800mA (SOT-23 7CW) [lib:device ref:Q pins:3]"
	function composeDescription(r, filter) {
		const key = s => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
		const has = (hay, needle) => !!key(needle) && key(hay).includes(key(needle));
		const hasWord = (hay, w) => !!w && new RegExp('(^|[^A-Za-z0-9])' + w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '([^A-Za-z0-9]|$)', 'i').test(hay);
		const clean = s => String(s || '').replace(/[\[\]()]/g, '').replace(/\s+/g, ' ').trim();
		const desc = clean(r.description), pkg = clean(r.package), mk = clean(r.marking), tl = clean(r.typeLabel);
		const text = [desc, tl && !hasWord(desc, tl) ? tl : ''].filter(Boolean).join(' ');
		const tag = [pkg && !has(text, pkg) ? pkg : '', mk].filter(Boolean).join(' ');
		return [text, tag ? `(${tag})` : '', filter ? `[${filter}]` : ''].filter(Boolean).join(' ');
	}
	function parseSelector(desc) {
		const m = String(desc || '').match(/^(.*?)\s*\[([^\]]*)\]\s*$/);
		return m ? { text: m[1].trim(), filter: m[2].trim() } : { text: String(desc || '').trim(), filter: '' };
	}

	window.IdentifyCore = { PROMPT_VERSION, DEFAULT_FRAC, TYPES, SCHEMA, SYSTEM_PROMPT, IDENT,
		project, invert3, localScale, isMirrored, buildCandidates, windowFor, applyBbox, drawCrop, exportSize, cropToBlob, setCanvasFactory,
		buildParts, promptPreview, normalizeResult, stripRef, buildKicadFilter, composeDescription, stripPackages, cleanDescription, typeLabel, parseSelector, suggestedValue, NAMED_TYPES, PIN_TYPES };
})();
