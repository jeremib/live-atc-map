// Live ATC map — tiny zero-dependency server.
// Serves the page and proxies the public data sources the browser can't reach directly
// (no CORS / Cloudflare-fronted): LiveATC playlists, ADS-B traffic, OSM airport layout, METAR.
import http from 'node:http';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { loadAirportData } from './lib/airports.js';
import { createTranscriptionHub } from './lib/transcriber.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(ROOT, 'public');
const DATA = path.join(ROOT, 'data');
const LAYOUT_DIR = path.join(DATA, 'layout');
const FEEDS_FILE = path.join(DATA, 'feeds-cache.json');
const PORT = Number(process.env.PORT) || 3000;

const BROWSER_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const APP_UA = 'live-atc-map/1.0';

await mkdir(LAYOUT_DIR, { recursive: true });
const airports = await loadAirportData(DATA);
console.log(`Loaded ${airports.count.toLocaleString()} airports`);
const transcription = createTranscriptionHub({ root: ROOT });
{
  const s = transcription.status();
  console.log(s.available ? `Transcription available (${s.model})` : `Transcription off — missing ${s.missing.join(', ')}`);
}

// ---------------------------------------------------------------- helpers

async function fetchWithTimeout(url, opts = {}, ms = 10000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { ...opts, signal: ctrl.signal });
  } finally {
    clearTimeout(t);
  }
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  const workers = Array.from({ length: limit }, async () => {
    while (i < items.length) {
      const idx = i++;
      out[idx] = await fn(items[idx]);
    }
  });
  await Promise.all(workers);
  return out;
}

function send(req, res, status, body, type = 'application/json; charset=utf-8', extra = {}) {
  let buf = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  const headers = { 'Content-Type': type, 'Cache-Control': 'no-store', ...extra };
  if (buf.length > 1024 && /\bgzip\b/.test(req.headers['accept-encoding'] || '') && /json|text|javascript|css|svg/.test(type)) {
    buf = zlib.gzipSync(buf);
    headers['Content-Encoding'] = 'gzip';
  }
  headers['Content-Length'] = buf.length;
  res.writeHead(status, headers);
  res.end(buf);
}

// ---------------------------------------------------------------- LiveATC feeds
// LiveATC's search pages sit behind a Cloudflare challenge, but its .pls playlists don't.
// Feeds follow a "<icao>_<position>" naming convention, so we probe the common ones.

// '' = the bare airport code (e.g. "ktys"), which is how most single-feed airports are named.
const FEED_SUFFIXES = [
  '', '1', '2', '3', 'twr_gnd', 'gnd_twr', 'twr_app', 'app_dep', 'dep_app',
  'twr', 'twr1', 'twr2', 'twr3', 'twr_n', 'twr_s', 'twr_e', 'twr_w',
  'gnd', 'gnd1', 'gnd2', 'gnd_n', 'gnd_s', 'del', 'del2', 'clnc', 'ramp',
  'app', 'app1', 'app2', 'app_n', 'app_s', 'app_e', 'app_w', 'final',
  'dep', 'dep1', 'dep2', 'atis', 'ctaf', 'misc',
];
const FEED_TTL = 7 * 24 * 3600 * 1000;
const FEED_TTL_EMPTY = 24 * 3600 * 1000; // re-check airports with no feeds sooner
const FEED_PROBE_VERSION = 2; // bump when FEED_SUFFIXES changes to invalidate old results
let feedCache = {};
try {
  const saved = JSON.parse(await readFile(FEEDS_FILE, 'utf8'));
  if (saved.version === FEED_PROBE_VERSION) feedCache = saved.airports || {};
} catch {}
const feedProbes = new Map();

class Blocked extends Error {}

async function probeMount(mount) {
  if (!/^[a-z0-9_]{2,40}$/.test(mount)) return null;
  const res = await fetchWithTimeout(`https://www.liveatc.net/play/${mount}.pls`, {
    headers: { 'User-Agent': BROWSER_UA, Accept: 'audio/x-scpls,*/*' },
  }, 8000);
  const text = await res.text();
  if (text.includes('[playlist]')) {
    const file = /File1=(\S+)/.exec(text)?.[1];
    const title = /Title1=(.+)/.exec(text)?.[1]?.trim() || mount;
    if (!file) return null;
    return { mount, title, url: file.replace(/^http:/, 'https:') };
  }
  if (res.status === 403 || res.status === 429 || text.includes('Just a moment')) throw new Blocked('LiveATC refused the request');
  return null;
}

