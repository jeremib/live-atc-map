// Optional live transcription of LiveATC feeds with a local whisper.cpp server.
//
//   LiveATC stream ──fetch──▶ ffmpeg (MP3 → 16 kHz mono PCM) ──▶ Segmenter (squelch / energy VAD)
//        ──one WAV per transmission──▶ whisper-server (Metal) ──text──▶ subscribers (SSE)
//
// Requirements (see README): `brew install whisper-cpp ffmpeg` and a ggml model in ./models.
import { spawn, execFileSync } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import path from 'node:path';

const SAMPLE_RATE = 16000;
const FRAME = 320; // 20 ms
const FRAME_MS = 20;

// Biases Whisper toward ATC phraseology and digits instead of spelled-out numbers.
const PROMPT =
  'Kennedy Tower, Delta 1528, runway 4 left, cleared for takeoff. JetBlue 615, contact departure 135.9. ' +
  'American 22, taxi via Alpha, Bravo, hold short runway 31 left. United 1187 heavy, wind 110 at 9. ' +
  'November 123AB, Cessna 3 Alpha Bravo, Southwest 2441, Endeavor 5301, Speedbird 117, FedEx 1402.';

// Phrases Whisper tends to invent from static or silence.
const JUNK = /^(thank you\.?|thanks for watching!?|you|bye\.?|okay\.?|\.+|uh\.?|um\.?)$/i;

// Whisper's confidence scores don't separate radio noise from speech (no_speech_prob is always 0 in
// whisper.cpp), so relevance is judged by content instead: real ATC traffic always carries a number,
// standard phraseology, an airline name or a phonetic letter. Invented sentences ("I use the floor,
// but I have just a weekly shoot") have none of these.
await import('../public/callsign.js');
const AIRLINE_WORDS = Object.keys(globalThis.ATCCallsigns.AIRLINES).map((k) => k.replace(/ /g, '\\s+'));
const ATC_WORDS = [
  'runway', 'taxi', 'cleared?', 'clear', 'takeoff', 'land(ing)?', 'line\\s+up', 'hold(ing)?', 'short', 'contact', 'monitor',
  'tower', 'ground', 'approach', 'departure', 'center', 'clearance', 'delivery', 'ramp', 'gate', 'heading', 'climb',
  'descend', 'maintain', 'altitude', 'flight\\s+level', 'squawk', 'ident', 'traffic', 'knots', 'speed', 'wind',
  'altimeter', 'ils', 'rnav', 'visual', 'go\\s+around', 'missed', 'frequency', 'roger', 'wilco', 'affirm(ative)?',
  'negative', 'unable', 'say\\s+again', 'good\\s+day', 'heavy', 'super', 'pushback', 'push', 'information', 'atis',
  'alpha', 'bravo', 'charlie', 'echo', 'foxtrot', 'golf', 'hotel', 'india', 'juliet', 'kilo', 'lima', 'mike', 'november',
  'oscar', 'papa', 'quebec', 'romeo', 'sierra', 'tango', 'uniform', 'victor', 'whiskey', 'x-?ray', 'yankee', 'zulu',
  'niner', 'final', 'downwind', 'base', 'pattern', 'midfield', 'cessna', 'piper',
];
const RELEVANT = new RegExp(`\\d|\\b(${[...ATC_WORDS, ...AIRLINE_WORDS].join('|')})\\b`, 'i');

// ---------------------------------------------------------------- locating whisper.cpp

function which(cmd) {
  try {
    return execFileSync('/usr/bin/which', [cmd], { encoding: 'utf8', env: { ...process.env, PATH: `${process.env.PATH}:/opt/homebrew/bin:/usr/local/bin` } }).trim() || null;
  } catch {
    return null;
  }
}

function locate(root) {
  const bin = process.env.WHISPER_SERVER || which('whisper-server');
  const ffmpeg = which('ffmpeg');
  let model = process.env.WHISPER_MODEL || null;
  const dir = path.join(root, 'models');
  if (!model && existsSync(dir)) {
    // Prefer the largest ggml model present (better accuracy); skip partial downloads.
    const files = readdirSync(dir).filter((f) => /^ggml-.*\.bin$/.test(f)).map((f) => path.join(dir, f));
    files.sort((a, b) => statSync(b).size - statSync(a).size);
    model = files[0] || null;
  }
  const missing = [];
  if (!bin) missing.push('whisper-server (brew install whisper-cpp)');
  if (!ffmpeg) missing.push('ffmpeg (brew install ffmpeg)');
  if (!model || !existsSync(model)) missing.push('a Whisper model in ./models (npm run setup-whisper)');
  return { bin, ffmpeg, model, missing };
}

// ---------------------------------------------------------------- squelch-aware segmentation

