// Airport + runway data from OurAirports (public domain), downloaded once into data/.
import { readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';

const SOURCES = {
  'airports.csv': 'https://davidmegginson.github.io/ourairports-data/airports.csv',
  'runways.csv': 'https://davidmegginson.github.io/ourairports-data/runways.csv',
};

const KEEP_TYPES = new Set(['large_airport', 'medium_airport', 'small_airport']);
const TYPE_WEIGHT = { large_airport: 3, medium_airport: 2, small_airport: 1 };

function parseCSV(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else quoted = false;
      } else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else if (c !== '\r') field += c;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  return rows;
}

function toObjects(rows) {
  const [header, ...body] = rows;
  return body.map((r) => Object.fromEntries(header.map((h, i) => [h, r[i] ?? ''])));
}

async function ensureFile(dataDir, name) {
  const file = path.join(dataDir, name);
  if (existsSync(file)) return file;
  console.log(`Downloading ${name} from OurAirports…`);
  const res = await fetch(SOURCES[name]);
  if (!res.ok) throw new Error(`Failed to download ${name}: HTTP ${res.status}`);
  await writeFile(file, await res.text());
  return file;
}

const num = (v) => (v === '' || v == null ? null : Number(v));

export async function loadAirportData(dataDir) {
  const airportsFile = await ensureFile(dataDir, 'airports.csv');
  const runwaysFile = await ensureFile(dataDir, 'runways.csv');

  const airports = [];
  const byIdent = new Map();
  for (const a of toObjects(parseCSV(await readFile(airportsFile, 'utf8')))) {
    if (!KEEP_TYPES.has(a.type)) continue;
    const ap = {
      ident: a.ident.toUpperCase(),
      icao: (a.icao_code || a.gps_code || '').toUpperCase(),
      iata: a.iata_code.toUpperCase(),
      type: a.type,
      name: a.name,
      city: a.municipality,
      country: a.iso_country,
      region: a.iso_region,
      lat: Number(a.latitude_deg),
      lon: Number(a.longitude_deg),
      elev: num(a.elevation_ft),
    };
    ap._name = ap.name.toUpperCase();
    ap._city = ap.city.toUpperCase();
    airports.push(ap);
    byIdent.set(ap.ident, ap);
    if (ap.icao && !byIdent.has(ap.icao)) byIdent.set(ap.icao, ap);
  }

  const runways = new Map();
  for (const r of toObjects(parseCSV(await readFile(runwaysFile, 'utf8')))) {
    if (r.closed === '1') continue;
    const ident = r.airport_ident.toUpperCase();
    if (!byIdent.has(ident)) continue;
    const rw = {
      length_ft: num(r.length_ft),
      width_ft: num(r.width_ft),
      surface: r.surface,
      le: { ident: r.le_ident, lat: num(r.le_latitude_deg), lon: num(r.le_longitude_deg), hdg: num(r.le_heading_degT) },
      he: { ident: r.he_ident, lat: num(r.he_latitude_deg), lon: num(r.he_longitude_deg), hdg: num(r.he_heading_degT) },
    };
    if (!runways.has(ident)) runways.set(ident, []);
    runways.get(ident).push(rw);
  }

  const publicFields = ({ _name, _city, ...rest }) => rest;

  return {
    count: airports.length,
    get(ident) {
      const ap = byIdent.get(String(ident).toUpperCase());
      if (!ap) return null;
      return { airport: publicFields(ap), runways: runways.get(ap.ident) || [] };
    },
    search(query, limit = 12) {
      const q = String(query).trim().toUpperCase();
      if (!q) return [];
      const hits = [];
      for (const a of airports) {
        let score = 0;
        if (a.ident === q || a.icao === q || a.iata === q) score = 100;
        else if (a.ident.startsWith(q) || a.iata.startsWith(q) || a.icao.startsWith(q)) score = 50;
        else if (q.length >= 3 && (a._name.includes(q) || a._city.includes(q))) score = 20;
        if (score) hits.push([score + TYPE_WEIGHT[a.type] * 4, a]);
      }
      hits.sort((x, y) => y[0] - x[0] || x[1].ident.localeCompare(y[1].ident));
      return hits.slice(0, limit).map(([, a]) => publicFields(a));
    },
  };
}