async function findFeeds(code) {
  const key = code.toLowerCase();
  const cached = feedCache[key];
  if (cached && Date.now() - cached.t < (cached.feeds.length ? FEED_TTL : FEED_TTL_EMPTY)) return cached.feeds;
  if (feedProbes.has(key)) return feedProbes.get(key);

  const job = (async () => {
    const found = await mapLimit(FEED_SUFFIXES, 6, (s) => probeMount(!s ? key : /^\d$/.test(s) ? key + s : `${key}_${s}`));
    const seen = new Set();
    const rank = (f) => {
      const i = [/tower|twr/i, /ground|gnd/i, /deliv|del\b|clnc|clearance/i, /approach|app\b|departure|dep\b/i, /atis/i]
        .findIndex((re) => re.test(f.title));
      return i < 0 ? 9 : i;
    };
    const feeds = found
      .filter((f) => f && !seen.has(f.title) && seen.add(f.title))
      .sort((a, b) => rank(a) - rank(b)); // stable: keeps probe order within a group
    feedCache[key] = { t: Date.now(), feeds };
    writeFile(FEEDS_FILE, JSON.stringify({ version: FEED_PROBE_VERSION, airports: feedCache })).catch(() => {});
    return feeds;
  })();
  feedProbes.set(key, job);
  try { return await job; } finally { feedProbes.delete(key); }
}

// ---------------------------------------------------------------- ADS-B traffic

const AC_FIELDS = ['hex', 'flight', 'r', 't', 'desc', 'alt_baro', 'alt_geom', 'gs', 'track', 'true_heading',
  'baro_rate', 'geom_rate', 'squawk', 'emergency', 'category', 'lat', 'lon', 'seen_pos', 'seen'];
const trafficCache = new Map();

// adsb.fi's open-data API: no key, ~1 req/s. adsb.lol caps anonymous use at 500 req/day, so it's only a fallback.
const TRAFFIC_SOURCES = [
  { name: 'adsb.fi', url: (lat, lon, r) => `https://opendata.adsb.fi/api/v3/lat/${lat}/lon/${lon}/dist/${r}`, blockedUntil: 0 },
  { name: 'adsb.lol', url: (lat, lon, r) => `https://api.adsb.lol/v2/point/${lat}/${lon}/${r}`, blockedUntil: 0 },
];

async function getTraffic(lat, lon, r) {
  const key = `${lat.toFixed(3)},${lon.toFixed(3)},${r}`;
  const hit = trafficCache.get(key);
  if (hit && Date.now() - hit.t < 1500) return hit.data;

  const errors = [];
  for (const src of TRAFFIC_SOURCES) {
    if (Date.now() < src.blockedUntil) {
      errors.push(`${src.name} rate-limited for ${Math.ceil((src.blockedUntil - Date.now()) / 60000)} min`);
      continue;
    }
    try {
      const res = await fetchWithTimeout(src.url(lat, lon, r), { headers: { 'User-Agent': APP_UA } }, 8000);
      if (res.status === 429 || res.status === 403) {
        // Back off: honour the source's reset hint when it gives one, else 10 minutes.
        const reset = Number(res.headers.get('retry-after') || res.headers.get('x-ratelimit-reset')) || 600;
        src.blockedUntil = Date.now() + Math.min(reset, 3600) * 1000;
        throw new Error(`${src.name} HTTP ${res.status}`);
      }
      if (!res.ok) throw new Error(`${src.name} HTTP ${res.status}`);
      const name = src.name;
      const json = await res.json();
      const ac = (json.ac || json.aircraft || [])
        .filter((a) => a.lat != null && a.lon != null)
        .map((a) => Object.fromEntries(AC_FIELDS.filter((f) => a[f] != null).map((f) => [f, a[f]])));
      const data = { source: name, ac };
      trafficCache.set(key, { t: Date.now(), data });
      if (trafficCache.size > 50) trafficCache.delete(trafficCache.keys().next().value);
      return data;
    } catch (e) {
      errors.push(e.name === 'AbortError' ? `${src.name} timed out` : e.message);
    }
  }
  throw new Error(errors.join('; '));
}