export class Segmenter extends EventEmitter {
  constructor({ minThreshold = 0.012, hangMs = 500, preMs = 240, minMs = 450, maxMs = 12000 } = {}) {
    super();
    Object.assign(this, { minThreshold, hangFrames: hangMs / FRAME_MS, preFrames: preMs / FRAME_MS, minFrames: minMs / FRAME_MS, maxFrames: maxMs / FRAME_MS });
    this.leftover = Buffer.alloc(0);
    this.floor = 0;
    this.preroll = [];
    this.frames = null; // non-null while a transmission is in progress
    this.loud = 0;
    this.quiet = 0;
    this.voiced = 0;
  }

  push(chunk) {
    let buf = this.leftover.length ? Buffer.concat([this.leftover, chunk]) : chunk;
    const usable = buf.length - (buf.length % (FRAME * 2));
    for (let off = 0; off < usable; off += FRAME * 2) {
      const frame = new Int16Array(FRAME);
      let sum = 0;
      for (let k = 0; k < FRAME; k++) {
        const v = buf.readInt16LE(off + k * 2);
        frame[k] = v;
        sum += (v / 32768) ** 2;
      }
      this.frame(frame, Math.sqrt(sum / FRAME));
    }
    this.leftover = Buffer.from(buf.subarray(usable));
  }

  frame(frame, rms) {
    const threshold = Math.max(this.minThreshold, this.floor * 3);
    const loud = rms >= threshold;
    if (!this.frames) {
      this.floor = this.floor * 0.995 + rms * 0.005; // background hiss level, tracked between transmissions
      this.preroll.push(frame);
      if (this.preroll.length > this.preFrames) this.preroll.shift();
      this.loud = loud ? this.loud + 1 : 0;
      if (this.loud >= 2) {
        this.frames = [...this.preroll];
        this.preroll = [];
        this.quiet = 0;
        this.voiced = this.loud;
        this.startedAt = Date.now() - this.frames.length * FRAME_MS;
        this.emit('start');
      }
      return;
    }
    this.frames.push(frame);
    if (loud) { this.quiet = 0; this.voiced++; } else this.quiet++;
    if (this.quiet >= this.hangFrames || this.frames.length >= this.maxFrames) this.finish();
  }

  finish() {
    const frames = this.frames;
    this.frames = null;
    this.loud = 0;
    // Keep ~200 ms of the trailing silence so the last word isn't clipped.
    const keep = frames.length - Math.max(0, this.quiet - 10);
    if (this.voiced >= this.minFrames) {
      const pcm = new Int16Array(keep * FRAME);
      for (let i = 0; i < keep; i++) pcm.set(frames[i], i * FRAME);
      this.emit('segment', { pcm, startedAt: this.startedAt, durationMs: keep * FRAME_MS });
    }
    this.emit('end');
  }
}

