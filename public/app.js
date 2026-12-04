/* Live ATC Map — client */
(() => {
  'use strict';

  const $ = (s) => document.querySelector(s);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const store = {
    get: (k, d) => { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
    set: (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
  };

  const NM = 1852;
  const RAD = Math.PI / 180;
  const POLL_MS = 3000;
  const STALE_MS = 20000;
  const POPULAR = ['KJFK', 'KLAX', 'KSFO', 'KORD', 'KATL', 'KDEN', 'KBOS', 'KSEA', 'KLAS', 'KMIA', 'KDFW', 'CYYZ'];

  const state = {
    airport: null,
    runways: [],
    feeds: [],
    feedsStatus: 'idle', // idle | loading | ready | error
    feedsError: '',
    players: new Map(), // mount -> { audio, status }
    aircraft: new Map(),
    selected: null,
    radius: Number(store.get('radius', 15)),
    ceiling: Number(store.get('ceiling', 10000)),
    base: store.get('base', 'dark'),
    trails: store.get('trails', true),
    tags: store.get('tags', true),
    volume: store.get('volume', 0.9),
    token: 0,
    pollTimer: null,
    lastUpdate: 0,
    source: '',
    pollError: '',
  };

  // ---------------------------------------------------------------- map

  const map = L.map('map', { zoomControl: false, worldCopyJump: true, zoomSnap: 0.5 }).setView([39.5, -98.35], 4);
  L.control.zoom({ position: 'topright' }).addTo(map);

  map.createPane('surface').style.zIndex = 300;
  map.createPane('lines').style.zIndex = 330;
  map.createPane('labels-base').style.zIndex = 340;
  map.createPane('rwylabels').style.zIndex = 590;
  map.getPane('labels-base').style.pointerEvents = 'none';

  const bases = {
    dark: L.layerGroup([
      L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}', {
        maxZoom: 20, maxNativeZoom: 16, attribution: 'Basemap © Esri, HERE, Garmin, © OpenStreetMap contributors',
      }),
      L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}', {
        maxZoom: 20, maxNativeZoom: 16, pane: 'labels-base', opacity: 0.6,
      }),
    ]),
    sat: L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', {
      maxZoom: 20, maxNativeZoom: 19, attribution: 'Imagery © Esri, Maxar, Earthstar Geographics',
    }),
  };

  const surfaceRenderer = L.canvas({ pane: 'surface', padding: 0.4 });
  const linesRenderer = L.canvas({ pane: 'lines', padding: 0.4 });

  const surfaceLayer = L.layerGroup().addTo(map); // aprons, terminals, pavement
  const linesLayer = L.layerGroup().addTo(map); // centerlines, runway outlines
  const labelLayer = L.layerGroup().addTo(map); // taxiway / gate / runway labels
  const ringLayer = L.layerGroup().addTo(map);
  const trailLayer = L.layerGroup().addTo(map);
  const acLayer = L.layerGroup().addTo(map);

  let widthLines = []; // [polyline, meters]

  function metersToPx(m) {
    const lat = map.getCenter().lat;
    const mpp = (40075016.686 * Math.cos(lat * RAD)) / 2 ** (map.getZoom() + 8);
    return m / mpp;
  }
  function applyZoomStyles() {
    const z = map.getZoom();
    for (const [line, meters, min] of widthLines) line.setStyle({ weight: Math.max(min, metersToPx(meters)) });
    const c = map.getContainer().classList;
    c.toggle('hide-twy', z < 14.5);
    c.toggle('hide-gates', z < 16.5);
    c.toggle('hide-rwy', z < 12);
  }
  map.on('zoomend', applyZoomStyles);
  map.on('click', () => select(null));

  function setBase(name) {
    state.base = name;
    store.set('base', name);
    for (const [k, layer] of Object.entries(bases)) {
      if (k === name) layer.addTo(map);
      else map.removeLayer(layer);
    }
    if (name === 'sat') map.removeLayer(surfaceLayer);
    else surfaceLayer.addTo(map);
    document.querySelectorAll('.seg button').forEach((b) => b.classList.toggle('on', b.dataset.base === name));
    map.getContainer().classList.toggle('sat', name === 'sat');
  }

  // ---------------------------------------------------------------- airport drawing

  function offset(lat, lon, bearingDeg, meters) {
    const b = bearingDeg * RAD;
    return [lat + (meters * Math.cos(b)) / 111320, lon + (meters * Math.sin(b)) / (111320 * Math.cos(lat * RAD))];
  }
  function bearing(lat1, lon1, lat2, lon2) {
    const y = Math.sin((lon2 - lon1) * RAD) * Math.cos(lat2 * RAD);
    const x = Math.cos(lat1 * RAD) * Math.sin(lat2 * RAD) - Math.sin(lat1 * RAD) * Math.cos(lat2 * RAD) * Math.cos((lon2 - lon1) * RAD);
    return (Math.atan2(y, x) / RAD + 360) % 360;
  }
  function distM(lat1, lon1, lat2, lon2) {
    const dLat = (lat2 - lat1) * RAD, dLon = (lon2 - lon1) * RAD;
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * RAD) * Math.cos(lat2 * RAD) * Math.sin(dLon / 2) ** 2;
    return 2 * 6371000 * Math.asin(Math.sqrt(a));
  }
  const divLabel = (cls, text, pane) => L.divIcon({ className: '', html: `<span class="${cls}">${esc(text)}</span>`, iconSize: [0, 0] });

  function clearAirportLayers() {
    surfaceLayer.clearLayers();
    linesLayer.clearLayers();
    labelLayer.clearLayers();
    ringLayer.clearLayers();
    widthLines = [];
  }

  function usableRunways() {
    return state.runways.filter((r) => r.le.lat != null && r.he.lat != null);
  }

  function drawRunways() {
    for (const r of usableRunways()) {
      const { le, he } = r;
      const brg = bearing(le.lat, le.lon, he.lat, he.lon);
      const half = ((r.width_ft || 150) * 0.3048) / 2;
      const poly = [
        offset(le.lat, le.lon, brg - 90, half), offset(he.lat, he.lon, brg - 90, half),
        offset(he.lat, he.lon, brg + 90, half), offset(le.lat, le.lon, brg + 90, half),
      ];
      L.polygon(poly, { renderer: linesRenderer, color: '#8d9aab', weight: 1, fillColor: '#2f3946', fillOpacity: 0.95, interactive: false }).addTo(linesLayer);
      L.polyline([[le.lat, le.lon], [he.lat, he.lon]], {
        renderer: linesRenderer, color: '#ffffff', weight: 1, opacity: 0.7, dashArray: '8 8', interactive: false,
      }).addTo(linesLayer);
      if (le.ident) L.marker(offset(le.lat, le.lon, brg + 180, 160), { icon: divLabel('rwy-label', le.ident), interactive: false, pane: 'rwylabels' }).addTo(labelLayer);
      if (he.ident) L.marker(offset(he.lat, he.lon, brg, 160), { icon: divLabel('rwy-label', he.ident), interactive: false, pane: 'rwylabels' }).addTo(labelLayer);
    }
  }

  function drawRings() {
    const ap = state.airport;
    const rings = [...new Set([5, 10, state.radius])].filter((n) => n <= state.radius).sort((a, b) => a - b);
    for (const nm of rings) {
      L.circle([ap.lat, ap.lon], {
        radius: nm * NM, color: '#f2b544', opacity: 0.28, weight: 1, dashArray: '3 6', fill: false, interactive: false,
      }).addTo(ringLayer);
      L.marker(offset(ap.lat, ap.lon, 0, nm * NM), { icon: divLabel('ring-label', `${nm} NM`), interactive: false }).addTo(ringLayer);
    }
  }

  function drawLayout(features) {
    const hasRunways = usableRunways().length > 0;
    const placedTwy = new Map(); // ref -> [[lat,lon]...]

    const order = { apron: 0, hangar: 1, terminal: 1, helipad: 2, stopway: 2, runway: 3, taxilane: 4, taxiway: 5 };
    features = [...features].sort((a, b) => (order[a.k] ?? 9) - (order[b.k] ?? 9));

    for (const f of features) {
      const g = f.g;
      const closed = g.length > 3 && g[0][0] === g[g.length - 1][0] && g[0][1] === g[g.length - 1][1];
      switch (f.k) {
        case 'apron':
          if (closed) L.polygon(g, { renderer: surfaceRenderer, stroke: false, fillColor: '#1a222c', fillOpacity: 1, interactive: false }).addTo(surfaceLayer);
          break;
        case 'terminal':
        case 'hangar':
          if (closed) L.polygon(g, { renderer: surfaceRenderer, color: '#3a4757', weight: 1, fillColor: f.k === 'terminal' ? '#2a3544' : '#222b36', fillOpacity: 1, interactive: false }).addTo(surfaceLayer);
          break;
        case 'stopway':
        case 'helipad':
          if (closed) L.polygon(g, { renderer: surfaceRenderer, stroke: false, fillColor: '#222b36', fillOpacity: 1, interactive: false }).addTo(surfaceLayer);
          break;
        case 'runway':
          if (hasRunways || closed) break;
          {
            const pave = L.polyline(g, { renderer: linesRenderer, color: '#2f3946', weight: 4, lineCap: 'butt', interactive: false }).addTo(linesLayer);
            widthLines.push([pave, 45, 3]);
            if (f.ref) {
              const [a, b] = [g[0], g[g.length - 1]];
              const [ra, rb] = f.ref.split('/');
              if (ra) L.marker(a, { icon: divLabel('rwy-label', ra), interactive: false, pane: 'rwylabels' }).addTo(labelLayer);
              if (rb) L.marker(b, { icon: divLabel('rwy-label', rb), interactive: false, pane: 'rwylabels' }).addTo(labelLayer);
            }
          }
          break;
        case 'taxiway':
        case 'taxilane': {
          if (closed && f.k === 'taxiway' && g.length > 6) break; // area-mapped taxiway outline; skip
          const meters = f.k === 'taxiway' ? 23 : 12;
          const pave = L.polyline(g, { renderer: surfaceRenderer, color: '#262f3a', weight: 3, lineCap: 'round', lineJoin: 'round', interactive: false }).addTo(surfaceLayer);
          widthLines.push([pave, meters, 2]);
          L.polyline(g, { renderer: linesRenderer, color: '#e3c04a', weight: 1, opacity: f.k === 'taxiway' ? 0.75 : 0.4, interactive: false }).addTo(linesLayer);
          if (f.ref && f.k === 'taxiway') {
            let len = 0;
            for (let i = 1; i < g.length; i++) len += distM(g[i - 1][0], g[i - 1][1], g[i][0], g[i][1]);
            if (len < 120) break;
            const mid = g[Math.floor(g.length / 2)];
            const prev = placedTwy.get(f.ref) || [];
            if (prev.some((p) => distM(p[0], p[1], mid[0], mid[1]) < 350)) break;
            prev.push(mid);
            placedTwy.set(f.ref, prev);
            L.marker(mid, { icon: divLabel('twy-label', f.ref), interactive: false }).addTo(labelLayer);
          }
          break;
        }
        case 'gate':
        case 'parking_position':
          if (f.ref && g.length === 1) L.marker(g[0], { icon: divLabel('gate-label', f.ref), interactive: false }).addTo(labelLayer);
          break;
      }
    }
    applyZoomStyles();
  }

  // ---------------------------------------------------------------- airport selection

  async function selectAirport(code) {
    code = String(code || '').trim().toUpperCase();
    if (!code) return;
    let info;
    try {
      const res = await fetch(`/api/airport/${encodeURIComponent(code)}`);
      if (!res.ok) throw new Error((await res.json()).error || 'Unknown airport');
      info = await res.json();
    } catch (e) {
      setStatus(`Couldn't load ${code}: ${e.message}`, 'bad');
      $('#status').hidden = false;
      return;
    }

    const token = ++state.token;
    stopAllFeeds();
    clearTraffic();
    tx.log = [];
    tx.recent.clear();
    clearAirportLayers();
    state.airport = info.airport;
    state.runways = info.runways;
    state.feeds = [];
    state.lastUpdate = 0;

    const ap = state.airport;
    const label = ap.icao || ap.ident;
    document.title = `${label} · Live ATC Map`;
    $('#welcome').hidden = true;
    $('#airport').hidden = false;
    $('#feeds-section').hidden = false;
    $('#traffic-section').hidden = false;
    $('#legend').hidden = false;
    $('#status').hidden = false;
    $('#ap-code').textContent = label;
    $('#ap-name').textContent = ap.name;
    $('#ap-sub').textContent = [ap.iata, [ap.city, ap.country].filter(Boolean).join(', '), ap.elev != null ? `${ap.elev.toLocaleString()} ft` : null]
      .filter(Boolean).join(' · ');
    $('#metar').hidden = true;

    drawRunways();
    drawRings();

    const ends = usableRunways().flatMap((r) => [[r.le.lat, r.le.lon], [r.he.lat, r.he.lon]]);
    if (ends.length) map.fitBounds(L.latLngBounds(ends).pad(0.25), { maxZoom: 15.5 });
    else map.setView([ap.lat, ap.lon], 14.5);

    loadFeeds(label.toLowerCase(), token);
    loadLayout(ap.ident, token);
    loadMetar(label, token);
    poll();
  }

  // Taxiways/aprons come from OpenStreetMap's Overpass API, which is often busy: retry with backoff.
  async function loadLayout(ident, token, attempt = 0) {
    try {
      const res = await fetch(`/api/layout/${encodeURIComponent(ident)}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const layout = await res.json();
      if (token === state.token) drawLayout(layout.features || []);
    } catch {
      if (attempt < 4 && token === state.token) setTimeout(() => loadLayout(ident, token, attempt + 1), 15000 * 2 ** attempt);
    }
  }

  async function loadMetar(code, token) {
    try {
      const { metar } = await (await fetch(`/api/metar/${encodeURIComponent(code)}`)).json();
      if (token !== state.token || !metar) return;
      $('#metar').hidden = false;
      const cat = $('#metar-cat');
      cat.textContent = metar.cat || 'WX';
      cat.className = `cat ${metar.cat || ''}`;
      $('#metar-raw').textContent = metar.raw;
    } catch {}
  }

  // ---------------------------------------------------------------- LiveATC feeds

  async function loadFeeds(code, token) {
    state.feedsStatus = 'loading';
    renderFeeds();
    try {
      const res = await fetch(`/api/feeds/${encodeURIComponent(code)}`);
      const data = await res.json();
      if (token !== state.token) return;
      if (!res.ok) throw new Error(data.error);
      state.feeds = data.feeds;
      state.feedsStatus = 'ready';
    } catch (e) {
      if (token !== state.token) return;
      state.feedsStatus = 'error';
      state.feedsError = e.message;
    }
    renderFeeds();
  }

  const ICON_PLAY = '<svg viewBox="0 0 16 16"><path d="M4 2.5v11l9.5-5.5z"/></svg>';
  const ICON_STOP = '<svg viewBox="0 0 16 16"><rect x="3.5" y="3.5" width="9" height="9" rx="1"/></svg>';
  const STATUS_TEXT = { connecting: 'CONNECTING', buffering: 'BUFFERING', live: 'LIVE', error: 'OFFLINE' };

  function renderFeeds() {
    paintCenterAll();
    const ul = $('#feeds');
    const code = (state.airport?.icao || state.airport?.ident || '').toUpperCase();
    if (state.feedsStatus === 'loading' && !state.feeds.length) {
      ul.innerHTML = `<li class="note">Scanning LiveATC for ${esc(code)} feeds…</li>`;
      return;
    }
    if (!state.feeds.length) {
      ul.innerHTML = state.feedsStatus === 'error'
        ? `<li class="empty">${esc(state.feedsError)}</li>`
        : `<li class="empty">No LiveATC feeds found for ${esc(code)}. If you know one, add it by name below — the feed name is in the LiveATC listen URL.</li>`;
      return;
    }
    ul.innerHTML = state.feeds.map((f) => `
      <li class="feed" data-mount="${esc(f.mount)}">
        <button class="play" aria-label="Play ${esc(f.title)}">${ICON_PLAY}</button>
        <div><div class="title">${esc(f.title)} <span class="onair" title="Someone is transmitting">TX</span></div><div class="mount">${esc(f.mount)}</div></div>
        <span class="state"></span>
        <div class="controls">
          <label class="ctl" title="Volume"><span class="lbl">VOL</span>
            <input class="vol" type="range" min="0" max="1" step="0.01" value="${state.volume}" aria-label="Volume" /></label>
          <label class="ctl pan-ctl" title="Left / right balance — double-click to center"><span class="lbl">L</span>
            <input class="pan" type="range" min="-1" max="1" step="0.05" value="${getPan(f.mount)}" aria-label="Pan left or right" />
            <span class="lbl">R</span><output class="pan-val">${panLabel(getPan(f.mount))}</output></label>
        </div>
      </li>`).join('');
    for (const f of state.feeds) paintFeed(f.mount);
  }

  // ---- stereo panning (Web Audio). LiveATC's stream servers send CORS headers, which Web Audio needs.
  let audioCtx = null;
  const getPan = (mount) => Number(store.get(`pan:${mount}`, 0)) || 0;
  const panLabel = (v) => {
    const n = Math.round(v * 100);
    return n === 0 ? 'C' : n < 0 ? `L${-n}` : `R${n}`;
  };

  function attachPanner(p, mount) {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    try {
      audioCtx ||= new Ctx();
      if (audioCtx.state === 'suspended') audioCtx.resume();
      p.source = audioCtx.createMediaElementSource(p.audio);
      p.panner = audioCtx.createStereoPanner();
      p.panner.pan.value = getPan(mount);
      p.source.connect(p.panner).connect(audioCtx.destination);
    } catch {
      p.source = p.panner = null;
    }
  }

  function setPan(mount, v) {
    store.set(`pan:${mount}`, v);
    const p = state.players.get(mount);
    if (p?.panner) p.panner.pan.setTargetAtTime(v, audioCtx.currentTime, 0.02);
    const li = document.querySelector(`.feed[data-mount="${CSS.escape(mount)}"]`);
    if (li) {
      li.querySelector('.pan').value = v;
      li.querySelector('.pan-val').textContent = panLabel(v);
    }
    paintCenterAll();
  }

  // "Center all" only appears when some feed in the list is panned off-centre.
  function paintCenterAll() {
    $('#center-pan').hidden = !state.feeds.some((f) => getPan(f.mount) !== 0);
  }

  function paintFeed(mount) {
    const li = document.querySelector(`.feed[data-mount="${CSS.escape(mount)}"]`);
    if (!li) return;
    const p = state.players.get(mount);
    const status = p?.status || 'idle';
    li.classList.toggle('live', status === 'live' || status === 'buffering' || status === 'connecting');
    li.classList.toggle('buffering', status === 'buffering' || status === 'connecting');
    li.classList.toggle('err', status === 'error');
    li.querySelector('.play').innerHTML = p && status !== 'error' ? ICON_STOP : ICON_PLAY;
    li.querySelector('.state').innerHTML = status === 'live'
      ? '<span class="bars"><i></i><i></i><i></i></span>LIVE'
      : STATUS_TEXT[status] || '';
    if (p) li.querySelector('.vol').value = p.audio.volume;
    const panInput = li.querySelector('.pan');
    const noPan = p && !p.panner;
    panInput.disabled = noPan;
    li.querySelector('.pan-ctl').title = noPan
      ? 'Panning isn’t available for this stream'
      : 'Left / right balance — double-click to center';
    $('#stop-all').hidden = ![...state.players.values()].some((x) => x.status !== 'error');
  }

  function setFeedStatus(mount, status) {
    const p = state.players.get(mount);
    if (!p) return;
    p.status = status;
    paintFeed(mount);
    syncTranscription();
  }

  // cors=true routes audio through Web Audio for panning. If a stream server ever refuses the
  // cross-origin request, we retry once as a plain <audio> element (plays, but can't be panned).
  function playFeed(feed, { cors = true } = {}) {
    stopFeed(feed.mount);
    const audio = new Audio();
    audio.preload = 'none';
    audio.volume = state.volume;
    if (cors) audio.crossOrigin = 'anonymous';
    audio.src = `${feed.url}${feed.url.includes('?') ? '&' : '?'}nocache=${Date.now()}`;
    const p = { audio, status: 'connecting', played: false };
    state.players.set(feed.mount, p);
    if (cors) attachPanner(p, feed.mount);
    const current = () => state.players.get(feed.mount) === p;
    audio.addEventListener('playing', () => { p.played = true; if (current()) setFeedStatus(feed.mount, 'live'); });
    audio.addEventListener('waiting', () => current() && setFeedStatus(feed.mount, 'buffering'));
    audio.addEventListener('ended', () => current() && setFeedStatus(feed.mount, 'error'));
    audio.addEventListener('error', () => {
      if (!current()) return;
      if (cors && !p.played) playFeed(feed, { cors: false });
      else setFeedStatus(feed.mount, 'error');
    });
    audio.play().catch((e) => {
      if (e.name !== 'AbortError' && e.name !== 'NotSupportedError' && current()) setFeedStatus(feed.mount, 'error');
    });
    paintFeed(feed.mount);
    syncTranscription();
  }

  function stopFeed(mount) {
    const p = state.players.get(mount);
    if (!p) return;
    try { p.source?.disconnect(); p.panner?.disconnect(); } catch {}
    p.audio.pause();
    p.audio.removeAttribute('src');
    p.audio.load(); // drops the HTTP stream
    state.players.delete(mount);
    paintFeed(mount);
    setOnAir(mount, false);
    syncTranscription();
  }

  function stopAllFeeds() {
    for (const mount of [...state.players.keys()]) stopFeed(mount);
  }

  $('#feeds').addEventListener('click', (e) => {
    const btn = e.target.closest('.play');
    if (!btn) return;
    const mount = btn.closest('.feed').dataset.mount;
    const p = state.players.get(mount);
    if (p && p.status !== 'error') stopFeed(mount);
    else playFeed(state.feeds.find((f) => f.mount === mount));
  });
  $('#feeds').addEventListener('input', (e) => {
    if (e.target.classList.contains('pan')) {
      setPan(e.target.closest('.feed').dataset.mount, Number(e.target.value));
      return;
    }
    if (!e.target.classList.contains('vol')) return;
    const mount = e.target.closest('.feed').dataset.mount;
    const v = Number(e.target.value);
    const p = state.players.get(mount);
    if (p) p.audio.volume = v;
    state.volume = v;
    store.set('volume', v);
  });
  $('#feeds').addEventListener('dblclick', (e) => {
    if (e.target.classList.contains('pan')) setPan(e.target.closest('.feed').dataset.mount, 0);
  });
  $('#stop-all').addEventListener('click', stopAllFeeds);
  $('#center-pan').addEventListener('click', () => {
    for (const f of state.feeds) if (getPan(f.mount) !== 0) setPan(f.mount, 0);
  });

  // Accepts a bare feed name, a LiveATC listen URL (…hlisten.php?mount=ktys&icao=ktys),
  // a playlist URL (…/play/ktys.pls) or a stream URL (…liveatc.net/ktys).
  function parseMount(text) {
    const s = text.trim().toLowerCase();
    let m = /[?&]mount=([a-z0-9_]+)/.exec(s);
    if (!m) m = /\/play\/([a-z0-9_]+)\.pls/.exec(s);
    if (!m) m = /liveatc\.net\/([a-z0-9_]+)(?:[?#]|$)/.exec(s);
    return m ? m[1] : s.replace(/[^a-z0-9_]/g, '');
  }

  $('#add-feed').addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = $('#add-feed-input');
    const mount = parseMount(input.value);
    if (!mount) return;
    if (state.feeds.some((f) => f.mount === mount)) { input.value = ''; return; }
    input.disabled = true;
    try {
      const res = await fetch(`/api/feed-check/${encodeURIComponent(mount)}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      state.feeds.push(data);
      state.feedsStatus = 'ready';
      renderFeeds();
      input.value = '';
    } catch (err) {
      input.value = '';
      input.placeholder = err.message;
      setTimeout(() => { input.placeholder = 'Add feed name or LiveATC link'; }, 3500);
    } finally {
      input.disabled = false;
      input.focus();
    }
  });

  // ---------------------------------------------------------------- traffic

  function altColor(a) {
    if (a.onGround) return 'var(--alt-gnd)';
    const alt = a.alt ?? 0;
    if (alt < 1000) return 'var(--alt-1)';
    if (alt < 5000) return 'var(--alt-2)';
    if (alt < 15000) return 'var(--alt-3)';
    return 'var(--alt-4)';
  }
  const CSS_VARS = getComputedStyle(document.documentElement);
  const cssColor = (v) => CSS_VARS.getPropertyValue(v.slice(4, -1)).trim();

  const PLANE_PATH = 'M16 2c1.1 0 1.8 1.4 1.8 3v7.2l10.2 6v2.6l-10.2-3.2v6.4l3 2.3V28l-4.8-1.4L11.2 28v-1.7l3-2.3v-6.4L4 20.8v-2.6l10.2-6V5c0-1.6.7-3 1.8-3z';
  const HELI_PATH = 'M16 9.5a5 5 0 0 1 5 5v2a5 5 0 0 1-3.6 4.8V29h-2.8v-7.7A5 5 0 0 1 11 16.5v-2a5 5 0 0 1 5-5zM15.3 2h1.4v6h-1.4zM15.3 18h1.4v4h-1.4zM4 13.3h24v1.4H4z';

  function normalize(raw, ap) {
    const onGround = raw.alt_baro === 'ground';
    const alt = onGround ? 0 : typeof raw.alt_baro === 'number' ? raw.alt_baro : raw.alt_geom ?? null;
    const squawk = raw.squawk || '';
    return {
      hex: raw.hex,
      callsign: (raw.flight || '').trim() || raw.r || raw.hex.toUpperCase(),
      flight: (raw.flight || '').trim(),
      reg: raw.r || '',
      type: raw.t || '',
      desc: raw.desc || '',
      category: raw.category || '',
      onGround,
      alt,
      gs: raw.gs ?? null,
      track: raw.track ?? raw.true_heading ?? null,
      vs: raw.baro_rate ?? raw.geom_rate ?? null,
      squawk,
      emergency: ['7500', '7600', '7700'].includes(squawk) || (raw.emergency && raw.emergency !== 'none'),
      lat: raw.lat,
      lon: raw.lon,
      dist: distM(ap.lat, ap.lon, raw.lat, raw.lon) / NM,
    };
  }

  async function poll() {
    clearTimeout(state.pollTimer);
    const ap = state.airport;
    if (!ap) return;
    const token = state.token;
    try {
      const res = await fetch(`/api/traffic?lat=${ap.lat}&lon=${ap.lon}&r=${state.radius}`);
      const data = await res.json();
      if (token !== state.token) return;
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      ingest(data);
      state.pollError = '';
    } catch (e) {
      if (token !== state.token) return;
      state.pollError = e.message;
    }
    updateStatus();
    state.pollTimer = setTimeout(poll, document.hidden ? 15000 : POLL_MS);
  }

  function ingest(data) {
    const now = Date.now();
    const ap = state.airport;
    state.source = data.source;
    state.lastUpdate = now;
    $('#src-link').textContent = data.source;
    $('#src-link').href = `https://${data.source}`;

    for (const raw of data.ac) {
      if (/^C/.test(raw.category || '')) continue; // surface vehicles & obstacles
      const n = normalize(raw, ap);
      let a = state.aircraft.get(n.hex);
      if (!a) { a = { trail: [] }; state.aircraft.set(n.hex, a); }
      Object.assign(a, n, { posTime: now - (raw.seen_pos || 0) * 1000, lastSeen: now });
      const last = a.trail[a.trail.length - 1];
      if (!last || distM(last[0], last[1], a.lat, a.lon) > 25) {
        a.trail.push([a.lat, a.lon]);
        if (a.trail.length > 150) a.trail.shift();
      }
    }
    for (const [hex, a] of state.aircraft) {
      if (now - a.lastSeen > STALE_MS) removeAircraft(hex);
    }
    renderTraffic();
  }

  function removeAircraft(hex) {
    const a = state.aircraft.get(hex);
    if (!a) return;
    if (a.marker) acLayer.removeLayer(a.marker);
    if (a.trailLine) trailLayer.removeLayer(a.trailLine);
    state.aircraft.delete(hex);
    if (state.selected === hex) select(null);
  }

  function clearTraffic() {
    clearTimeout(state.pollTimer);
    acLayer.clearLayers();
    trailLayer.clearLayers();
    state.aircraft.clear();
    state.selected = null;
    $('#card').hidden = true;
    $('#traffic tbody').innerHTML = '';
    $('#traffic-count').textContent = '';
  }

  const isTalking = (a) => a.talkUntil > Date.now();
  const visible = (a) => isTalking(a) || (state.ceiling === 0 ? a.onGround : a.onGround || a.alt == null || a.alt < state.ceiling);

  function fmtAlt(a) {
    if (a.onGround) return 'GND';
    if (a.alt == null) return '—';
    return a.alt >= 18000 ? `FL${Math.round(a.alt / 100)}` : a.alt.toLocaleString();
  }
  const vsArrow = (a) => (a.onGround || a.vs == null ? '' : a.vs > 300 ? '↑' : a.vs < -300 ? '↓' : '');

  function ensureMarker(a) {
    if (a.marker) return;
    const icon = L.divIcon({
      className: '',
      iconSize: [26, 26],
      iconAnchor: [13, 13],
      html: `<div class="ac-icon"><div class="rot"><svg viewBox="0 0 32 32"><path d="${a.category === 'A7' ? HELI_PATH : PLANE_PATH}" stroke="#0b0f14" stroke-width="1.2"/></svg></div><div class="tag"></div></div>`,
    });
    a.marker = L.marker([a.lat, a.lon], { icon, keyboard: false, riseOnHover: true });
    a.marker.on('click', (e) => { L.DomEvent.stopPropagation(e); select(a.hex); });
    a.marker.addTo(acLayer);
    const root = a.marker.getElement().firstElementChild;
    a.el = { root, rot: root.querySelector('.rot'), path: root.querySelector('path'), tag: root.querySelector('.tag') };
  }

  function paintMarker(a) {
    const color = cssColor(altColor(a));
    a.el.path.setAttribute('fill', color);
    if (a.track != null) {
      if (a.rot == null) a.rot = a.track;
      else a.rot += ((((a.track - a.rot) % 360) + 540) % 360) - 180; // shortest turn
    }
    a.el.rot.style.transform = `rotate(${a.rot ?? 0}deg) scale(${a.onGround ? 0.72 : 1})`;
    a.el.root.classList.toggle('gnd', a.onGround);
    a.el.root.classList.toggle('parked', a.onGround && !(a.gs > 3));
    a.el.root.classList.toggle('emerg', !!a.emergency);
    a.el.root.classList.toggle('sel', state.selected === a.hex);
    a.el.root.classList.toggle('talking', isTalking(a));
    a.marker.setZIndexOffset(isTalking(a) ? 2000 : state.selected === a.hex ? 1000 : 0);
    const alt = a.onGround ? (a.gs > 5 ? `TAXI ${Math.round(a.gs)}` : '') : `${a.alt != null ? String(Math.round(a.alt / 100)).padStart(3, '0') : '---'}${vsArrow(a)} ${a.gs != null ? Math.round(a.gs) : ''}`;
    a.el.tag.innerHTML = `<b>${esc(a.callsign)}</b> <span>${esc(a.type)}</span>${alt ? `<br>${esc(alt)}` : ''}`;
  }

  function paintTrail(a, show) {
    if (!show || a.trail.length < 2) {
      if (a.trailLine) { trailLayer.removeLayer(a.trailLine); a.trailLine = null; }
      return;
    }
    const color = cssColor(altColor(a));
    const sel = state.selected === a.hex;
    if (!a.trailLine) a.trailLine = L.polyline(a.trail, { interactive: false, weight: 2 }).addTo(trailLayer);
    else a.trailLine.setLatLngs(a.trail);
    a.trailLine.setStyle({ color, opacity: sel ? 0.95 : 0.4, weight: sel ? 3 : 2 });
  }

  function renderTraffic() {
    const list = [];
    for (const a of state.aircraft.values()) {
      const show = visible(a) || state.selected === a.hex;
      if (show) {
        ensureMarker(a);
        paintMarker(a);
        list.push(a);
      } else if (a.marker) {
        acLayer.removeLayer(a.marker);
        a.marker = null;
        a.el = null;
      }
      paintTrail(a, show && (state.trails || state.selected === a.hex));
    }
    list.sort((x, y) => x.dist - y.dist);
    $('#traffic-count').textContent = `${list.length} shown · ${state.aircraft.size} in range`;
    $('#traffic tbody').innerHTML = list.slice(0, 250).map((a) => `
      <tr data-hex="${esc(a.hex)}" class="${state.selected === a.hex ? 'sel' : ''} ${a.emergency ? 'emerg' : ''} ${isTalking(a) ? 'talking' : ''}">
        <td><span class="cs"><span class="swatch" style="--c:${altColor(a)}"></span>${esc(a.callsign)}${isTalking(a) ? '<span class="mic" title="On frequency">●</span>' : ''}</span></td>
        <td class="muted">${esc(a.type || '—')}</td>
        <td class="r">${fmtAlt(a)} <span class="vs">${vsArrow(a)}</span></td>
        <td class="r">${a.gs != null ? Math.round(a.gs) : '—'}</td>
        <td class="r muted">${a.dist.toFixed(1)}</td>
      </tr>`).join('');
    renderCard();
  }

  $('#traffic tbody').addEventListener('click', (e) => {
    const tr = e.target.closest('tr');
    if (!tr) return;
    const hex = tr.dataset.hex;
    select(hex);
    const a = state.aircraft.get(hex);
    if (a) map.panTo(a.marker ? a.marker.getLatLng() : [a.lat, a.lon]);
  });

  function select(hex) {
    state.selected = hex;
    renderTraffic();
    if (!hex) $('#card').hidden = true;
  }

  function renderCard() {
    const a = state.selected && state.aircraft.get(state.selected);
    const card = $('#card');
    if (!a) { card.hidden = true; return; }
    card.hidden = false;
    const vs = a.vs == null || a.onGround ? '—' : `${a.vs > 0 ? '+' : ''}${a.vs.toLocaleString()}`;
    const sq = a.emergency ? `<span class="emerg">${esc(a.squawk || 'EMERG')}</span>` : esc(a.squawk || '—');
    card.innerHTML = `
      <div class="row1"><span class="cs">${esc(a.callsign)}</span><button class="close" aria-label="Close">×</button></div>
      <div class="desc">${esc([a.desc || a.type, a.reg].filter(Boolean).join(' · ') || 'Unknown aircraft')}</div>
      <dl>
        <div><dt>Altitude</dt><dd>${fmtAlt(a)}</dd></div>
        <div><dt>Speed</dt><dd>${a.gs != null ? Math.round(a.gs) + ' kt' : '—'}</dd></div>
        <div><dt>V/S</dt><dd>${vs}</dd></div>
        <div><dt>Track</dt><dd>${a.track != null ? String(Math.round(a.track)).padStart(3, '0') + '°' : '—'}</dd></div>
        <div><dt>Squawk</dt><dd>${sq}</dd></div>
        <div><dt>Distance</dt><dd>${a.dist.toFixed(1)} nm</dd></div>
      </dl>
      <div class="links">
        <a href="https://globe.adsb.lol/?icao=${encodeURIComponent(a.hex)}" target="_blank" rel="noopener">Track on adsb.lol ↗</a>
        ${a.flight ? `<a href="https://www.flightaware.com/live/flight/${encodeURIComponent(a.flight)}" target="_blank" rel="noopener">FlightAware ↗</a>` : ''}
      </div>`;
    card.querySelector('.close').onclick = () => select(null);
  }

  // Dead-reckon positions between polls so traffic moves smoothly.
  let lastFrame = 0;
  function animate(ts) {
    requestAnimationFrame(animate);
    if (ts - lastFrame < 80) return;
    lastFrame = ts;
    const now = Date.now();
    for (const a of state.aircraft.values()) {
      if (!a.marker) continue;
      let { lat, lon } = a;
      if (a.gs > 3 && a.track != null) {
        const dt = Math.min((now - a.posTime) / 1000, 12);
        [lat, lon] = offset(lat, lon, a.track, a.gs * 0.514444 * dt);
      }
      a.marker.setLatLng([lat, lon]);
    }
  }
  requestAnimationFrame(animate);

  // ---------------------------------------------------------------- status

  function setStatus(text, cls) {
    const el = $('#status');
    el.className = `hud top-left ${cls || ''}`;
    $('#status-text').textContent = text;
  }
  function updateStatus() {
    if (!state.airport) return;
    if (state.pollError && (!state.lastUpdate || Date.now() - state.lastUpdate > 15000)) {
      return setStatus(`Traffic unavailable: ${state.pollError}`, 'bad');
    }
    if (!state.lastUpdate) return setStatus('Loading traffic…');
    const ago = Math.round((Date.now() - state.lastUpdate) / 1000);
    setStatus(`${state.aircraft.size} aircraft · ${state.source} · ${ago <= 1 ? 'live' : `${ago}s ago`}`, ago < 10 ? 'ok' : 'bad');
  }
  setInterval(updateStatus, 1000);

  document.addEventListener('visibilitychange', () => { if (!document.hidden && state.airport) poll(); });

  // ---------------------------------------------------------------- controls

  $('#radius').value = String(state.radius);
  $('#ceiling').value = String(state.ceiling === Infinity ? 'Infinity' : state.ceiling);
  if ($('#ceiling').value === '') $('#ceiling').value = '10000';
  $('#trails').checked = state.trails;
  $('#labels').checked = state.tags;
  map.getContainer().classList.toggle('hide-tags', !state.tags);

  $('#radius').addEventListener('change', (e) => {
    state.radius = Number(e.target.value);
    store.set('radius', state.radius);
    if (!state.airport) return;
    ringLayer.clearLayers();
    drawRings();
    poll();
  });
  $('#ceiling').addEventListener('change', (e) => {
    state.ceiling = Number(e.target.value);
    store.set('ceiling', e.target.value === 'Infinity' ? 'Infinity' : state.ceiling);
    renderTraffic();
  });
  $('#trails').addEventListener('change', (e) => { state.trails = e.target.checked; store.set('trails', state.trails); renderTraffic(); });
  $('#labels').addEventListener('change', (e) => {
    state.tags = e.target.checked;
    store.set('tags', state.tags);
    map.getContainer().classList.toggle('hide-tags', !state.tags);
  });
  document.querySelectorAll('.seg button').forEach((b) => b.addEventListener('click', () => setBase(b.dataset.base)));

  // ---------------------------------------------------------------- search

  const searchInput = $('#search');
  const results = $('#results');
  let searchTimer = null;
  let hits = [];
  let active = -1;

  function renderResults() {
    if (!hits.length) { results.hidden = true; return; }
    results.hidden = false;
    results.innerHTML = hits.map((a, i) => `
      <li role="option" data-i="${i}" aria-selected="${i === active}">
        <span class="code">${esc(a.icao || a.ident)}</span>
        <span class="nm">${esc(a.name)}</span>
        <span class="loc">${esc([a.iata, [a.city, a.country].filter(Boolean).join(', ')].filter(Boolean).join(' · '))}</span>
      </li>`).join('');
  }
  function choose(a) {
    if (!a) return;
    hits = [];
    renderResults();
    searchInput.value = '';
    searchInput.blur();
    const code = a.icao || a.ident;
    if (location.hash.slice(1).toUpperCase() === code) selectAirport(code);
    else location.hash = code;
  }
  searchInput.addEventListener('input', () => {
    clearTimeout(searchTimer);
    const q = searchInput.value.trim();
    if (!q) { hits = []; renderResults(); return; }
    searchTimer = setTimeout(async () => {
      try {
        hits = await (await fetch(`/api/search?q=${encodeURIComponent(q)}`)).json();
        active = hits.length ? 0 : -1;
        renderResults();
      } catch {}
    }, 120);
  });
  searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!hits.length) return;
      active = (active + (e.key === 'ArrowDown' ? 1 : -1) + hits.length) % hits.length;
      renderResults();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (hits.length) choose(hits[Math.max(active, 0)]);
      else if (searchInput.value.trim()) { location.hash = searchInput.value.trim().toUpperCase(); searchInput.value = ''; }
    } else if (e.key === 'Escape') {
      hits = []; renderResults(); searchInput.blur();
    }
  });
  results.addEventListener('mousedown', (e) => {
    const li = e.target.closest('li');
    if (li) { e.preventDefault(); choose(hits[Number(li.dataset.i)]); }
  });
  searchInput.addEventListener('blur', () => setTimeout(() => { results.hidden = true; }, 100));
  searchInput.addEventListener('focus', () => { if (hits.length) results.hidden = false; });
  document.addEventListener('keydown', (e) => {
    if (e.key === '/' && document.activeElement !== searchInput && !/INPUT|SELECT|TEXTAREA/.test(document.activeElement.tagName)) {
      e.preventDefault();
      searchInput.focus();
    }
  });

  $('#chips').innerHTML = POPULAR.map((c) => `<button data-code="${c}">${c}</button>`).join('');
  $('#chips').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) location.hash = b.dataset.code; });

  // ---------------------------------------------------------------- live transcription (optional, local Whisper)
  // The server listens to the same LiveATC feeds you're playing, cuts them at the squelch breaks,
  // transcribes each transmission with whisper.cpp and streams the text here. Callsigns in the text
  // are matched to live traffic, and those aircraft are highlighted on the map.

  const TALK_MS = 9000; // how long an aircraft stays highlighted after it's mentioned
  const RECENT_MS = 4 * 60 * 1000; // window for matching bare-number readbacks ("…, 234")
  const tx = {
    available: false,
    enabled: store.get('transcribe', false),
    missing: [],
    es: null,
    key: '',
    status: '',
    recent: new Map(), // mount -> Map(hex -> lastHeard)
    log: [],
    timer: null,
  };

  async function initTranscription() {
    try {
      const s = await (await fetch('/api/transcribe/status')).json();
      tx.available = s.available;
      tx.missing = s.missing || [];
    } catch {}
    const label = $('#tx-toggle');
    const box = $('#transcribe');
    label.hidden = false;
    box.checked = tx.available && tx.enabled;
    box.disabled = !tx.available;
    label.classList.toggle('unavailable', !tx.available);
    label.title = tx.available
      ? 'Transcribe feeds with local Whisper and highlight the aircraft being talked to'
      : `Transcription needs ${tx.missing.join(', ')}. Run: npm run setup-whisper`;
    syncTranscription();
  }

  $('#transcribe').addEventListener('change', (e) => {
    tx.enabled = e.target.checked;
    store.set('transcribe', tx.enabled);
    syncTranscription();
  });
  $('#txlog-clear').addEventListener('click', () => { tx.log = []; renderTxLog(); });

  // (Re)subscribe to the set of feeds that are playing. Debounced: play/stop/retry fire in bursts.
  function syncTranscription() {
    clearTimeout(tx.timer);
    tx.timer = setTimeout(() => {
      const mounts = tx.available && tx.enabled
        ? [...state.players.entries()].filter(([, p]) => p.status !== 'error').map(([m]) => m).sort()
        : [];
      const key = mounts.join(',');
      if (key === tx.key) return renderTxLog();
      tx.key = key;
      tx.es?.close();
      tx.es = null;
      for (const f of state.feeds) setOnAir(f.mount, false);
      if (mounts.length) {
        tx.status = 'Connecting…';
        tx.es = new EventSource(`/api/transcribe/events?mounts=${encodeURIComponent(key)}`);
        tx.es.onmessage = (m) => onTxEvent(JSON.parse(m.data));
        tx.es.onerror = () => { tx.status = 'Reconnecting…'; renderTxLog(); };
      } else {
        tx.status = '';
      }
      renderTxLog();
    }, 250);
  }

  function setOnAir(mount, on) {
    const li = document.querySelector(`.feed[data-mount="${CSS.escape(mount)}"]`);
    if (li) li.classList.toggle('tx-active', on);
  }

  function onTxEvent(ev) {
    if (ev.type === 'status') {
      tx.status = ev.state === 'loading' ? 'Loading Whisper…' : ev.state === 'ready' ? 'Listening' : `Whisper error: ${ev.message}`;
      renderTxLog();
    } else if (ev.type === 'activity') {
      setOnAir(ev.mount, ev.active);
    } else if (ev.type === 'error') {
      tx.status = `${ev.mount}: ${ev.message}`;
      renderTxLog();
    } else if (ev.type === 'transcript') {
      onTranscript(ev);
    }
  }

  function recentOn(mount) {
    const m = tx.recent.get(mount) || new Map();
    const now = Date.now();
    for (const [hex, t] of m) if (now - t > RECENT_MS) m.delete(hex);
    tx.recent.set(mount, m);
    return m;
  }

  function onTranscript(ev) {
    const { extract, match } = window.ATCCallsigns;
    const recent = recentOn(ev.mount);
    const seenHex = new Set();
    const matches = match(extract(ev.text), [...state.aircraft.values()], new Set(recent.keys()))
      // Bare numbers and unknown-airline numbers are noise unless they resolved to an aircraft.
      .filter((m) => m.aircraft || m.cand.kind === 'flight' || m.cand.kind === 'tail')
      // A call and its readback ("Endeavor 5039 … , 5039") resolve to the same aircraft: one chip.
      .filter((m) => !m.aircraft || (!seenHex.has(m.aircraft.hex) && seenHex.add(m.aircraft.hex)));
    const now = Date.now();
    const hit = new Set();
    for (const m of matches) {
      if (!m.aircraft || hit.has(m.aircraft.hex)) continue;
      hit.add(m.aircraft.hex);
      m.aircraft.talkUntil = now + TALK_MS;
      recent.set(m.aircraft.hex, now);
    }
    const feed = state.feeds.find((f) => f.mount === ev.mount);
    tx.log.push({ id: `${ev.at}-${ev.mount}`, at: ev.at, feed: feed?.title || ev.mount, text: ev.text, matches });
    if (tx.log.length > 40) tx.log.shift();
    renderTxLog();
    if (hit.size) renderTraffic();
  }

  function renderTxLog() {
    const panel = $('#txlog');
    const on = tx.available && tx.enabled && !!state.airport && (tx.key || tx.log.length);
    panel.hidden = !on;
    if (!on) return;
    const listening = tx.key ? tx.key.split(',').length : 0;
    $('#txlog-status').textContent = listening
      ? `${tx.status || 'Listening'} · ${listening} feed${listening > 1 ? 's' : ''}`
      : 'Play a feed to transcribe it';
    const { label } = window.ATCCallsigns;
    const fmtTime = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    const items = tx.log.slice(-5);
    $('#txlog-list').innerHTML = items.length
      ? items.map((e) => `
        <li>
          <div class="meta"><time>${fmtTime(e.at)}</time><span class="src">${esc(e.feed)}</span>
            ${e.matches.map((m) => m.aircraft
              ? `<button class="chip hit" data-hex="${esc(m.aircraft.hex)}" title="${esc(m.cand.spoken)}">${esc(m.aircraft.callsign)}</button>`
              : `<span class="chip miss" title="Heard “${esc(m.cand.spoken)}” but no matching aircraft in range">${esc(label(m.cand))}</span>`).join('')}
          </div>
          <div class="text">${esc(e.text)}</div>
        </li>`).join('')
      : '<li class="empty">Waiting for someone to key the mic…</li>';
    const list = $('#txlog-list');
    list.scrollTop = list.scrollHeight;
  }

  $('#txlog-list').addEventListener('click', (e) => {
    const chip = e.target.closest('.chip.hit');
    if (!chip) return;
    const a = state.aircraft.get(chip.dataset.hex);
    if (!a) return;
    select(a.hex);
    map.panTo(a.marker ? a.marker.getLatLng() : [a.lat, a.lon]);
  });

  // Drop the highlight once an aircraft hasn't been mentioned for TALK_MS.
  setInterval(() => {
    const now = Date.now();
    let changed = false;
    for (const a of state.aircraft.values()) {
      if (a.talkUntil && a.talkUntil <= now) { a.talkUntil = 0; changed = true; }
    }
    if (changed) renderTraffic();
  }, 1000);

  // ---------------------------------------------------------------- boot

  setBase(state.base);
  initTranscription();
  window.addEventListener('hashchange', () => selectAirport(location.hash.slice(1)));
  if (location.hash.length > 1) selectAirport(location.hash.slice(1));
  else searchInput.focus();
})();
