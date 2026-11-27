// png-squeeze-01-run-20261127 — lossless PNG re-compressor (pure JS + Node zlib).
// Reads 8 RGBA screenshots from MAKEFUN_INPUT_DIR (default /input), writes the
// smallest lossless re-encode of each to MAKEFUN_OUTPUT_DIR (default /output).
// Deterministic: fixed candidate lists, no clock, no randomness, no env variance.
import { inflateSync, deflateSync, constants as Z } from 'node:zlib';
import { readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const W = 1280;
const H = 720;
const INPUT = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------- CRC32 (PNG polynomial) ----------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// ---------- PNG chunk helpers ----------
function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 4, 'ascii');
  Buffer.from(data).copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}
function ihdr(colourType) {
  const d = Buffer.alloc(13);
  d.writeUInt32BE(W, 0);
  d.writeUInt32BE(H, 4);
  d[8] = 8; d[9] = colourType; d[10] = 0; d[11] = 0; d[12] = 0;
  return chunk('IHDR', d);
}

// ---------- Paeth ----------
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

// ---------- PNG decoder (own implementation, 5 filters) ----------
function decodePng(buf) {
  if (buf[0] !== 137 || buf[1] !== 80 || buf[2] !== 78 || buf[3] !== 71) throw new Error('bad signature');
  let off = 8;
  let width = 0, height = 0, colourType = 0;
  const idat = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0); height = data.readUInt32BE(4); colourType = data[9];
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    off += 12 + len;
  }
  if (colourType !== 6) throw new Error('expected colour type 6 input, got ' + colourType);
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * 4;
  const px = new Uint8Array(width * height * 4);
  let prev = null;
  for (let y = 0; y < height; y++) {
    const row = raw.subarray(y * (stride + 1), (y + 1) * (stride + 1));
    const f = row[0];
    const data = row.subarray(1);
    const out = px.subarray(y * stride, (y + 1) * stride);
    if (f === 0) {
      out.set(data);
    } else if (f === 1) {
      for (let i = 0; i < stride; i++) out[i] = (data[i] - (i >= 4 ? out[i - 4] : 0)) & 255;
    } else if (f === 2) {
      for (let i = 0; i < stride; i++) out[i] = (data[i] - (prev ? prev[i] : 0)) & 255;
    } else if (f === 3) {
      for (let i = 0; i < stride; i++) {
        const l = i >= 4 ? out[i - 4] : 0;
        const u = prev ? prev[i] : 0;
        out[i] = (data[i] - ((l + u) >> 1)) & 255;
      }
    } else if (f === 4) {
      for (let i = 0; i < stride; i++) {
        const l = i >= 4 ? out[i - 4] : 0;
        const u = prev ? prev[i] : 0;
        const ul = (i >= 4 && prev) ? prev[i - 4] : 0;
        out[i] = (data[i] - paeth(l, u, ul)) & 255;
      }
    } else {
      throw new Error('unknown filter ' + f);
    }
    prev = out;
  }
  return px;
}

// ---------- One-pass analysis ----------
function analyze(px) {
  const n = W * H;
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  const rgbFlags = new Map(); // rgb24 -> bit1 seen alpha0, bit2 seen opaque, bit4 seen partial
  let hasPartial = false;
  for (let i = 0; i < n; i++) {
    const r = px[i * 4], g = px[i * 4 + 1], b = px[i * 4 + 2], a = px[i * 4 + 3];
    if (a !== 255) opaque = false;
    if (r !== g || g !== b) grey = false;
    if (!many) {
      const w = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
      const c = counts.get(w) ?? 0;
      counts.set(w, c + 1);
      if (counts.size > 256) { many = true; counts.clear(); }
    }
    const rgb = (r << 16) | (g << 8) | b;
    let fl = rgbFlags.get(rgb) ?? 0;
    if (a === 0) fl |= 1;
    else if (a === 255) fl |= 2;
    else { fl |= 4; hasPartial = true; }
    rgbFlags.set(rgb, fl);
  }
  // Transparent key: exactly one rgb seen only with alpha 0, never opaque, no partial alphas anywhere.
  let key = -1;
  if (!hasPartial) {
    let found = 0;
    for (const [rgb, fl] of rgbFlags) {
      if (fl === 1) { found++; key = rgb; }
    }
    if (found !== 1) key = -1;
  }
  return { opaque, grey, many, counts, key };
}