// ---------------------------------------------------------------- Airport layout (OpenStreetMap)

// [endpoint, wait before trying (ms)] — the public servers are often at capacity, so back off and retry.
const OVERPASS = [
  ['https://overpass-api.de/api/interpreter', 0],
  ['https://maps.mail.ru/osm/tools/overpass/api/interpreter', 0],
  ['https://overpass-api.de/api/interpreter', 3000],
  ['https://overpass.private.coffee/api/interpreter', 0],
  ['https://overpass-api.de/api/interpreter', 8000],
];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const layoutJobs = new Map();

function haversine(lat1, lon1, lat2, lon2) {
  const R = 6371000, rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad, dLon = (lon2 - lon1) * rad;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

async function getLayout(info) {
  const { airport, runways } = info;
  const file = path.join(LAYOUT_DIR, `${airport.ident.replace(/[^A-Z0-9-]/g, '')}.json`);
  if (existsSync(file)) return JSON.parse(await readFile(file, 'utf8'));
  if (layoutJobs.has(file)) return layoutJobs.get(file);

  const job = (async () => {
    let radius = 2500;
    for (const r of runways) for (const end of [r.le, r.he]) {
      if (end.lat != null) radius = Math.max(radius, haversine(airport.lat, airport.lon, end.lat, end.lon) + 900);
    }
    radius = Math.min(Math.round(radius), 7500);
    const around = `(around:${radius},${airport.lat},${airport.lon})`;
    const query = `[out:json][timeout:45];(
      way["aeroway"~"^(runway|taxiway|taxilane|apron|terminal|hangar|helipad|stopway)$"]${around};
      relation["aeroway"~"^(apron|terminal)$"]${around};
      node["aeroway"~"^(gate|parking_position)$"]${around};
    );out geom;`;

    let json, lastErr;
    for (const [url, wait] of OVERPASS) {
      if (wait) await sleep(wait);
      try {
        const res = await fetchWithTimeout(url, {
          method: 'POST',
          headers: { 'User-Agent': APP_UA, 'Content-Type': 'application/x-www-form-urlencoded' },
          body: 'data=' + encodeURIComponent(query),
        }, 50000);
        if (!res.ok) throw new Error(`Overpass HTTP ${res.status}`);
        if (!/json/.test(res.headers.get('content-type') || '')) throw new Error('Overpass is busy');
        json = await res.json();
        if (json.remark && !json.elements?.length) throw new Error(`Overpass: ${json.remark}`);
        break;
      } catch (e) { lastErr = e; }
    }
    if (!json) throw lastErr;

    const r6 = (n) => Math.round(n * 1e6) / 1e6;
    const features = [];
    for (const el of json.elements || []) {
      const t = el.tags || {};
      const base = { k: t.aeroway, ref: t.ref || null, name: t.name || null };
      if (el.type === 'node') features.push({ ...base, g: [[r6(el.lat), r6(el.lon)]] });
      else if (el.type === 'way' && el.geometry) features.push({ ...base, g: el.geometry.map((p) => [r6(p.lat), r6(p.lon)]) });
      else if (el.type === 'relation') {
        for (const m of el.members || []) {
          if (m.role === 'outer' && m.geometry) features.push({ ...base, g: m.geometry.map((p) => [r6(p.lat), r6(p.lon)]) });
        }
      }
    }
    const layout = { features, fetched: new Date().toISOString() };
    await writeFile(file, JSON.stringify(layout));
    return layout;
  })();
  layoutJobs.set(file, job);
  try { return await job; } finally { layoutJobs.delete(file); }
}

// ---------------------------------------------------------------- METAR

const metarCache = new Map();
async function getMetar(code) {
  const hit = metarCache.get(code);
  if (hit && Date.now() - hit.t < 5 * 60 * 1000) return hit.data;
  const res = await fetchWithTimeout(`https://aviationweather.gov/api/data/metar?ids=${code}&format=json`, {
    headers: { 'User-Agent': APP_UA },
  }, 8000);
  const list = res.ok && res.status !== 204 ? await res.json() : [];
  const m = list[0];
  const data = m ? { raw: m.rawOb, cat: m.fltCat || null, wdir: m.wdir, wspd: m.wspd, wgst: m.wgst ?? null, time: m.reportTime } : null;
  metarCache.set(code, { t: Date.now(), data });
  return data;
}

// ---------------------------------------------------------------- routes

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json',
};

