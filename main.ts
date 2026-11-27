// png-squeeze-01-run-20261127 — Stage 1 (Tier 0 core).
// Lossless PNG re-encoder: best colour form + best filter choice per image,
// arbitrated by real zlib-9 size, then Tier-0 deflate best-of
// (memLevel 8/9 x strategy default/filtered). Pure Node built-ins only.
// Deterministic: no clock, no randomness, fixed work budgets, explicit tie-breaks.
// Plain JavaScript in a .ts file (erasable-syntax safe for Node 22 type stripping).
import { readdirSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync, constants as zconst } from 'node:zlib';

// ---------------------------------------------------------------- PNG codec
const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function adler32(bytes) {
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) { a += bytes[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

function pngOf(chunks) {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) { out.set(cur); return; }
  if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
    return;
  }
  if (type === 2) {
    if (prev === null) { out.set(cur); return; }
    for (let i = 0; i < n; i++) out[i] = cur[i] - prev[i];
    return;
  }
  if (type === 3) {
    for (let i = 0; i < n; i++) {
      out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
    }
    return;
  }
  for (let i = 0; i < n; i++) {
    const a = i >= bpp ? cur[i - bpp] : 0;
    const b = prev === null ? 0 : prev[i];
    const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
    out[i] = cur[i] - paeth(a, b, c);
  }
}

// Decode a PNG the contest reads (colour types 0/2/3/4/6, depth 8, no interlace)
// into { width, height, rgba }. Throws on anything unreadable.
function decodePng(bytes) {
  if (bytes.length < 8 || SIGNATURE.some((b, i) => bytes[i] !== b)) throw new Error('bad PNG signature');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null, palette = null, trns = null;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    if (at + 12 > bytes.length) throw new Error('short chunk');
    const len = view.getUint32(at);
    if (len > 0x7fffffff || at + 12 + len > bytes.length) throw new Error('chunk overruns file');
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) throw new Error(type + ' CRC');
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      if (header !== null || len !== 13) throw new Error('bad IHDR');
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), depth: data[8], colourType: data[9] };
      if (header.depth !== 8 || !Object.hasOwn(CHANNELS, header.colourType)) throw new Error('bad depth/type');
      if (data[12] !== 0) throw new Error('interlaced');
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      ended = true;
    } else {
      throw new Error('unread chunk ' + type);
    }
  }
  if (!ended || idat.length === 0 || header === null) throw new Error('missing IEND/IDAT/IHDR');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { maxOutputLength: expected + 1 });
  if (raw.length !== expected) throw new Error('inflate length ' + raw.length + ' != ' + expected);
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) throw new Error('filter ' + ft);
    const src = y * (stride + 1) + 1;
    const o = y * stride, p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3];
      lut[e * 4 + 1] = palette[e * 3 + 1];
      lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) throw new Error('palette index ' + e);
      rgba[d] = lut[e * 4]; rgba[d + 1] = lut[e * 4 + 1]; rgba[d + 2] = lut[e * 4 + 2]; rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------- analyse
// One pass: opaque, grey, distinct colours (null once > 256), transparent key.
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true, grey = true, many = false;
  const counts = new Map();
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  let colours = null;
  if (!many) {
    colours = [...counts.keys()].map((c) => {
      const b = new Uint8Array(Uint32Array.of(c).buffer);
      return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
    });
  }
  // Single fully-transparent value usable as a tRNS key, or null.
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) { key = -2; break; }
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) { key = -2; break; }
  }
  let tkey = null;
  if (key >= 0) {
    let ok = true;
    for (let d = 0; d < rgba.length; d += 4) {
      if (rgba[d + 3] !== 255) continue;
      const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
      if (v === key) { ok = false; break; }
    }
    if (ok) tkey = key;
  }
  return { opaque, grey, colours, tkey };
}

function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}

// Palette form: transparent entries first (alpha asc), then count desc, word asc.
function paletteForm(rgba, colours) {
  const entries = [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

// Forms for an image, per the joint plan (palette only when <=256 colours and not
// grey; grey -> channel form only; else the single channel form, tRNS key when any).
function formsOf(rgba, a) {
  const forms = [];
  if (a.colours !== null && !a.grey) {
    forms.push(paletteForm(rgba, a.colours));
    return forms;
  }
  let ct, trns = null;
  if (a.grey) {
    ct = a.opaque || a.tkey !== null ? 0 : 4;
    if (a.tkey !== null) trns = Uint8Array.of(0, a.tkey);
  } else {
    ct = a.opaque || a.tkey !== null ? 2 : 6;
    if (a.tkey !== null) trns = Uint8Array.of(0, a.tkey >>> 16, 0, (a.tkey >>> 8) & 0xff, 0, a.tkey & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns });
  return forms;
}

// ---------------------------------------------------------------- filtering
const BRUTE_CONTEXT = 32768;

function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) { seen[pair] = stamp; n++; }
  }
  return n;
}

// Build the filter candidates for one form. Returns [{ name, raw }] in fixed
// arbitration order: fixed 0, fixed 4, pairs, brute (grey only). Palette: [0] only.
function filterCandidates(form, width, height) {
  const { samples, bpp } = form;
  const stride = width * bpp;
  const size = height * (stride + 1);
  const out = [];
  if (form.colourType === 3) {
    const raw = new Uint8Array(size);
    for (let y = 0; y < height; y++) {
      raw[y * (stride + 1)] = 0;
      raw.set(samples.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
    }
    out.push({ name: 'fixed0', raw });
    return out;
  }
  const trial = [];
  for (let t = 0; t < 5; t++) trial.push(new Uint8Array(stride));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  const raws = { fixed0: new Uint8Array(size), fixed4: new Uint8Array(size), pairs: new Uint8Array(size) };
  const brute = form.bpp === 1 ? new Uint8Array(size) : null;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    for (let t = 0; t < 5; t++) filterRow(t, cur, prev, bpp, trial[t]);
    raws.fixed0[at] = 0;
    raws.fixed0.set(trial[0], at + 1);
    raws.fixed4[at] = 4;
    raws.fixed4.set(trial[4], at + 1);
    let bestT = 0, bestP = Infinity;
    for (let t = 0; t < 5; t++) {
      const p = pairsOf(trial[t], seen, ++stamp);
      if (p < bestP) { bestP = p; bestT = t; }
    }
    raws.pairs[at] = bestT;
    raws.pairs.set(trial[bestT], at + 1);
    if (brute !== null) {
      const before = raws.pairs.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
      let type = 0, best = Infinity;
      for (let t = 0; t < 5; t++) {
        const row = new Uint8Array(stride + 1);
        row[0] = t;
        row.set(trial[t], 1);
        const len = deflateSync(row, before.length === 0
          ? { level: 4, memLevel: 9 }
          : { level: 4, memLevel: 9, dictionary: before }).length;
        if (len < best) { best = len; type = t; }
      }
      brute[at] = type;
      brute.set(trial[type], at + 1);
    }
  }
  out.push({ name: 'fixed0', raw: raws.fixed0 });
  out.push({ name: 'fixed4', raw: raws.fixed4 });
  out.push({ name: 'pairs', raw: raws.pairs });
  if (brute !== null) out.push({ name: 'brute', raw: brute });
  return out;
}

