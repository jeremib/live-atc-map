/* Callsign extraction from ATC transcripts.
 * "Delta fifteen twenty-eight, runway 4 left, cleared for takeoff" -> [{ kind: 'flight', code: 'DAL', num: '1528' }]
 * "November one two three alpha bravo" -> [{ kind: 'tail', suffix: 'N123AB', full: true }]
 * "Cessna three alpha bravo"           -> [{ kind: 'tail', suffix: '3AB' }]
 * Loaded as a plain script in the browser (window.ATCCallsigns) and importable in Node for tests.
 */
(function (root) {
  'use strict';

  // Radio telephony designator -> ICAO airline code. Multi-word names are matched before single words.
  const AIRLINES = {
    // US mainline & low-cost
    delta: 'DAL', american: 'AAL', united: 'UAL', jetblue: 'JBU', 'jet blue': 'JBU', southwest: 'SWA', 'south west': 'SWA',
    alaska: 'ASA', 'spirit wings': 'NKS', spirit: 'NKS', 'frontier flight': 'FFT', frontier: 'FFT', allegiant: 'AAY',
    'sun country': 'SCX', hawaiian: 'HAL', moxie: 'MXY', avelo: 'VXP',
    // US regionals (fly as Delta Connection, American Eagle, United Express…)
    endeavor: 'EDV', endeavour: 'EDV', brickyard: 'RPA', 'brick yard': 'RPA', skywest: 'SKW', 'sky west': 'SKW',
    envoy: 'ENY', 'blue streak': 'JIA', piedmont: 'PDT', 'air shuttle': 'ASH', lindbergh: 'GJS', horizon: 'QXE',
    wisconsin: 'AWI', commutair: 'UCA', 'commute air': 'UCA', compass: 'CPZ', 'cape air': 'KAP', cair: 'KAP',
    'silver wings': 'SIL', contour: 'VTE', 'key lime': 'LYM', ameriflight: 'AMF', 'ameri flight': 'AMF',
    // Cargo
    fedex: 'FDX', 'fed ex': 'FDX', ups: 'UPS', 'u p s': 'UPS', giant: 'GTI', connie: 'CKS', abex: 'ABX',
    'air transport': 'ATN', polar: 'PAC', 'southern air': 'SOO', 'air cargo': 'ACL', kalitta: 'CKS',
    // Business aviation
    execjet: 'EJA', 'exec jet': 'EJA', flexjet: 'LXJ', 'flex jet': 'LXJ', 'gray jet': 'GRY', 'jet edge': 'JED',
    'wheels up': 'UPJ', 'star jet': 'SJS', 'jet linx': 'JLX', 'jetlinx': 'JLX', xojet: 'XOJ', 'exo jet': 'XOJ',
    // Canada & Latin America
    'air canada': 'ACA', jazz: 'JZA', westjet: 'WJA', 'west jet': 'WJA', porter: 'POE', transat: 'TSC', flair: 'FLE',
    aeromexico: 'AMX', 'aero mexico': 'AMX', volaris: 'VOI', 'viva aerobus': 'VIV', avianca: 'AVA', copa: 'CMP',
    lan: 'LAN', 'lan chile': 'LAN', 'tam': 'TAM', 'aerolineas': 'ARG', caribbean: 'BWA', bahamas: 'BHS',
    // Europe, Middle East, Asia-Pacific
    speedbird: 'BAW', 'speed bird': 'BAW', virgin: 'VIR', lufthansa: 'DLH', airfrans: 'AFR', 'air france': 'AFR',
    klm: 'KLM', 'k l m': 'KLM', shamrock: 'EIN', iberia: 'IBE', swiss: 'SWR', austrian: 'AUA', scandinavian: 'SAS',
    iceair: 'ICE', 'ice air': 'ICE', finnair: 'FIN', 'tap': 'TAP', 'air portugal': 'TAP', alitalia: 'AZA', itarrow: 'ITY',
    'ita': 'ITY', turkish: 'THY', 'el al': 'ELY', elal: 'ELY', emirates: 'UAE', qatari: 'QTR', etihad: 'ETD',
    saudia: 'SVA', 'air india': 'AIC', 'cathay': 'CPA', 'japan air': 'JAL', japanair: 'JAL', 'all nippon': 'ANA',
    'korean air': 'KAL', asiana: 'AAR', singapore: 'SIA', eva: 'EVA', 'eva air': 'EVA', dynasty: 'CAL',
    'air china': 'CCA', 'china southern': 'CSN', 'china eastern': 'CES', philippine: 'PAL', qantas: 'QFA',
    'new zealand': 'ANZ', ryanair: 'RYR', easy: 'EZY', easyjet: 'EZY', condor: 'CFG', 'edelweiss': 'EDW',
    'sun express': 'SXS', norse: 'NBT', 'aer lingus': 'EIN', 'atlas': 'GTI', 'ethiopian': 'ETH', 'royal air maroc': 'RAM',
  };
  const ICAO_CODES = new Set(Object.values(AIRLINES));
  const AIRLINE_KEYS = Object.keys(AIRLINES).sort((a, b) => b.split(' ').length - a.split(' ').length);

  // General-aviation type words pilots use in place of "November" ("Cessna 3 alpha bravo").
  const GA_WORDS = new Set(('cessna skyhawk skylane cardinal centurion caravan citation piper cherokee archer warrior arrow ' +
    'seminole seneca saratoga malibu meridian navajo aztec comanche cub supercub husky cirrus mooney bonanza baron ' +
    'beech beechcraft kingair diamond diamondstar katana sling tecnam lear learjet gulfstream challenger falcon phenom ' +
    'pilatus helicopter robinson experimental twin jet lancair glasair columbia vision embraer hawker premier ' +
    'citationjet eclipse daher tbm').split(' '));

  const PHONETIC = {
    alpha: 'A', alfa: 'A', bravo: 'B', charlie: 'C', delta: 'D', echo: 'E', foxtrot: 'F', fox: 'F', golf: 'G',
    hotel: 'H', india: 'I', juliet: 'J', juliett: 'J', kilo: 'K', lima: 'L', mike: 'M', november: 'N', oscar: 'O',
    papa: 'P', quebec: 'Q', romeo: 'R', sierra: 'S', tango: 'T', uniform: 'U', victor: 'V', whiskey: 'W', whisky: 'W',
    xray: 'X', yankee: 'Y', zulu: 'Z',
  };
  const DIGIT = {
    zero: '0', oh: '0', one: '1', two: '2', three: '3', tree: '3', four: '4', fower: '4', five: '5', fife: '5',
    six: '6', seven: '7', eight: '8', nine: '9', niner: '9',
  };
  const TEEN = {
    ten: '10', eleven: '11', twelve: '12', thirteen: '13', fourteen: '14', fifteen: '15', sixteen: '16',
    seventeen: '17', eighteen: '18', nineteen: '19',
  };
  const TENS = { twenty: '2', thirty: '3', forty: '4', fourty: '4', fifty: '5', sixty: '6', seventy: '7', eighty: '8', ninety: '9' };

  // Words that precede numbers in ATC speech but are never a callsign ("runway 13", "speed 150").
  const NOT_CALLSIGN = new Set(('runway runways heading speed maintain climb descend contact squawk wind altimeter at to and ' +
    'for the a an out miles mile knots degrees left right turn reduce increase flight level traffic expect cleared via taxi ' +
    'hold short frequency point decimal approach departure tower ground center clearance information is are was of on ' +
    'gate ramp spot position number about over feet thousand hundred by your you we me with from in after behind follow ' +
    'altitude visibility ceiling time zulu').split(' '));
  const isWord = (w) => /^[a-z]{3,}$/.test(w) && !(w in DIGIT) && !(w in TEEN) && !(w in TENS) && !(w in PHONETIC) &&
    !NOT_CALLSIGN.has(w) && !GA_WORDS.has(w) && w !== 'hundred' && w !== 'thousand' && w !== 'november';

  function tokenize(text) {
    return String(text)
      .toLowerCase()
      .replace(/x-ray/g, 'xray')
      .replace(/king air/g, 'kingair')
      .replace(/[.,;:?!]/g, ' , ')
      .replace(/[^a-z0-9,\s-]/g, ' ')
      .replace(/-/g, ' ')
      .split(/\s+/)
      .filter(Boolean);
  }

  // Reads spoken digits starting at t[i]: "1528", "one five two eight", "fifteen twenty eight", "four hundred twelve".
  function readNumber(t, i) {
    let out = '';
    let j = i;
    while (j < t.length) {
      const w = t[j];
      const nx = t[j + 1];
      if (/^\d+$/.test(w)) { out += w; j++; continue; }
      if (w === 'oh' && !out) break; // "oh" only counts inside a number
      if (w in DIGIT) { out += DIGIT[w]; j++; continue; }
      if (w in TEEN) { out += TEEN[w]; j++; continue; }
      if (w in TENS) {
        if (nx in DIGIT && DIGIT[nx] !== '0') { out += TENS[w] + DIGIT[nx]; j += 2; } else { out += TENS[w] + '0'; j++; }
        continue;
      }
      if ((w === 'hundred' || w === 'thousand') && out) {
        const zeros = w === 'hundred' ? 2 : 3;
        const rest = readNumber(t, j + 1);
        if (rest && rest.digits.length <= zeros) { out += rest.digits.padStart(zeros, '0'); j = rest.next; } else { out += '0'.repeat(zeros); j++; }
        continue;
      }
      break;
    }
    return out ? { digits: out, next: j } : null;
  }

  // Reads a tail-number style sequence of digits and phonetic letters, e.g. "one two three alpha bravo".
  function readTail(t, i, max = 6) {
    let s = '';
    let j = i;
    while (j < t.length && s.length < max) {
      const w = t[j];
      if (w in PHONETIC) { s += PHONETIC[w]; j++; continue; }
      if (/^\d+[a-z]{0,2}$/.test(w)) { s += w.toUpperCase(); j++; continue; }
      const n = readNumber(t, j);
      if (n) { s += n.digits; j = n.next; continue; }
      break;
    }
    return s ? { seq: s, next: j } : null;
  }

  function matchAirline(t, i) {
    for (const key of AIRLINE_KEYS) {
      const parts = key.split(' ');
      if (parts.every((p, k) => t[i + k] === p)) return { code: AIRLINES[key], next: i + parts.length };
    }
    return null;
  }

  function extract(text) {
    const found = [];
    const seen = new Set();
    const add = (c) => {
      const key = c.kind === 'flight' ? c.code + c.num + c.suffix : c.kind === 'tail' ? c.suffix : c.kind + c.num;
      if (!seen.has(key)) { seen.add(key); found.push(c); }
    };

    // Already-written callsigns: "DAL1528", "N123AB".
    for (const m of String(text).matchAll(/\b([A-Z]{3})\s?(\d{1,4})([A-Z]{0,2})\b/g)) {
      if (ICAO_CODES.has(m[1])) add({ kind: 'flight', code: m[1], num: m[2], suffix: m[3], spoken: m[0] });
    }
    for (const m of String(text).matchAll(/\bN-?(\d[0-9A-Z]{0,4})\b/g)) add({ kind: 'tail', suffix: 'N' + m[1], full: true, spoken: m[0] });

    const t = tokenize(text);
    for (let i = 0; i < t.length; i++) {
      // Number before the airline, as in readbacks: "…, 2847 Delta"
      const lead = /^\d|^[a-z]/.test(t[i]) && !(t[i] in PHONETIC) ? readNumber(t, i) : null;
      if (lead && lead.digits.length >= 3 && lead.digits.length <= 4) {
        const after = matchAirline(t, lead.next);
        if (after) {
          add({ kind: 'flight', code: after.code, num: String(Number(lead.digits)), suffix: '', spoken: t.slice(i, after.next).join(' ') });
          i = after.next - 1;
          continue;
        }
      }

      const airline = matchAirline(t, i);
      if (airline) {
        const n = readNumber(t, airline.next);
        if (n && n.digits.length <= 4 && !/^0+$/.test(n.digits)) {
          let suffix = '';
          let j = n.next;
          while (suffix.length < 2 && t[j] in PHONETIC && t[j] !== 'delta') { suffix += PHONETIC[t[j]]; j++; }
          add({ kind: 'flight', code: airline.code, num: String(Number(n.digits)), suffix, spoken: t.slice(i, j).join(' ') });
          i = j - 1;
          continue;
        }
      }
      if (t[i] === 'november' || t[i] === 'n') {
        const r = readTail(t, i + 1, 5);
        if (r && /^\d/.test(r.seq) && r.seq.length >= 2) {
          add({ kind: 'tail', suffix: 'N' + r.seq, full: true, spoken: t.slice(i, r.next).join(' ') });
          i = r.next - 1;
          continue;
        }
      }
      if (GA_WORDS.has(t[i])) {
        const r = readTail(t, i + 1, 5);
        if (r && (r.seq.length >= 3 || (r.seq.length >= 2 && /[A-Z]/.test(r.seq)))) {
          add({ kind: 'tail', suffix: r.seq, full: false, spoken: t.slice(i, r.next).join(' ') });
          i = r.next - 1;
          continue;
        }
      }
      // Unknown airline name + flight number ("Market 234"): matched only if exactly one aircraft has that number.
      if (isWord(t[i])) {
        const n = readNumber(t, i + 1);
        if (n && n.digits.length >= 2 && n.digits.length <= 4 && !/^0/.test(n.digits)) {
          add({ kind: 'num', num: n.digits, name: t[i], spoken: t.slice(i, n.next).join(' ') });
          i = n.next - 1;
          continue;
        }
      }
      // Bare number ("150, here you go, 234"): matched only against callsigns recently heard on the same feed.
      if (lead && lead.digits.length >= 2 && lead.digits.length <= 4 && !/^0/.test(lead.digits)) {
        add({ kind: 'bare', num: lead.digits, spoken: t.slice(i, lead.next).join(' ') });
        i = lead.next - 1;
      }
    }
    return found;
  }

  // Finds the aircraft (from the live traffic list) that a callsign refers to. Nearest wins on ties.
  // `recent` is a Set of aircraft hex ids heard on the same feed lately, used for bare-number readbacks.
  function match(cands, aircraft, recent = new Set()) {
    const out = [];
    const norm = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    const flightNum = (a) => (/^[A-Z]{3}0*(\d{1,4})[A-Z]{0,2}$/.exec(norm(a.flight)) || [])[1];
    for (const c of cands) {
      let hits = [];
      if (c.kind === 'num') {
        hits = aircraft.filter((a) => flightNum(a) === c.num);
        if (hits.length !== 1) hits = [];
      } else if (c.kind === 'bare') {
        hits = aircraft.filter((a) => recent.has(a.hex) && (flightNum(a) === c.num || norm(a.reg).endsWith(c.num)));
      } else if (c.kind === 'flight') {
        hits = aircraft.filter((a) => {
          const m = /^([A-Z]{3})0*(\d{1,4})([A-Z]{0,2})$/.exec(norm(a.flight));
          return m && m[1] === c.code && m[2] === c.num && (!c.suffix || !m[3] || m[3] === c.suffix);
        });
      } else {
        const s = norm(c.suffix);
        hits = aircraft.filter((a) => {
          const reg = norm(a.reg);
          const fl = norm(a.flight);
          return c.full ? reg === s || fl === s : (reg.endsWith(s) || fl.endsWith(s)) && s.length >= 2;
        });
      }
      hits.sort((x, y) => (x.dist ?? 0) - (y.dist ?? 0));
      out.push({ cand: c, aircraft: hits[0] || null });
    }
    return out;
  }

  // Display form: "DAL1528" / "N123AB" / "…3AB"
  const label = (c) =>
    c.kind === 'flight' ? c.code + c.num + c.suffix : c.kind === 'tail' ? (c.full ? c.suffix : '…' + c.suffix) : c.num;

  root.ATCCallsigns = { extract, match, label, AIRLINES };
})(typeof window !== 'undefined' ? window : globalThis);