async function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, '');
  const file = path.normalize(path.join(PUBLIC, rel));
  if (!file.startsWith(PUBLIC + path.sep)) return send(req, res, 403, { error: 'forbidden' });
  try {
    const body = await readFile(file);
    send(req, res, 200, body, MIME[path.extname(file)] || 'application/octet-stream');
  } catch {
    send(req, res, 404, { error: 'not found' });
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const p = url.pathname;
  let m;
  try {
    if (p === '/api/search') {
      return send(req, res, 200, airports.search(url.searchParams.get('q') || ''));
    }
    if ((m = p.match(/^\/api\/airport\/([A-Za-z0-9-]{2,8})$/))) {
      const info = airports.get(m[1]);
      return info ? send(req, res, 200, info) : send(req, res, 404, { error: 'Unknown airport' });
    }
    if ((m = p.match(/^\/api\/feeds\/([A-Za-z0-9]{3,5})$/))) {
      try {
        return send(req, res, 200, { feeds: await findFeeds(m[1]) });
      } catch (e) {
        return send(req, res, 502, { error: e instanceof Blocked ? 'LiveATC is blocking automated lookups right now — try again later or add a feed by name.' : e.message });
      }
    }
    if ((m = p.match(/^\/api\/feed-check\/([a-z0-9_]{2,40})$/))) {
      const feed = await probeMount(m[1]);
      return feed ? send(req, res, 200, feed) : send(req, res, 404, { error: `No LiveATC feed named "${m[1]}"` });
    }
    if (p === '/api/traffic') {
      const lat = Number(url.searchParams.get('lat'));
      const lon = Number(url.searchParams.get('lon'));
      const r = Math.min(Math.max(Number(url.searchParams.get('r')) || 15, 1), 100);
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) return send(req, res, 400, { error: 'lat/lon required' });
      return send(req, res, 200, await getTraffic(lat, lon, r));
    }
    if ((m = p.match(/^\/api\/layout\/([A-Za-z0-9-]{2,8})$/))) {
      const info = airports.get(m[1]);
      if (!info) return send(req, res, 404, { error: 'Unknown airport' });
      return send(req, res, 200, await getLayout(info));
    }
    if ((m = p.match(/^\/api\/metar\/([A-Za-z0-9]{3,5})$/))) {
      return send(req, res, 200, { metar: await getMetar(m[1].toUpperCase()) });
    }
    if (p === '/api/transcribe/status') {
      return send(req, res, 200, transcription.status());
    }
    if (p === '/api/transcribe/events') {
      // Server-sent events: activity (someone keyed the mic) + transcripts for the requested feeds.
      const mounts = [...new Set((url.searchParams.get('mounts') || '').split(','))]
        .filter((m) => /^[a-z0-9_]{2,40}$/.test(m))
        .slice(0, 6);
      if (!transcription.status().available) return send(req, res, 503, transcription.status());
      if (!mounts.length) return send(req, res, 400, { error: 'mounts required' });
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
      res.write(': connected\n\n');
      const unsubscribe = transcription.subscribe(mounts, (ev) => res.write(`data: ${JSON.stringify(ev)}\n\n`));
      const heartbeat = setInterval(() => res.write(': hb\n\n'), 15000);
      req.on('close', () => { clearInterval(heartbeat); unsubscribe(); });
      return;
    }
    if (p.startsWith('/api/')) return send(req, res, 404, { error: 'not found' });
    return serveStatic(req, res, p);
  } catch (e) {
    console.error(p, e.message);
    return send(req, res, 502, { error: e.message || 'upstream error' });
  }
});

server.listen(PORT, () => console.log(`Live ATC map → http://localhost:${PORT}`));