const chunkBytes = (form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

// Tier-0 deflate best-of on one filtered stream: memLevel 8/9 x default, plus
// FILTERED strategy for RGB/RGBA channel forms. Returns the smallest zlib stream.
function tier0(raw, bpp) {
  let best = null;
  const opts = [
    { level: 9, memLevel: 9, strategy: zconst.Z_DEFAULT_STRATEGY },
    { level: 9, memLevel: 8, strategy: zconst.Z_DEFAULT_STRATEGY },
  ];
  if (bpp >= 3) opts.push({ level: 9, memLevel: 9, strategy: zconst.Z_FILTERED });
  for (const o of opts) {
    const z = deflateSync(raw, o);
    if (best === null || z.length < best.length) best = z;
  }
  return best;
}

function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// Paeth RGBA fallback (the house-baseline path): always valid, ~420 pts.
function paethRgbaPng(rgba, width, height) {
  const stride = width * 4;
  const raw = new Uint8Array(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const cur = rgba.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : rgba.subarray((y - 1) * stride, y * stride);
    raw[y * (stride + 1)] = 4;
    filterRow(4, cur, prev, 4, raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
  }
  const z = deflateSync(raw, { level: 9, memLevel: 9, strategy: zconst.Z_DEFAULT_STRATEGY });
  return pngOf([
    ['IHDR', ihdrOf(width, height, 6)],
    ['IDAT', new Uint8Array(z)],
    ['IEND', new Uint8Array(0)],
  ]);
}

// ---------------------------------------------------------------- Stage 2 custom DEFLATE
// "zopfli-lite": hash-chain LZ77 (3-byte hash, chain depth 512, longest-match
// pick, row-distance candidates), length-based lazy greedy with a cost tie-break
// (len2), 2 Huffman iterations with Laplace-smoothed costs, 256 KiB row-aligned
// blocks (hash chains survive block boundaries, only Huffman tables reset),
// per-block dynamic/fixed/stored by exact bit count. Tier 2 (forward DP) was
// built and ablated but DELETED: ~1.1% smaller at ~10x the time (i002 alone
// took 32.7 s). Per-image fallback: the custom stream replaces Tier 0 only
// when strictly smaller in actual bytes. Deterministic: fixed budgets only,
// no clock, no randomness; explicit comparators on every sort.
// zopfli-lite DEFLATE encoder — test module (ported into main.ts once validated).
// Pure JS, deterministic: no clock, no randomness, fixed budgets only.
// Lessons baked in (all measured on the practice set):
//  - longest-match selection (min-cost-among-4-longest loses ~20%)
//  - length-based lazy (zlib-style: defer iff match at i+1 is strictly longer)
//  - Laplace (+1) smoothing of iteration-2 costs (unseen symbols must not cost 0)
//  - extra-bits COUNTS (not values) in every bit-cost computation

// ---------------------------------------------------------------- tables
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

const LEN_SYM = new Int32Array(259);
const LEN_EXT = new Int32Array(259);
for (let len = 3; len <= 258; len++) {
  if (len === 258) { LEN_SYM[len] = 285; LEN_EXT[len] = 0; continue; }
  let s = 0;
  while (s < 28 && LEN_BASE[s + 1] <= len) s++;
  LEN_SYM[len] = 257 + s;
  LEN_EXT[len] = len - LEN_BASE[s];
}
const DIST_SYM = new Int32Array(32769);
const DIST_EXT = new Int32Array(32769);
for (let d = 1; d <= 32768; d++) {
  let s = 0;
  while (s < 29 && DIST_BASE[s + 1] <= d) s++;
  DIST_SYM[d] = s;
  DIST_EXT[d] = d - DIST_BASE[s];
}

const FIXED_LIT_LEN = new Uint8Array(288);
for (let s = 0; s < 288; s++) FIXED_LIT_LEN[s] = s < 144 ? 8 : s < 256 ? 9 : s < 280 ? 7 : 8;
const FIXED_DIST_LEN = 5;

// ---------------------------------------------------------------- Huffman (length-limited, zlib gen_bitlen style)
function reverseBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) { r = (r << 1) | (code & 1); code >>>= 1; }
  return r;
}

