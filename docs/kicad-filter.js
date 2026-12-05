/*
 * Copyright (c) 2025-2026 Taras Greben
 * SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial-pcb-retrace
 * See LICENSE file for details.
 */

/*
 * kicad-filter.js - Shared KiCad symbol filter language (Studio + Schema).
 *
 *   name:dio  lib:device  ref:D  desc:zener   substring, case-insensitive; repeat a key to AND
 *   fp:SOT-23                                 package family (matches footprint filters; symbols without footprint info pass)
 *   pins:3                                    exact pin count
 *   anything else                             free text, matched against name/library/description/keywords/footprint filters
 *
 * A component's BOM description may carry a selector in a trailing bracketed segment:
 *   "SOT-23 NPN General Purpose Transistor [name:PMBT3904 pins:3]"
 * which the symbol picker uses as its default search.
 */
(function () {
	'use strict';

	function parse(text) {
		const f = { name: [], lib: [], ref: [], desc: [], fp: [], pins: null, text: [] };
		for (const term of String(text || '').toLowerCase().split(/\s+/).filter(Boolean)) {
			const m = term.match(/^(name|lib|ref|desc|fp|pins):(.*)$/);
			if (!m) { f.text.push(term); continue; }
			const key = m[1], v = m[2];
			if (key === 'pins') { if (/^\d+$/.test(v)) f.pins = parseInt(v, 10); }   // empty / invalid while typing: ignored
			else if (v) f[key].push(v);
		}
		return f;
	}

	// fp:SOT-23 -> package family match against the symbol's footprint filters ("SOT?23*" ...). Dashes, wildcards and case are
	// ignored; SOT-23-3 also matches SOT-23 and SOT. Symbols without any footprint information cannot be ruled out.
	const key = s => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
	function fpAlternatives(v) {
		const parts = String(v).split(/[-_.\s]+/).filter(Boolean), out = [key(v)];
		if (parts.length > 2) out.push(key(parts.slice(0, -1).join('')));
		if (parts.length > 1 && /^[a-z]+$/i.test(parts[0])) out.push(key(parts[0]));
		return out.filter(Boolean);
	}
	function fpMatch(sym, values) {
		const hay = key([sym.fp_filters, sym.footprint].join(' '));
		return !hay || values.every(v => fpAlternatives(v).some(a => hay.includes(a)));
	}

	// sym: a kicadSymbols record (symbol, library, reference, description, keywords, fp_filters, footprint, pinCount)
	function test(sym, f) {
		const has = (hay, needles) => needles.every(n => String(hay || '').toLowerCase().includes(n));
		if (!has(sym.symbol, f.name) || !has(sym.library, f.lib) || !has(sym.reference, f.ref) || !has(sym.description, f.desc)) return false;
		if (f.fp.length && !fpMatch(sym, f.fp)) return false;
		if (f.pins !== null && sym.pinCount !== undefined && sym.pinCount !== f.pins) return false;
		if (f.text.length) {
			const all = [sym.symbol, sym.library, sym.description || '', sym.keywords || '', sym.fp_filters || ''].join(' ').toLowerCase();
			if (!f.text.every(t => all.includes(t))) return false;
		}
		return true;
	}

	// "free text [selector]" -> { text, filter, pins }
	function fromDescription(desc) {
		const m = String(desc || '').match(/^(.*?)\s*\[([^\]]*)\]\s*$/);
		const text = m ? m[1].trim() : String(desc || '').trim();
		const filter = m ? m[2].trim() : '';
		return { text, filter, pins: filter ? parse(filter).pins : null };
	}

	window.KicadFilter = { parse, test, fromDescription };
})();