// ---------- Forward filters ----------
function filterRow(f, cur, prev, bpp, out) {
  const n = cur.length;
  if (f === 0) {
    out.set(cur);
  } else if (f === 1) {
    for (let i = 0; i < n; i++) out[i] = (cur[i] - (i >= bpp ? cur[i - bpp] : 0)) & 255;
  } else if (f === 2) {
    for (let i = 0; i < n; i++) out[i] = (cur[i] - (prev ? prev[i] : 0)) & 255;
  } else if (f === 3) {
    for (let i = 0; i < n; i++) {
      const l = i >= bpp ? cur[i - bpp] : 0;
      const u = prev ? prev[i] : 0;
      out[i] = (cur[i] - ((l + u) >> 1)) & 255;
    }
  } else {
    for (let i = 0; i < n; i++) {
      const l = i >= bpp ? cur[i - bpp] : 0;
      const u = prev ? prev[i] : 0;
      const ul = (i >= bpp && prev) ? prev[i - bpp] : 0;
      out[i] = (cur[i] - paeth(l, u, ul)) & 255;
    }
  }
}
function minsumScore(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) { const v = row[i]; s += v >= 128 ? 256 - v : v; }
  return s;
}
function pairsScore(row) {
  let s = 0;
  for (let i = 0; i + 1 < row.length; i++) if (row[i] !== row[i + 1]) s++;
  return s;
}

// ---------- Growable byte buffer ----------
class GrowBuf {
  constructor() { this.buf = new Uint8Array(1 << 20); this.len = 0; }
  ensure(n) {
    if (this.len + n > this.buf.length) {
      let nl = this.buf.length;
      while (nl < this.len + n) nl *= 2;
      const nb = new Uint8Array(nl);
      nb.set(this.buf.subarray(0, this.len));
      this.buf = nb;
    }
  }
  pushByte(b) { this.ensure(1); this.buf[this.len++] = b; }
  push(a) { this.ensure(a.length); this.buf.set(a, this.len); this.len += a.length; }
  bytes() { return this.buf.subarray(0, this.len); }
}

// ---------- Candidate evaluation for one form ----------
function evaluateForm(samples, stride, bpp, filterNames, meta, results) {
  const streams = new Map();
  for (const name of filterNames) streams.set(name, new GrowBuf());
  const needFilt = filterNames.some((x) => x !== '0');
  const filt = needFilt ? [0, 1, 2, 3, 4].map(() => new Uint8Array(stride)) : null;
  const trial = new Uint8Array(stride + 1);
  for (let y = 0; y < H; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y > 0 ? samples.subarray((y - 1) * stride, y * stride) : null;
    if (needFilt) {
      for (let f = 0; f < 5; f++) filterRow(f, cur, prev, bpp, filt[f]);
    }
    for (const name of filterNames) {
      const s = streams.get(name);
      if (name === '0') {
        s.pushByte(0); s.push(cur);
      } else if (name === 'minsum') {
        let best = 0, bs = Infinity;
        for (let f = 0; f < 5; f++) { const sc = minsumScore(filt[f]); if (sc < bs) { bs = sc; best = f; } }
        s.pushByte(best); s.push(filt[best]);
      } else if (name === 'pairs') {
        let best = 0, bs = Infinity;
        for (let f = 0; f < 5; f++) { const sc = pairsScore(filt[f]); if (sc < bs) { bs = sc; best = f; } }
        s.pushByte(best); s.push(filt[best]);
      } else if (name === 'brute') {
        let best = 0, bl = Infinity;
        const dict = s.bytes().subarray(Math.max(0, s.len - 32768), s.len);
        for (let f = 0; f < 5; f++) {
          trial[0] = f; trial.set(filt[f], 1);
          const c = deflateSync(trial, { level: 4, memLevel: 9, dictionary: dict });
          if (c.length < bl) { bl = c.length; best = f; }
        }
        s.pushByte(best); s.push(filt[best]);
      }
    }
  }
  for (const name of filterNames) {
    const stream = streams.get(name).bytes();
    const comp = deflateSync(stream, { level: 9, memLevel: 8 });
    results.push({
      total: comp.length + 37 + meta.extra,
      stream, comp, strategy: 'default',
      colourType: meta.colourType, plte: meta.plte, trns: meta.trns,
    });
  }
}