// freq: counts. Returns Uint8Array lengths (0 = unused). Deterministic.
function huffmanLengths(freq, maxLen) {
  const n = freq.length;
  const len = new Uint8Array(n);
  const syms = [];
  for (let s = 0; s < n; s++) if (freq[s] > 0) syms.push(s);
  if (syms.length === 0) return len;
  if (syms.length === 1) { len[syms[0]] = 1; return len; }
  const nf = new Float64Array(2 * n);
  const parent = new Int32Array(2 * n).fill(-1);
  const left = new Int32Array(2 * n).fill(-1);
  const right = new Int32Array(2 * n).fill(-1);
  for (let s = 0; s < n; s++) nf[s] = freq[s];
  const heap = [...syms];
  const less = (a, b) => nf[a] < nf[b] || (nf[a] === nf[b] && a < b);
  const siftDown = (j0) => {
    let j = j0;
    for (;;) {
      let m = j;
      const l = 2 * j + 1, r = l + 1;
      if (l < heap.length && less(heap[l], heap[m])) m = l;
      if (r < heap.length && less(heap[r], heap[m])) m = r;
      if (m === j) break;
      const t = heap[j]; heap[j] = heap[m]; heap[m] = t; j = m;
    }
  };
  for (let i = (heap.length >> 1) - 1; i >= 0; i--) siftDown(i);
  const pop = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length > 0) { heap[0] = last; siftDown(0); }
    return top;
  };
  const push = (v) => {
    heap.push(v);
    let j = heap.length - 1;
    while (j > 0) {
      const p = (j - 1) >> 1;
      if (!less(heap[j], heap[p])) break;
      const t = heap[j]; heap[j] = heap[p]; heap[p] = t; j = p;
    }
  };
  let next = n;
  while (heap.length > 1) {
    const a = pop(), b = pop();
    nf[next] = nf[a] + nf[b];
    left[next] = a; right[next] = b;
    parent[a] = next; parent[b] = next;
    push(next);
    next++;
  }
  const root = heap[0];
  const depth = new Int32Array(2 * n);
  const byDepth = [[root]];
  const bfs = [root];
  depth[root] = 0;
  for (let qi = 0; qi < bfs.length; qi++) {
    const u = bfs[qi];
    for (const v of [left[u], right[u]]) {
      if (v < 0) continue;
      depth[v] = depth[u] + 1;
      bfs.push(v);
      while (byDepth.length <= depth[v]) byDepth.push([]);
      byDepth[depth[v]].push(v);
    }
  }
  const blCount = new Int32Array(maxLen + 1);
  let overflow = 0;
  const nodeLen = new Int32Array(2 * n);
  for (let d = 1; d < byDepth.length; d++) {
    for (const u of byDepth[d]) {
      let bits = nodeLen[parent[u]] + 1;
      if (bits > maxLen) { bits = maxLen; overflow++; }
      nodeLen[u] = bits;
      if (u < n && freq[u] > 0) blCount[bits]++;
    }
  }
  if (overflow > 0) {
    let guard = 0;
    while (overflow > 0 && guard++ < 100000) {
      let bits = maxLen - 1;
      while (bits > 0 && blCount[bits] === 0) bits--;
      if (bits === 0 || blCount[maxLen] === 0) break;
      blCount[bits]--;
      blCount[bits + 1] += 2;
      blCount[maxLen]--;
      overflow -= 2;
    }
    if (overflow !== 0) throw new Error('huffman overflow fix failed, overflow=' + overflow);
  }
  const sorted = [...syms].sort((a, b) => freq[a] - freq[b] || a - b);
  let k = 0;
  for (let bits = maxLen; bits >= 1; bits--) {
    for (let j = 0; j < blCount[bits]; j++) len[sorted[k++]] = bits;
  }
  if (k !== syms.length) throw new Error('huffman reassign mismatch ' + k + ' vs ' + syms.length);
  return len;
}

function canonicalCodes(len, maxLen) {
  const n = len.length;
  const blCount = new Int32Array(maxLen + 1);
  for (let s = 0; s < n; s++) if (len[s] > 0) blCount[len[s]]++;
  const nextCode = new Int32Array(maxLen + 1);
  let code = 0;
  for (let b = 1; b <= maxLen; b++) { code = (code + blCount[b - 1]) << 1; nextCode[b] = code; }
  const codes = new Int32Array(n);
  const rev = new Int32Array(n);
  for (let s = 0; s < n; s++) {
    if (len[s] === 0) continue;
    codes[s] = nextCode[len[s]]++;
    rev[s] = reverseBits(codes[s], len[s]);
  }
  return { codes, rev };
}