export function toWav(pcm) {
  const data = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVE', 8);
  h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(SAMPLE_RATE, 24); h.writeUInt32LE(SAMPLE_RATE * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36); h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

export function cleanTranscript(text) {
  const t = String(text || '').replace(/\[[^\]]*\]|\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim();
  return !t || JUNK.test(t) || !RELEVANT.test(t) ? '' : t;
}

// ---------------------------------------------------------------- whisper-server process

class WhisperServer extends EventEmitter {
  constructor({ bin, model, port }) {
    super();
    Object.assign(this, { bin, model, port, proc: null, ready: null, queue: Promise.resolve() });
  }

  ensure() {
    if (this.ready) return this.ready;
    this.ready = (async () => {
      const args = ['-m', this.model, '--host', '127.0.0.1', '--port', String(this.port), '-l', 'en', '-nt', '--prompt', PROMPT];
      console.log(`Starting whisper-server (${path.basename(this.model)}) on :${this.port}`);
      this.proc = spawn(this.bin, args, { stdio: ['ignore', 'ignore', 'pipe'] });
      let log = '';
      this.proc.stderr.on('data', (d) => { log = (log + d).slice(-2000); });
      this.proc.on('exit', (code) => {
        if (code) console.error(`whisper-server exited (${code}): ${log.split('\n').slice(-4).join(' | ')}`);
        this.proc = null;
        this.ready = null;
      });
      const deadline = Date.now() + 90000;
      while (Date.now() < deadline) {
        if (!this.proc) throw new Error('whisper-server failed to start');
        try {
          const r = await fetch(`http://127.0.0.1:${this.port}/`, { signal: AbortSignal.timeout(1000) });
          if (r.ok) return true;
        } catch {}
        await new Promise((r) => setTimeout(r, 400));
      }
      throw new Error('whisper-server did not become ready');
    })();
    this.ready.catch(() => { this.ready = null; });
    return this.ready;
  }

  // One request at a time: whisper-server processes serially anyway, and this keeps latency predictable.
  transcribe(pcm) {
    const job = this.queue.then(async () => {
      await this.ensure();
      const form = new FormData();
      form.append('file', new Blob([toWav(pcm)], { type: 'audio/wav' }), 'tx.wav');
      form.append('response_format', 'json');
      form.append('temperature', '0.0');
      const res = await fetch(`http://127.0.0.1:${this.port}/inference`, { method: 'POST', body: form, signal: AbortSignal.timeout(30000) });
      if (!res.ok) throw new Error(`whisper-server HTTP ${res.status}`);
      return (await res.json()).text || '';
    });
    this.queue = job.catch(() => {});
    return job;
  }

  stop() {
    this.proc?.kill();
  }
}

// ---------------------------------------------------------------- one listener per LiveATC feed

class FeedTap extends EventEmitter {
  constructor(mount, ffmpegBin, whisper) {
    super();
    Object.assign(this, { mount, ffmpegBin, whisper, running: false, ctrl: null, ff: null, active: false });
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.loop();
  }

  async loop() {
    let backoff = 2000;
    while (this.running) {
      const startedAt = Date.now();
      try {
        await this.listenOnce();
      } catch (e) {
        if (this.running) this.emit('event', { type: 'error', mount: this.mount, message: e.message });
      }
      if (!this.running) break;
      if (Date.now() - startedAt > 60000) backoff = 2000;
      await new Promise((r) => setTimeout(r, backoff));
      backoff = Math.min(backoff * 2, 30000);
    }
  }

  async listenOnce() {
    const seg = new Segmenter();
    seg.on('start', () => this.setActive(true));
    seg.on('end', () => this.setActive(false));
    seg.on('segment', (s) => this.handleSegment(s));

    this.ctrl = new AbortController();
    // Don't send a browser User-Agent: LiveATC's edge resets non-browser TLS clients that claim to be browsers.
    const res = await fetch(`https://d.liveatc.net/${this.mount}?nocache=${Date.now()}`, { signal: this.ctrl.signal });
    if (!res.ok || !res.body) throw new Error(`stream HTTP ${res.status}`);

    const ff = spawn(this.ffmpegBin, ['-nostdin', '-loglevel', 'error', '-i', 'pipe:0', '-ac', '1', '-ar', String(SAMPLE_RATE), '-f', 's16le', 'pipe:1']);
    this.ff = ff;
    ff.stdout.on('data', (d) => seg.push(d));
    ff.stdin.on('error', () => {});
    const closed = new Promise((r) => ff.on('close', r));

    try {
      for await (const chunk of res.body) {
        if (!this.running) break;
        if (!ff.stdin.write(chunk)) await new Promise((r) => ff.stdin.once('drain', r));
      }
    } finally {
      ff.stdin.end();
      ff.kill();
      await closed;
      this.setActive(false);
    }
    if (this.running) throw new Error('stream ended');
  }

  setActive(active) {
    if (this.active === active) return;
    this.active = active;
    this.emit('event', { type: 'activity', mount: this.mount, active });
  }

  async handleSegment({ pcm, startedAt, durationMs }) {
    try {
      const t0 = Date.now();
      const text = cleanTranscript(await this.whisper.transcribe(pcm));
      if (!text || !this.running) return;
      this.emit('event', { type: 'transcript', mount: this.mount, text, at: startedAt, durationMs, latencyMs: Date.now() - t0 });
    } catch (e) {
      this.emit('event', { type: 'error', mount: this.mount, message: e.message });
    }
  }

  stop() {
    this.running = false;
    this.ctrl?.abort();
    this.ff?.kill();
  }
}

// ---------------------------------------------------------------- hub: shares taps across browser tabs

export function createTranscriptionHub({ root, port = Number(process.env.WHISPER_PORT) || 8178 }) {
  const found = locate(root);
  const available = found.missing.length === 0;
  const whisper = available ? new WhisperServer({ bin: found.bin, model: found.model, port }) : null;
  const taps = new Map(); // mount -> { tap, subs: Set<fn>, stopTimer }

  const kill = () => { whisper?.stop(); for (const { tap } of taps.values()) tap.stop(); };
  process.on('exit', kill);
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { kill(); process.exit(0); });

  return {
    status() {
      return {
        available,
        model: found.model ? path.basename(found.model) : null,
        missing: found.missing,
      };
    },

    subscribe(mounts, send) {
      if (!available) throw new Error(`Transcription unavailable: missing ${found.missing.join(', ')}`);
      send({ type: 'status', state: 'loading' });
      whisper.ensure().then(
        () => send({ type: 'status', state: 'ready' }),
        (e) => send({ type: 'status', state: 'error', message: e.message }),
      );
      for (const mount of mounts) {
        let entry = taps.get(mount);
        if (!entry) {
          const tap = new FeedTap(mount, found.ffmpeg, whisper);
          entry = { tap, subs: new Set(), stopTimer: null };
          tap.on('event', (ev) => { for (const fn of entry.subs) fn(ev); });
          taps.set(mount, entry);
          tap.start();
        }
        clearTimeout(entry.stopTimer);
        entry.subs.add(send);
      }
      return () => {
        for (const mount of mounts) {
          const entry = taps.get(mount);
          if (!entry) continue;
          entry.subs.delete(send);
          if (entry.subs.size === 0) {
            // Grace period: the page re-subscribes whenever the set of playing feeds changes.
            entry.stopTimer = setTimeout(() => { entry.tap.stop(); taps.delete(mount); }, 8000);
          }
        }
      };
    },
  };
}

export { WhisperServer, locate };