// ---------- Per-image solve ----------
function solveImage(px) {
  const an = analyze(px);
  const n = W * H;
  const results = [];

  // --- Palette forms (unique <= 256) ---
  if (!an.many) {
    const entries = [];
    for (const [w, c] of an.counts) {
      entries.push({ w, r: (w >>> 24) & 255, g: (w >>> 16) & 255, b: (w >>> 8) & 255, a: w & 255, c });
    }
    const lum = (e) => 299 * e.r + 587 * e.g + 114 * e.b;
    const byCount = entries.slice().sort((x, y) => (y.c - x.c) || (x.w - y.w));
    const byLum = entries.slice().sort((x, y) => (lum(x) - lum(y)) || (x.w - y.w));
    const orders = [
      { list: byCount, filters: ['0'] },
      { list: byLum, filters: ['0', 'minsum', 'brute'] },
    ];
    for (const { list, filters } of orders) {
      const transparent = list.filter((e) => e.a < 255).sort((x, y) => (x.a - y.a) || (x.w - y.w));
      const opaqueE = list.filter((e) => e.a === 255);
      const order = transparent.concat(opaqueE);
      const indexOf = new Map();
      const plte = Buffer.alloc(order.length * 3);
      const trns = Buffer.alloc(transparent.length);
      order.forEach((e, i) => {
        indexOf.set(e.w, i);
        plte[i * 3] = e.r; plte[i * 3 + 1] = e.g; plte[i * 3 + 2] = e.b;
        if (e.a < 255) trns[i] = e.a;
      });
      const samples = new Uint8Array(n);
      for (let i = 0; i < n; i++) {
        const w = ((px[i * 4] << 24) | (px[i * 4 + 1] << 16) | (px[i * 4 + 2] << 8) | px[i * 4 + 3]) >>> 0;
        samples[i] = indexOf.get(w);
      }
      const extra = (12 + plte.length) + (trns.length > 0 ? 12 + trns.length : 0);
      evaluateForm(samples, W, 1, filters, {
        colourType: 3, plte, trns: trns.length > 0 ? trns : null, extra,
      }, results);
    }
  }

  // --- Channel form ---
  let colourType, trns = null, bpp;
  if (an.grey && (an.opaque || an.key >= 0)) {
    colourType = 0; bpp = 1;
    if (an.key >= 0) { trns = Buffer.from([0, an.key & 255]); }
  } else if (an.grey) {
    colourType = 4; bpp = 2;
  } else if (an.opaque || an.key >= 0) {
    colourType = 2; bpp = 3;
    if (an.key >= 0) {
      trns = Buffer.from([0, (an.key >> 16) & 255, 0, (an.key >> 8) & 255, 0, an.key & 255]);
    }
  } else {
    colourType = 6; bpp = 4;
  }
  const stride = W * bpp;
  const samples = new Uint8Array(n * bpp);
  for (let i = 0; i < n; i++) {
    const r = px[i * 4], g = px[i * 4 + 1], b = px[i * 4 + 2], a = px[i * 4 + 3];
    const o = i * bpp;
    if (bpp === 1) samples[o] = r;
    else if (bpp === 2) { samples[o] = r; samples[o + 1] = a; }
    else if (bpp === 3) { samples[o] = r; samples[o + 1] = g; samples[o + 2] = b; }
    else { samples[o] = r; samples[o + 1] = g; samples[o + 2] = b; samples[o + 3] = a; }
  }
  const extra = trns ? 12 + trns.length : 0;
  evaluateForm(samples, stride, bpp, ['0', 'minsum', 'pairs', 'brute'], {
    colourType, plte: null, trns, extra,
  }, results);

  // --- Winner selection: keep two smallest, retry them with Z_FILTERED ---
  let first = null, second = null;
  for (const r of results) {
    if (!first || r.total < first.total) { second = first; first = r; }
    else if (!second || r.total < second.total) { second = r; }
  }
  for (const cand of [first, second]) {
    if (!cand) continue;
    const compF = deflateSync(cand.stream, { level: 9, memLevel: 8, strategy: Z.Z_FILTERED });
    const totalF = compF.length + 37 + (cand.plte ? 12 + cand.plte.length : 0) + (cand.trns ? 12 + cand.trns.length : 0);
    if (totalF < cand.total) { cand.comp = compF; cand.total = totalF; cand.strategy = 'filtered'; }
  }
  let winner = first;
  for (const r of results) if (r.total < winner.total) winner = r;

  // --- Write winner PNG (signature + IHDR + PLTE? + tRNS? + IDAT + IEND) ---
  const parts = [Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), ihdr(winner.colourType)];
  if (winner.plte) parts.push(chunk('PLTE', winner.plte));
  if (winner.trns) parts.push(chunk('tRNS', winner.trns));
  parts.push(chunk('IDAT', winner.comp));
  parts.push(chunk('IEND', Buffer.alloc(0)));
  return { png: Buffer.concat(parts), bytes: winner.total, colourType: winner.colourType, strategy: winner.strategy };
}

// ---------- Main ----------
for (const id of readdirSync(INPUT).sort()) {
  const px = decodePng(readFileSync(join(INPUT, id, 'image.png')));
  const { png } = solveImage(px);
  mkdirSync(join(OUTPUT, id), { recursive: true });
  writeFileSync(join(OUTPUT, id, 'image.png'), png);
}