// ---------------------------------------------------------------- bit writer
class BitWriter {
  constructor(size) {
    this.buf = new Uint8Array(size);
    this.pos = 0;
    this.acc = 0;
    this.nbits = 0;
  }
  grow(need) {
    const nl = Math.max(this.buf.length * 2, this.pos + need + 1024);
    const nb = new Uint8Array(nl);
    nb.set(this.buf.subarray(0, this.pos), 0);
    this.buf = nb;
  }
  put(val, n) {
    if (this.pos + 4 >= this.buf.length) this.grow(4);
    this.acc |= (val << this.nbits);
    this.nbits += n;
    while (this.nbits >= 8) {
      this.buf[this.pos++] = this.acc & 0xff;
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  align() {
    if (this.nbits > 0) {
      this.buf[this.pos++] = this.acc & 0xff;
      this.acc = 0;
      this.nbits = 0;
    }
  }
  writeBytes(u8) {
    if (this.nbits !== 0) throw new Error('writeBytes unaligned');
    if (this.pos + u8.length > this.buf.length) this.grow(u8.length);
    this.buf.set(u8, this.pos);
    this.pos += u8.length;
  }
  get bits() { return this.pos * 8 + this.nbits; }
  finish() { this.align(); return this.buf.subarray(0, this.pos); }
}


// ---------------------------------------------------------------- LZ77 search
function hash3(data, i) {
  return (Math.imul((data[i] << 16) | (data[i + 1] << 8) | data[i + 2], 2654435761) >>> 16) & 0xffff;
}

function matchLen(data, a, b, maxLen) {
  let len = 0;
  while (len + 4 <= maxLen) {
    const x = data[a + len] | (data[a + len + 1] << 8) | (data[a + len + 2] << 16) | (data[a + len + 3] << 24);
    const y = data[b + len] | (data[b + len + 1] << 8) | (data[b + len + 2] << 16) | (data[b + len + 3] << 24);
    if (x !== y) break;
    len += 4;
  }
  while (len < maxLen && data[a + len] === data[b + len]) len++;
  return len;
}

// Cost tables (1/16-bit units): litCost[288], lenCost[286], distCost[30].
function makeCosts(litLens, distLens) {
  const litCost = new Int32Array(288);
  const lenCost = new Int32Array(286);
  const distCost = new Int32Array(30);
  for (let s = 0; s < 288; s++) litCost[s] = litLens[s] * 16;
  for (let s = 257; s <= 285; s++) lenCost[s] = litLens[s] * 16;
  for (let s = 0; s < 30; s++) distCost[s] = distLens[s] * 16;
  return { litCost, lenCost, distCost };
}
const FIXED_COSTS = makeCosts(FIXED_LIT_LEN, new Uint8Array(30).fill(5));

// Stage 3: cost tables where a zero-length (unused) symbol costs INF, never 0.
// Iteration-2 costs are still built from frequencies +1 smoothed (Stage 2 rule),
// so the INF branch is a guard that only fires if smoothing is ever bypassed.
// INF in 1/16-bit units: dp sums stay < 2^31 (max realistic dp ~2e8).
const INF_COST = 1 << 27;
function makeCostsDP(litLens, distLens) {
  const litCost = new Int32Array(288);
  const lenCost = new Int32Array(286);
  const distCost = new Int32Array(30);
  for (let s = 0; s < 288; s++) litCost[s] = litLens[s] > 0 ? litLens[s] * 16 : INF_COST;
  for (let s = 257; s <= 285; s++) lenCost[s] = litLens[s] > 0 ? litLens[s] * 16 : INF_COST;
  for (let s = 0; s < 30; s++) distCost[s] = distLens[s] > 0 ? distLens[s] * 16 : INF_COST;
  return { litCost, lenCost, distCost };
}


function matchCost(len, dist, lenCost, distCost) {
  const ls = LEN_SYM[len];
  const ds = DIST_SYM[dist];
  return lenCost[ls] + distCost[ds] + (LEN_EXTRA[ls - 257] + DIST_EXTRA[ds]) * 16;
}

// Find best match at position i. Keeps the <=4 longest candidates
// (packed (dist<<9)|len, len desc / dist asc); picks the longest, or with
// pick='cost4' the min-cost among them. Longest wins on this data (+20%).
function findBest(data, i, be, head, prev, chainDepth, stride, costs, rowCand, pick) {
  const maxLen = Math.min(258, be - i);
  if (maxLen < 3) return { len: 0, dist: 0 };
  const cands = [];
  const consider = (dist, len) => {
    if (len < 3) return;
    const packed = (dist << 9) | len;
    let at = cands.length;
    while (at > 0) {
      const p = cands[at - 1];
      const pl = p & 511, pd = p >>> 9;
      if (pl > len || (pl === len && pd < dist)) break;
      at--;
    }
    cands.splice(at, 0, packed);
    if (cands.length > 4) cands.pop();
  };
  const h = hash3(data, i);
  let c = head[h];
  let steps = 0;
  while (c >= 0 && steps < chainDepth) {
    const dist = i - c;
    if (dist > 32768) break;
    if (dist > 0) {
      const len = matchLen(data, i, c, maxLen);
      consider(dist, len);
      if (len >= maxLen) break;
    }
    c = prev[c];
    steps++;
  }
  if (rowCand) {
    for (let k = 0; k < 2; k++) {
      const dist = k === 0 ? stride : stride + 1;
      if (i >= dist) {
        const len = matchLen(data, i, i - dist, maxLen);
        consider(dist, len);
      }
    }
  }
  if (cands.length === 0) return { len: 0, dist: 0 };
  if (pick === 'cost4') {
    let bestLen = 0, bestDist = 0, bestCost = Infinity;
    for (const p of cands) {
      const len = p & 511, dist = p >>> 9;
      const cost = matchCost(len, dist, costs.lenCost, costs.distCost);
      if (cost < bestCost || (cost === bestCost && (len > bestLen || (len === bestLen && dist < bestDist)))) {
        bestCost = cost; bestLen = len; bestDist = dist;
      }
    }
    return { len: bestLen, dist: bestDist };
  }
  const p = cands[0];
  return { len: p & 511, dist: p >>> 9 };
}

function insertHash(data, i, head, prev) {
  const h = hash3(data, i);
  prev[i] = head[h];
  head[h] = i;
}

// ---------------------------------------------------------------- parse (lazy greedy, Tier 1)
// Returns { syms:[], dists:[], lens:[], dvals:[], litFreq, distFreq }.
// Advances head/prev through [bs, be). Caller restores tables before a re-parse.
function parseLazy(data, bs, be, stride, head, prev, chainDepth, costs, rowCand, pick, lazyMode) {
  const syms = [], dists = [], lens = [], dvals = [];
  const litFreq = new Int32Array(288);
  const distFreq = new Int32Array(30);
  const n = data.length;
  let i = bs;
  let cached = null; // {pos, len, dist} for i+1, computed during lazy lookahead
  while (i < be) {
    const cand = cached !== null && cached.pos === i ? cached : findBest(data, i, be, head, prev, chainDepth, stride, costs, rowCand, pick);
    cached = null;
    if (i + 2 < n) insertHash(data, i, head, prev);
    if (cand.len < 3) {
      syms.push(data[i]); dists.push(-1); lens.push(0); dvals.push(0);
      litFreq[data[i]]++;
      i++;
      continue;
    }
    let defer = false;
    if (i + 1 < be) {
      const cand2 = findBest(data, i + 1, be, head, prev, chainDepth, stride, costs, rowCand, pick);
      if (lazyMode === 'len') {
        defer = cand2.len > cand.len;
      } else if (lazyMode === 'len2') {
        // Length first; on a length tie, fall back to the cost comparison
        // (a closer match at the same length can still be worth deferring for).
        if (cand2.len > cand.len) defer = true;
        else if (cand2.len === cand.len && cand2.len >= 3) {
          const costHere = matchCost(cand.len, cand.dist, costs.lenCost, costs.distCost);
          const costNext = matchCost(cand2.len, cand2.dist, costs.lenCost, costs.distCost);
          defer = costs.litCost[data[i]] + costNext < costHere;
        }
      } else {
        const costHere = matchCost(cand.len, cand.dist, costs.lenCost, costs.distCost);
        // Best match at i+1 when one exists; a literal only when none exists.
        // (min(match, literal) collapses the comparison: a cheap literal always
        // "wins" and every match gets deferred forever.)
        const costNext = cand2.len >= 3
          ? matchCost(cand2.len, cand2.dist, costs.lenCost, costs.distCost)
          : costs.litCost[data[i + 1]];
        defer = costs.litCost[data[i]] + costNext < costHere;
      }
      if (defer) cached = { pos: i + 1, len: cand2.len, dist: cand2.dist };
    }
    if (defer) {
      syms.push(data[i]); dists.push(-1); lens.push(0); dvals.push(0);
      litFreq[data[i]]++;
      i++;
      continue;
    }
    const ls = LEN_SYM[cand.len];
    const ds = DIST_SYM[cand.dist];
    syms.push(ls); dists.push(ds); lens.push(cand.len); dvals.push(cand.dist);
    litFreq[ls]++;
    distFreq[ds]++;
    for (let k = 1; k < cand.len && i + k < be; k++) {
      if (i + k + 2 < n) insertHash(data, i + k, head, prev);
    }
    i += cand.len;
  }
  syms.push(256); dists.push(-1); lens.push(0); dvals.push(0);
  litFreq[256]++;
  return { syms, dists, lens, dvals, litFreq, distFreq };
}

// ---------------------------------------------------------------- parse (DP, Tier 3)
// CORRECT optimal parse (zopfli core loop). Candidate lists are precomputed
// once per block by findCandidates (one lean chain walk, no allocations in
// the inner loop); the forward DP then runs twice (fixed costs, then costs
// rebuilt from the DP parse's own frequencies, +1 smoothed) reusing the same
// candidates. No hash-table access inside the DP: parseDP3 never touches
// head/prev, so the caller's table state is unaffected by the DP iterations
// (only findCandidates advances it, exactly like one parseLazy pass).
//
// Candidate list per position: the overall longest match + the longest match
// in each distance class that matters for cost — near (dist<128), mid
// (dist<1024), far — deduplicated, sorted len desc / dist asc, at most 4.
// A candidate of length L can serve any length l <= L at its distance, so
// the DP considers, per position, lengths {L0, L0-1, L0-2} of the longest
// candidate, the other candidates' own lengths, then the largest length in
// each length-code bucket below L0, capped at 8 transitions/position.
// For each length the cheapest distance among candidates able to serve it
// is used. The lazy parse is always representable in this transition space
// (its match at each position is the longest candidate at its length), so
// under identical costs dp[n] <= lazy cost — asserted in the test harness.
//
// Cost model (1/16-bit units, integer): literal = litCost[byte]; match =
// lenCost[lenSym] + extraLenBits*16 + distCost[distSym] + extraDistBits*16
// with extra-bits COUNTS. End-of-block (256) is added to the prediction
// after the forward pass. Zero-frequency symbols cost INF_COST, never 0.

// Scratch for per-position candidate tracking (single-threaded, no reentrancy).
const CAND = new Int32Array(8); // [bLen,bDist, nLen,nDist, mLen,mDist, fLen,fDist]
function candUpd(dist, len) {
  if (len < 3) return;
  if (len > CAND[0] || (len === CAND[0] && dist < CAND[1])) { CAND[0] = len; CAND[1] = dist; }
  if (dist < 128) {
    if (len > CAND[2] || (len === CAND[2] && dist < CAND[3])) { CAND[2] = len; CAND[3] = dist; }
  } else if (dist < 1024) {
    if (len > CAND[4] || (len === CAND[4] && dist < CAND[5])) { CAND[4] = len; CAND[5] = dist; }
  } else {
    if (len > CAND[6] || (len === CAND[6] && dist < CAND[7])) { CAND[6] = len; CAND[7] = dist; }
  }
}

function findCandidates(data, bs, be, stride, head, prev, chainDepth, rowCand) {
  const n = be - bs;
  const N = data.length;
  const candLen = new Int16Array(n * 4);
  const candDist = new Int32Array(n * 4);
  const candCnt = new Uint8Array(n);
  for (let p = 0; p < n; p++) {
    const i = bs + p;
    const maxLen = Math.min(258, be - i);
    if (maxLen >= 3) {
      CAND[0] = 0; CAND[1] = 0; CAND[2] = 0; CAND[3] = 0;
      CAND[4] = 0; CAND[5] = 0; CAND[6] = 0; CAND[7] = 0;
      // Chain walk first, then row candidates: the chain's near/mid matches
      // are often much cheaper than a maxLen row match at a far distance,
      // so a row maxLen must NOT skip the chain walk (measured: skipping
      // cost +42% bits on i006 blk0). The hash h is reused for the insert.
      const h = hash3(data, i);
      let c = head[h];
      let steps = 0;
      while (c >= 0 && steps < chainDepth) {
        const dist = i - c;
        if (dist > 32768) break;
        if (dist > 0) {
          const len = matchLen(data, i, c, maxLen);
          candUpd(dist, len);
          if (len >= maxLen) break;
        }
        c = prev[c];
        steps++;
      }
      if (rowCand) {
        for (let k = 0; k < 2; k++) {
          const dist = k === 0 ? stride : stride + 1;
          if (i >= dist) candUpd(dist, matchLen(data, i, i - dist, maxLen));
        }
      }
      if (i + 2 < N) { prev[i] = head[h]; head[h] = i; }
      // Collect distinct (len, dist) pairs, sorted len desc / dist asc.
      let cnt = 0;
      const base = p * 4;
      for (let q = 0; q < 4; q++) {
        const len = CAND[q * 2], dist = CAND[q * 2 + 1];
        if (len < 3) continue;
        let dup = false;
        for (let r = 0; r < cnt; r++) if (candLen[base + r] === len && candDist[base + r] === dist) { dup = true; break; }
        if (dup) continue;
        let at = cnt;
        while (at > 0 && (candLen[base + at - 1] < len || (candLen[base + at - 1] === len && candDist[base + at - 1] > dist))) {
          candLen[base + at] = candLen[base + at - 1];
          candDist[base + at] = candDist[base + at - 1];
          at--;
        }
        candLen[base + at] = len;
        candDist[base + at] = dist;
        cnt++;
      }
      candCnt[p] = cnt;
    } else if (i + 2 < N) {
      insertHash(data, i, head, prev);
    }
  }
  return { candLen, candDist, candCnt };
}

// Largest length in each length-code bucket (ascending), for DP transitions.
const BUCKET_TOPS = [];
for (let s = 0; s < 29; s++) BUCKET_TOPS.push(s === 28 ? 258 : LEN_BASE[s + 1] - 1);

function parseDP3(data, bs, be, cand, costs) {
  const n = be - bs;
  const INF = 1 << 30;
  const dp = new Int32Array(n + 1);
  for (let p = 0; p <= n; p++) dp[p] = INF;
  const chLen = new Int16Array(n + 1);
  const chDist = new Int32Array(n + 1);
  dp[0] = 0;
  const { candLen, candDist, candCnt } = cand;
  const litCost = costs.litCost, lenCost = costs.lenCost, distCost = costs.distCost;
  const opts = new Int16Array(8);
  for (let p = 0; p < n; p++) {
    const base = dp[p];
    if (base >= INF) continue;
    const lit = base + litCost[data[bs + p]];
    if (lit < dp[p + 1]) { dp[p + 1] = lit; chLen[p + 1] = 0; }
    const cnt = candCnt[p];
    if (cnt === 0) continue;
    const L0 = candLen[p * 4];
    // Length options, deduped, capped at 8.
    let no = 0;
    opts[no++] = L0;
    if (L0 - 1 >= 3) opts[no++] = L0 - 1;
    if (L0 - 2 >= 3) opts[no++] = L0 - 2;
    for (let k = 1; k < cnt && no < 8; k++) {
      const l = candLen[p * 4 + k];
      let dup = false;
      for (let q = 0; q < no; q++) if (opts[q] === l) { dup = true; break; }
      if (!dup) opts[no++] = l;
    }
    for (let s = 28; s >= 0 && no < 8; s--) {
      const top = BUCKET_TOPS[s];
      if (top >= L0 || top < 3) continue;
      let dup = false;
      for (let q = 0; q < no; q++) if (opts[q] === top) { dup = true; break; }
      if (!dup) opts[no++] = top;
    }
    // Cheapest distance per length option, then relax.
    for (let q = 0; q < no; q++) {
      const l = opts[q];
      let bestCost = INF, bestD = 0;
      for (let k = 0; k < cnt; k++) {
        if (candLen[p * 4 + k] < l) continue;
        const d = candDist[p * 4 + k];
        const c = matchCost(l, d, lenCost, distCost);
        if (c < bestCost) { bestCost = c; bestD = d; }
      }
      const mc = base + bestCost;
      if (mc < dp[p + l]) { dp[p + l] = mc; chLen[p + l] = l; chDist[p + l] = bestD; }
    }
  }
  // Backtrack into a parse sequence (same shape as parseLazy's return).
  const tmpLen = new Int16Array(n + 1);
  const tmpDist = new Int32Array(n + 1);
  let t = 0, p = n;
  while (p > 0) {
    const l = chLen[p];
    if (l === 0) { tmpLen[t] = 0; tmpDist[t] = 0; p -= 1; }
    else { tmpLen[t] = l; tmpDist[t] = chDist[p]; p -= l; }
    t++;
  }
  const syms = [], dists = [], lens = [], dvals = [];
  const litFreq = new Int32Array(288);
  const distFreq = new Int32Array(30);
  let pos = bs;
  for (let q = t - 1; q >= 0; q--) {
    const l = tmpLen[q];
    if (l === 0) {
      const b = data[pos];
      syms.push(b); dists.push(-1); lens.push(0); dvals.push(0);
      litFreq[b]++;
      pos += 1;
    } else {
      const d = tmpDist[q];
      const ls = LEN_SYM[l];
      const ds = DIST_SYM[d];
      syms.push(ls); dists.push(ds); lens.push(l); dvals.push(d);
      litFreq[ls]++;
      distFreq[ds]++;
      pos += l;
    }
  }
  syms.push(256); dists.push(-1); lens.push(0); dvals.push(0);
  litFreq[256]++;
  // Predicted token bits (1/16 units): DP cost of the block + end-of-block.
  const predTokenBits16 = dp[n] + litCost[256];
  return { syms, dists, lens, dvals, litFreq, distFreq, predTokenBits16, dpEnd: dp[n] };
}

// Two Huffman iterations of the DP parse on one block. Candidates are computed
// once (findCandidates advances head/prev exactly like one parseLazy pass).
// Returns { seq1, seq2 }: the iteration-1 (fixed-cost) and iteration-2 parses.
function encodeBlockDP(data, bs, be, stride, head, prev, chainDepth, rowCand) {
  const cand = findCandidates(data, bs, be, stride, head, prev, chainDepth, rowCand);
  let costs = FIXED_COSTS;
  let seq1 = null, seq2 = null;
  for (let it = 0; it < 2; it++) {
    const seq = parseDP3(data, bs, be, cand, costs);
    if (it === 0) {
      seq1 = seq;
      const litFreqS = new Int32Array(288);
      for (let s = 0; s < 288; s++) litFreqS[s] = seq.litFreq[s] + 1;
      const distFreqS = new Int32Array(30);
      for (let s = 0; s < 30; s++) distFreqS[s] = seq.distFreq[s] + 1;
      costs = makeCostsDP(huffmanLengths(litFreqS, 15), huffmanLengths(distFreqS, 15));
    } else {
      seq2 = seq;
    }
  }
  return { seq1, seq2 };
}

// ---------------------------------------------------------------- dynamic block prepare / emit
function rleCodeLengths(lens) {
  const items = [];
  let i = 0;
  const n = lens.length;
  while (i < n) {
    if (lens[i] === 0) {
      let run = 0;
      while (i + run < n && lens[i + run] === 0) run++;
      let r = run;
      while (r >= 11) { const c = Math.min(r, 138); items.push({ sym: 18, extra: c - 11, extraBits: 7 }); r -= c; }
      while (r >= 3) { const c = Math.min(r, 10); items.push({ sym: 17, extra: c - 3, extraBits: 3 }); r -= c; }
      while (r > 0) { items.push({ sym: 0, extra: 0, extraBits: 0 }); r--; }
      i += run;
    } else {
      const v = lens[i];
      let run = 1;
      while (i + run < n && lens[i + run] === v) run++;
      items.push({ sym: v, extra: 0, extraBits: 0 });
      let r = run - 1;
      while (r >= 3) { const c = Math.min(r, 6); items.push({ sym: 16, extra: c - 3, extraBits: 2 }); r -= c; }
      while (r > 0) { items.push({ sym: v, extra: 0, extraBits: 0 }); r--; }
      i += run;
    }
  }
  return items;
}

function prepareDynamic(seq) {
  const litLens = huffmanLengths(seq.litFreq, 15);
  let distLens = huffmanLengths(seq.distFreq, 15);
  let anyDist = false;
  for (let s = 0; s < 30; s++) if (seq.distFreq[s] > 0) { anyDist = true; break; }
  if (!anyDist) { distLens = new Uint8Array(30); distLens[0] = 1; }
  let litCount = 288;
  while (litCount > 257 && litLens[litCount - 1] === 0) litCount--;
  let distCount = 30;
  while (distCount > 1 && distLens[distCount - 1] === 0) distCount--;
  const allLens = new Uint8Array(litCount + distCount);
  allLens.set(litLens.subarray(0, litCount), 0);
  allLens.set(distLens.subarray(0, distCount), litCount);
  const rle = rleCodeLengths(allLens);
  const clFreq = new Int32Array(19);
  for (const it of rle) clFreq[it.sym]++;
  const clLens = huffmanLengths(clFreq, 7);
  let hclen = 4;
  for (let k = 0; k < 19; k++) if (clLens[CL_ORDER[k]] > 0) hclen = k + 1;
  if (hclen < 4) hclen = 4;
  const clCodes = canonicalCodes(clLens, 7);
  let headerBits = 3 + 5 + 5 + 4 + 3 * hclen;
  for (const it of rle) headerBits += clLens[it.sym] + it.extraBits;
  const litCodes = canonicalCodes(litLens, 15);
  const distCodes = canonicalCodes(distLens, 15);
  let tokenBits = 0;
  for (let t = 0; t < seq.syms.length; t++) {
    const s = seq.syms[t];
    tokenBits += litLens[s];
    if (seq.dists[t] >= 0) {
      tokenBits += LEN_EXTRA[LEN_SYM[seq.lens[t]] - 257] + distLens[seq.dists[t]] + DIST_EXTRA[seq.dists[t]];
    }
  }
  return { litLens, distLens, litCount, distCount, rle, clLens, clCodes, hclen, headerBits, tokenBits, dynBits: headerBits + tokenBits, litCodes, distCodes };
}

function fixedBits(seq) {
  let bits = 3;
  for (let t = 0; t < seq.syms.length; t++) {
    const s = seq.syms[t];
    bits += FIXED_LIT_LEN[s];
    if (seq.dists[t] >= 0) bits += LEN_EXTRA[LEN_SYM[seq.lens[t]] - 257] + FIXED_DIST_LEN + DIST_EXTRA[seq.dists[t]];
  }
  return bits;
}

function emitDynamic(bw, seq, prep, isLast) {
  bw.put(isLast ? 1 : 0, 1);
  bw.put(2, 2);
  bw.put(prep.litCount - 257, 5);
  bw.put(prep.distCount - 1, 5);
  bw.put(prep.hclen - 4, 4);
  for (let k = 0; k < prep.hclen; k++) bw.put(prep.clLens[CL_ORDER[k]], 3);
  for (const it of prep.rle) {
    bw.put(prep.clCodes.rev[it.sym], prep.clLens[it.sym]);
    if (it.extraBits > 0) bw.put(it.extra, it.extraBits);
  }
  for (let t = 0; t < seq.syms.length; t++) {
    const s = seq.syms[t];
    bw.put(prep.litCodes.rev[s], prep.litLens[s]);
    if (seq.dists[t] >= 0) {
      bw.put(LEN_EXT[seq.lens[t]], LEN_EXTRA[LEN_SYM[seq.lens[t]] - 257]);
      bw.put(prep.distCodes.rev[seq.dists[t]], prep.distLens[seq.dists[t]]);
      bw.put(DIST_EXT[seq.dvals[t]], DIST_EXTRA[seq.dists[t]]);
    }
  }
}

const FIXED_CODES = canonicalCodes(FIXED_LIT_LEN, 15);
const FIXED_DIST_CODES = (() => {
  const l = new Uint8Array(30).fill(5);
  return canonicalCodes(l, 15);
})();

function emitFixed(bw, seq, isLast) {
  bw.put(isLast ? 1 : 0, 1);
  bw.put(1, 2);
  for (let t = 0; t < seq.syms.length; t++) {
    const s = seq.syms[t];
    bw.put(FIXED_CODES.rev[s], FIXED_LIT_LEN[s]);
    if (seq.dists[t] >= 0) {
      bw.put(LEN_EXT[seq.lens[t]], LEN_EXTRA[LEN_SYM[seq.lens[t]] - 257]);
      bw.put(FIXED_DIST_CODES.rev[seq.dists[t]], 5);
      bw.put(DIST_EXT[seq.dvals[t]], DIST_EXTRA[seq.dists[t]]);
    }
  }
}

function emitStored(bw, data, bs, be, isLast) {
  let at = bs;
  while (at < be) {
    const chunkEnd = Math.min(be, at + 65535);
    const last = chunkEnd === be && isLast;
    bw.put(last ? 1 : 0, 1);
    bw.put(0, 2);
    bw.align();
    const len = chunkEnd - at;
    bw.put(len, 16);
    bw.put(~len & 0xffff, 16);
    bw.writeBytes(data.subarray(at, chunkEnd));
    at = chunkEnd;
  }
}

// ---------------------------------------------------------------- block classification
function classifyBlock(data, bs, be) {
  let zeros = 0, total = 0;
  const seen = new Uint8Array(256);
  let distinct = 0;
  for (let i = bs; i < be; i += 64) {
    total++;
    const b = data[i];
    if (b === 0) zeros++;
    if (seen[b] === 0) { seen[b] = 1; distinct++; }
  }
  const zeroFrac = total === 0 ? 0 : zeros / total;
  const flat = zeroFrac > 0.4 || distinct < 16;
  const noisy = !flat && zeroFrac < 0.2 && distinct >= 48;
  return { flat, noisy, zeroFrac, distinct };
}

// ---------------------------------------------------------------- main entry
const DEFAULT_CFG = {
  chainFlat: 512, chainMid: 512, chainNoisy: 512,
  blockBytes: 262144, huffIters: 2, rowCand: true,
  pick: 'longest', lazyMode: 'len2',
  // Stage 3 DP: third per-block candidate. Gated by filtered-stream size
  // (<= 1,000,000 bytes) and a fixed run-wide block cap (16 blocks) —
  // never wall time. dpChain 16 keeps the candidate pass affordable.
  dp: true, dpChain: 16, dpMaxStream: 1000000, dpMaxBlocks: 16,
};

// Exact bit counts for one parsed block sequence; fixed wins ties over
// stored over dynamic (same rule as Stage 2).
function seqBestBits(seq, bitPos, be, bs) {
  const prep = prepareDynamic(seq);
  const dynBits = prep.dynBits;
  const fxBits = fixedBits(seq);
  let pos = bitPos;
  let rem = be - bs;
  while (rem > 0) {
    const chunk = Math.min(rem, 65535);
    pos += 3 + ((8 - ((pos + 3) % 8)) % 8) + 32 + 8 * chunk;
    rem -= chunk;
  }
  const storedBits = pos - bitPos;
  let kind, bits;
  if (dynBits < fxBits && dynBits < storedBits) { kind = 'dynamic'; bits = dynBits; }
  else if (fxBits <= storedBits) { kind = 'fixed'; bits = fxBits; }
  else { kind = 'stored'; bits = storedBits; }
  return { prep, dynBits, fxBits, storedBits, kind, bits };
}

// Run-wide count of blocks the DP encoder has run on (Stage 3 gate).
let dpBlocksUsed = 0;

function customDeflate(raw, stride, cfgIn) {
  const cfg = { ...DEFAULT_CFG, ...(cfgIn || {}) };
  const data = raw;
  const n = data.length;
  const rowBytes = stride;
  const rowsPerBlock = Math.max(1, Math.round(cfg.blockBytes / rowBytes));
  const blockLen = rowsPerBlock * rowBytes;
  const head = new Int32Array(65536).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  // One shared writer; each block is emitted as soon as it is chosen, so no
  // block's sequence is retained after its block (peak memory, not just time).
  const bw = new BitWriter(n + 65536);
  let bitPos = 0;
  const debugBlocks = [];
  for (let bs = 0; bs < n;) {
    const be = Math.min(n, bs + blockLen);
    const isLast = be === n;
    const cls = classifyBlock(data, bs, be);
    const chainDepth = cls.flat ? cfg.chainFlat : cls.noisy ? cfg.chainNoisy : cfg.chainMid;
    // N Huffman iterations: parse with current costs, rebuild Huffman from the
    // parse's frequencies (+1 smoothing so unseen symbols are not free),
    // re-parse from the same table state. Iteration 1 uses fixed costs.
    const iters = Math.max(1, cfg.huffIters);
    // DP gate for this block (fixed work budget, never wall time): the
    // filtered stream must fit dpMaxStream and the run-wide DP block cap
    // must not be spent. Decided here, before the lazy loop, so the table
    // save below covers the DP pass too.
    const doDP = cfg.dp && raw.length <= cfg.dpMaxStream && dpBlocksUsed < cfg.dpMaxBlocks;
    const needSave = iters >= 2 || doDP;
    const headSave = needSave ? head.slice() : null;
    const prevSave = needSave ? prev.slice(bs, be) : null;
    let seq = null;
    let costs = FIXED_COSTS;
    for (let it = 0; it < iters; it++) {
      if (it > 0) { head.set(headSave); prev.set(prevSave, bs); }
      seq = parseLazy(data, bs, be, stride, head, prev, chainDepth, costs, cfg.rowCand, cfg.pick, cfg.lazyMode);
      if (it + 1 < iters) {
        const litFreqS = new Int32Array(288);
        for (let s = 0; s < 288; s++) litFreqS[s] = seq.litFreq[s] + 1;
        const distFreqS = new Int32Array(30);
        for (let s = 0; s < 30; s++) distFreqS[s] = seq.distFreq[s] + 1;
        costs = makeCosts(huffmanLengths(litFreqS, 15), huffmanLengths(distFreqS, 15));
      }
    }
    // Exact bit counts; fixed wins ties over stored over dynamic.
    const lazyBest = seqBestBits(seq, bitPos, be, bs);
    // Stage 3 DP: runs after lazy, from the saved block-start table state,
    // and leaves head/prev exactly where the lazy iterations left them
    // (both passes insert at every position in [bs,be) in order). The DP
    // sequence is emitted only when its exact bit count is strictly
    // smaller than lazy's, so this can never make the entry worse.
    let best = lazyBest, bestSeq = seq;
    if (doDP) {
      dpBlocksUsed++;
      head.set(headSave); prev.set(prevSave, bs);
      const { seq2 } = encodeBlockDP(data, bs, be, stride, head, prev, cfg.dpChain, cfg.rowCand);
      const dpBest = seqBestBits(seq2, bitPos, be, bs);
      if (dpBest.bits < lazyBest.bits) { best = dpBest; bestSeq = seq2; }
    }
    const kind = best.kind, bits = best.bits;
    if (kind === 'dynamic') emitDynamic(bw, bestSeq, best.prep, isLast);
    else if (kind === 'fixed') emitFixed(bw, bestSeq, isLast);
    else emitStored(bw, data, bs, be, isLast);
    debugBlocks.push({ bs, be, flat: cls.flat, noisy: cls.noisy, zeroFrac: cls.zeroFrac, distinct: cls.distinct, chainDepth, kind, dynBits: best.dynBits, fxBits: best.fxBits, storedBits: best.storedBits, outBytes: Math.ceil(bits / 8), tokens: bestSeq.syms.length });
    bitPos += bits;
    bs = be;
  }
  const deflateBytes = bw.finish();
  const total = 2 + deflateBytes.length + 4;
  const out = new Uint8Array(total);
  out[0] = 0x78; out[1] = 0x9c;
  out.set(deflateBytes, 2);
  const ad = adler32(data);
  out[total - 4] = (ad >>> 24) & 0xff; out[total - 3] = (ad >>> 16) & 0xff; out[total - 2] = (ad >>> 8) & 0xff; out[total - 1] = ad & 0xff;
  return { zlib: out, blocks: debugBlocks };
}

// ---------------------------------------------------------------- main
// Cumulative custom-deflate time estimate (ms) for this run. Fixed formula,
// no clock: est = 600 + 0.045 * tier0Bytes per image; cap 18000 ms. Images
// past the cap keep Tier 0 (the per-image byte comparison still applies to
// every image the custom encoder runs on).
let customEstUsed = 0;
function encodeOne(decoded) {
  const { rgba, width, height } = decoded;
  const a = analyse(rgba);
  const forms = formsOf(rgba, a);
  let best = null; // { png, bytes }
  for (const form of forms) {
    const cands = filterCandidates(form, width, height);
    const overhead = chunkBytes(form) + 25 + 12 + 12; // IHDR + IDAT hdr + IEND
    for (const c of cands) {
      const z = deflateSync(c.raw, { level: 9, memLevel: 9, strategy: zconst.Z_DEFAULT_STRATEGY });
      const bytes = z.length + overhead;
      if (best === null || bytes < best.bytes) best = { form, raw: c.raw, bytes };
    }
  }
  // Tier 0 on the winning filtered stream.
  const t0stream = tier0(best.raw, best.form.bpp);
  let stream = t0stream;
  // Stage 2 custom deflate (time-gated by the fixed size budget above):
  // replaces Tier 0 only when strictly smaller in actual bytes.
  const stride = width * best.form.bpp + 1;
  const est = 600 + Math.floor((t0stream.length * 45) / 1000);
  if (customEstUsed + est <= 18000) {
    customEstUsed += est;
    try {
      const custom = customDeflate(best.raw, stride);
      if (custom.zlib.length < t0stream.length) stream = custom.zlib;
    } catch (err) {
      stream = t0stream;
    }
  }
  return pngOfForm(width, height, best.form, new Uint8Array(stream));
}

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const inPath = join(I, id, 'image.png');
  const outDir = join(O, id);
  mkdirSync(outDir, { recursive: true });
  const outPath = join(outDir, 'image.png');
  const inputBytes = new Uint8Array(readFileSync(inPath));
  let png = null;
  let decoded = null;
  try {
    decoded = decodePng(inputBytes);
    png = encodeOne(decoded);
  } catch (err) {
    png = null;
  }
  if (png === null) {
    // Fallback chain: Paeth RGBA, then byte-copy of the input (0 pts, still valid).
    try {
      if (decoded === null) decoded = decodePng(inputBytes);
      png = paethRgbaPng(decoded.rgba, decoded.width, decoded.height);
    } catch (err) {
      png = inputBytes;
    }
  }
  writeFileSync(outPath, png);
}
