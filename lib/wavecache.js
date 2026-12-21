// Waveforms of big files, kept on disk so they show at once the next time (waves\ in the data folder).
// Small on purpose: half the zoom detail of a fresh waveform and one byte per value on a dB scale
// (under 0.8 dB per step, about a pixel), then compressed: roughly 100 KB per file. Exact levels
// and loudness are stored next to it. The least recently used ones go once the folder passes MAX_BYTES.
// A file: [header length, 4 bytes][header JSON][brotli data: per channel all mins, all maxes, all rms].
'use strict';
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');

const FORMAT = 1;
const MIN_FILE = Number(process.env.SF_WAVE_MIN) || 10e6; // smaller sounds are quick to read again
const MAX_BYTES = 64 * 1024 * 1024;
const EXT = '.wave';

// One signed byte per value: the sign, and 127 steps of 0.76 dB (0 = silence, below about -96 dB).
const STEP_DB = 0.76;
const LEVELS = Float32Array.from({ length: 128 }, (_, i) => (i ? Math.pow(10, ((i - 127) * STEP_DB) / 20) : 0));
function toByte(v) {
  const a = v < 0 ? -v : v;
  if (a < 1.5e-5) return 0;
  const m = Math.max(1, Math.min(127, Math.round(127 + (20 * Math.log10(a)) / STEP_DB)));
  return v < 0 ? -m : m;
}

const cacheFile = (dir, p, size, mtime) => path.join(dir, crypto.createHash('sha1').update(`${p}|${size}|${mtime}`).digest('hex').slice(0, 24) + EXT);

// Peak and rms per channel, the same way the waveform view works them out.
function exactLevels(p) {
  return p.data.map(d => {
    let peak = 0, sq = 0;
    for (let b = 0, k = 0; b < p.nb; b++, k += 3) {
      const a = Math.max(-d[k], d[k + 1]);
      if (a > peak) peak = a;
      sq += d[k + 2] * d[k + 2] * Math.max(1, Math.min(p.bucket, p.frames - b * p.bucket));
    }
    return { peak, rms: Math.sqrt(sq / Math.max(1, p.frames)) };
  });
}

function encode(p) {
  const nb = Math.ceil(p.nb / 2), body = new Int8Array(nb * 3 * p.ch);
  let o = 0;
  for (const d of p.data) for (let k = 0; k < 3; k++) {
    let prev = 0; // stored as differences, which compress better
    for (let b = 0; b < nb; b++) {
      const x = d[b * 6 + k], two = b * 2 + 1 < p.nb, y = two ? d[b * 6 + 3 + k] : x;
      const v = toByte(k === 0 ? Math.min(x, y) : k === 1 ? Math.max(x, y) : Math.sqrt((x * x + y * y) / 2));
      body[o++] = v - prev;
      prev = v;
    }
  }
  const head = Buffer.from(JSON.stringify({ f: FORMAT, bucket: p.bucket * 2, nb, ch: p.ch, frames: p.frames, levels: exactLevels(p), loudness: p.loudness }));
  const len = Buffer.alloc(4);
  len.writeUInt32LE(head.length);
  return Buffer.concat([len, head, zlib.brotliCompressSync(body, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 } })]);
}

// Back to what PeakBuilder.result() gives, plus the exact levels. Throws on a damaged file.
function decode(buf) {
  const n = buf.readUInt32LE(0), h = JSON.parse(buf.toString('utf8', 4, 4 + n));
  if (h.f !== FORMAT) throw new Error('other format');
  const raw = zlib.brotliDecompressSync(buf.subarray(4 + n));
  if (raw.length !== h.nb * 3 * h.ch) throw new Error('wrong size');
  const body = new Int8Array(raw.buffer, raw.byteOffset, raw.length), data = [];
  let o = 0;
  for (let c = 0; c < h.ch; c++) {
    const d = new Float32Array(h.nb * 3);
    for (let k = 0; k < 3; k++) {
      let v = 0;
      for (let b = 0; b < h.nb; b++) {
        v = ((v + body[o++]) << 24) >> 24; // differences wrap around in a byte
        d[b * 3 + k] = v < 0 ? -LEVELS[-v] : LEVELS[v];
      }
    }
    data.push(d);
  }
  const p = { bucket: h.bucket, nb: h.nb, ch: h.ch, frames: h.frames, done: h.nb, data, levels: h.levels };
  if (h.loudness) p.loudness = h.loudness;
  return p;
}

// null when it isn't there (or can't be used).
async function load(file) {
  try {
    const p = decode(await fs.promises.readFile(file));
    fs.promises.stat(file).then(st => { if (Date.now() - st.mtimeMs > 864e5) return fs.promises.utimes(file, new Date(), new Date()); }).catch(() => {}); // recently used ones are kept longest
    return p;
  } catch { return null; }
}

// Called from the waveform worker only, so one place writes and keeps count.
let used = -1; // bytes in the folder; counted on the first save
function save(file, peaks, max = MAX_BYTES) {
  const dir = path.dirname(file), data = encode(peaks), tmp = file + '.part';
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
  used = used < 0 ? prune(dir, max) : used + data.length;
  if (used > max) used = prune(dir, max);
}

// Over the limit: the least recently used go until the folder is back to 80% of it. Returns the bytes left.
function prune(dir, max = MAX_BYTES) {
  const list = [];
  for (const f of fs.readdirSync(dir)) {
    const p = path.join(dir, f);
    try {
      if (f.endsWith('.part')) { fs.unlinkSync(p); continue; } // left by a crash
      if (!f.endsWith(EXT)) continue;
      const st = fs.statSync(p);
      list.push({ p, t: st.mtimeMs, size: st.size });
    } catch {}
  }
  let total = list.reduce((t, x) => t + x.size, 0);
  if (total <= max) return total;
  for (const x of list.sort((a, b) => a.t - b.t)) {
    if (total <= max * 0.8) break;
    try { fs.unlinkSync(x.p); total -= x.size; } catch {}
  }
  return total;
}

module.exports = { MIN_FILE, MAX_BYTES, cacheFile, encode, decode, load, save, prune };
