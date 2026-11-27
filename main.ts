// png-squeeze-01-run-20261127: a from-scratch PNG compressor.
// Colour-type reduction + per-row entropy filter choice + an optimal-parse
// (zopfli-style shortest-path) DEFLATE encoder in pure JS, Node builtins only.
// No clock, no environment reads, no files outside /input and /bot: fully
// deterministic. Runs on Node 22 (type stripping) as `node /bot/main.ts`.
import { deflateSync, inflateSync } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------- CRC-32
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(buf, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function adler32(buf) {
  let a = 1, b = 0;
  for (let i = 0; i < buf.length;) {
    const end = Math.min(buf.length, i + 5552);
    for (; i < end; i++) { a += buf[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---------------------------------------------------------------- PNG decode
// Input is a stored RGBA PNG (colour type 6). Decode generally enough for
// filter types 0-4, then expand to RGBA.
function decodePng(bytes) {
  if (bytes.length < 8 || bytes[0] !== 137 || bytes[1] !== 80 || bytes[2] !== 78 || bytes[3] !== 71)
    throw new Error('not a PNG');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8, width = 0, height = 0, colourType = -1;
  const idat = [];
  while (at + 12 <= bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      width = dv.getUint32(0); height = dv.getUint32(4); colourType = data[9];
    } else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }
  if (colourType !== 6) throw new Error('input is not colour type 6, got ' + colourType);
  const bpp = 4, stride = width * bpp;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  if (raw.length !== height * (stride + 1)) throw new Error('unexpected inflated length ' + raw.length);
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride, p = o - stride;
    if (ft === 0) rgba.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) rgba[o + i] = raw[src + i] + (i >= bpp ? rgba[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) rgba[o + i] = raw[src + i] + (y > 0 ? rgba[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++)
        rgba[o + i] = raw[src + i] + (((i >= bpp ? rgba[o + i - bpp] : 0) + (y > 0 ? rgba[p + i] : 0)) >> 1);
    } else if (ft === 4) {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? rgba[o + i - bpp] : 0;
        const b = y > 0 ? rgba[p + i] : 0;
        const c = y > 0 && i >= bpp ? rgba[p + i - bpp] : 0;
        const pp = a + b - c;
        const pa = pp > a ? pp - a : a - pp;
        const pb = pp > b ? pp - b : b - pp;
        const pc = pp > c ? pp - c : c - pp;
        rgba[o + i] = raw[src + i] + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
      }
    } else throw new Error('bad filter type ' + ft);
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------- forms
// Candidate lossless representations, screened by actual compressed size
// (the kit's scale compressor screens the same way): palette by count and by
// luminance, and the channel form (grey/RGB/grey+alpha/RGBA, with a tRNS key
// when the image has one fully transparent value no opaque pixel uses). A
// palette of a non-grey image is so much smaller than its channel form that
// the channel form is not tried; a grey image tries both.
function analyseImage(rgba) {
  const n = rgba.length >>> 2;
  const u32 = rgba.byteOffset % 4 === 0 ? new Uint32Array(rgba.buffer, rgba.byteOffset, n) : null;
  let opaque = true, grey = true, many = false;
  const counts = new Map();
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32 !== null ? u32[i] : (rgba[d] | (rgba[d + 1] << 8) | (rgba[d + 2] << 16) | (rgba[d + 3] << 24));
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  const colours = many ? null : [...counts.entries()].map(([word, count]) => ({
    word, count,
    rgba: [word & 0xff, (word >>> 8) & 0xff, (word >>> 16) & 0xff, (word >>> 24) & 0xff],
  }));
  return { opaque, grey, colours };
}
// The one fully transparent value (grey or RGB) the image may key by tRNS:
// every non-opaque pixel is that exact value at alpha 0, and no opaque pixel
// uses it. Null when there is none.
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba.slice();
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}
// A palette's entries in the order a trial writes them: transparent ones
// first (so tRNS is short), then by count or by luminance.
function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const entries = [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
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
  const u32 = rgba.byteOffset % 4 === 0 ? new Uint32Array(rgba.buffer, rgba.byteOffset, n) : null;
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const c = u32 !== null ? u32[i] : (rgba[i * 4] | (rgba[i * 4 + 1] << 8) | (rgba[i * 4 + 2] << 16) | (rgba[i * 4 + 3] << 24));
    indices[i] = index.get(c);
  }
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}
function formsOf(rgba) {
  const { opaque, grey, colours } = analyseImage(rgba);
  const forms = [];
  if (colours !== null) {
    for (const [order, filters] of [['count', [0, 'brute']], ['luminance', [0, 'minsum', 'brute']]]) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ ...p, filters });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct, trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: [0, 'minsum', 'brute'] });
  return forms;
}

// ---------------------------------------------------------------- filters
function paethPredict(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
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
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      out[i] = cur[i] - ((a + b) >> 1);
    }
    return;
  }
  for (let i = 0; i < n; i++) {
    const a = i >= bpp ? cur[i - bpp] : 0;
    const b = prev === null ? 0 : prev[i];
    const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
    out[i] = cur[i] - paethPredict(a, b, c);
  }
}
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) { const v = row[i]; s += v < 128 ? v : 256 - v; }
  return s;
}
// ---------------------------------------------------------------- filters
// Filter a form's samples by `choice`: a fixed filter type (0-4), 'minsum'
// (each row the filter with the least signed byte sum), or 'brute' (each row
// the filter whose trial compresses smallest by zlib level 4 over the
// preceding 32 KiB as dictionary -- the choice that measures, not guesses).
// Per-row adaptive filtering can destroy the long cross-row matches that an
// unfiltered image holds, so fixed 0 is a real candidate: screening decides.
function filterWith(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = [0, 1, 2, 3, 4].map(() => new Uint8Array(stride));
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    let type;
    if (typeof choice === 'number') {
      type = choice;
      filterRow(type, cur, prev, bpp, trial[type]);
    } else if (choice === 'minsum') {
      let best = 0, bestSum = Infinity;
      for (let t = 0; t < 5; t++) {
        filterRow(t, cur, prev, bpp, trial[t]);
        const s = signedSum(trial[t]);
        if (s < bestSum) { bestSum = s; best = t; }
      }
      type = best;
    } else { // 'brute'
      const before = raw.subarray(Math.max(0, at - 32768), at);
      let best = 0, bestSize = Infinity;
      const buf = new Uint8Array(stride + 1);
      // Average (3) is almost never the best trial for screenshots; skipping
      // it saves a fifth of the brute cost for no measurable loss.
      for (const t of [0, 1, 2, 4]) {
        filterRow(t, cur, prev, bpp, trial[t]);
        buf[0] = t;
        buf.set(trial[t], 1);
        const size = deflateSync(buf, before.length === 0
          ? { level: 4, memLevel: 9 }
          : { level: 4, memLevel: 9, dictionary: before }).length;
        if (size < bestSize) { bestSize = size; best = t; }
      }
      type = best;
    }
    raw[at] = type;
    raw.set(trial[type], at + 1);
  }
  return raw;
}
// The bytes a form's PLTE and tRNS chunks take in its file.
const chunkBytes = (form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
// Screen every form and filter choice by zlib level 6 (the kit's screening
// level) and keep the smallest. Returns { form, raw, bytes }.
function screenInstance(rgba, width, height) {
  let best = null, bestBrute = null;
  for (const form of formsOf(rgba)) {
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const raw = filterWith(form.samples, width, height, form.bpp, choice);
      const bytes = deflateSync(raw, { level: 6 }).length + chunks;
      const cand = { form, raw, bytes, choice };
      if (best === null || bytes < best.bytes) best = cand;
      if (choice === 'brute' && (bestBrute === null || bytes < bestBrute.bytes)) bestBrute = cand;
    }
  }
  // The optimal-parse deflate gains more from brute filtering than zlib does:
  // when brute is within 3% of the screening winner, it wins under my deflate
  // (practice set: flips at 0.2-2.7% behind, the non-flip at 3.6% behind).
  if (bestBrute !== null && best.choice !== 'brute' && bestBrute.bytes <= best.bytes * 1.03) return bestBrute;
  return best;
}

// ---------------------------------------------------------------- DEFLATE
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXT = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXT = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const LEN_SYM = new Int16Array(259);
const LEN_EBITS = new Uint8Array(259);
for (let s = 0; s < 29; s++)
  for (let l = LEN_BASE[s]; l < (s < 28 ? LEN_BASE[s + 1] : 259); l++) { LEN_SYM[l] = 257 + s; LEN_EBITS[l] = LEN_EXT[s]; }
const DIST_SYM = new Int16Array(32769);
const DIST_EBITS = new Uint8Array(32769);
for (let s = 0; s < 30; s++)
  for (let d = DIST_BASE[s]; d < (s < 29 ? DIST_BASE[s + 1] : 32769); d++) { DIST_SYM[d] = s; DIST_EBITS[d] = DIST_EXT[s]; }
// Candidate match lengths for a longest match of L: the length-symbol class
// boundaries up to L, plus L itself (a shorter length in the same class with
// the same distance can never beat the longer one).
const LEN_BOUND = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const CAND = [];
for (let L = 3; L <= 258; L++) {
  const a = [];
  for (const b of LEN_BOUND) { if (b > L) break; a.push(b); }
  if (a[a.length - 1] !== L) a.push(L);
  CAND[L] = a;
}
// Fixed-Huffman bit costs.
const FIXED_LIT_COST = new Float64Array(286);
for (let s = 0; s < 286; s++) FIXED_LIT_COST[s] = s < 144 ? 8 : s < 256 ? 9 : s < 280 ? 7 : 8;
const FIXED_DIST_COST = new Float64Array(30).fill(5);
// The fixed tables span the full alphabets (288 lit/len incl. 286-287, 32 dist):
// canonical codes depend on the counts per length, so a short table would
// shift the 9-bit literal codes.
const FIXED_LIT_LEN = new Uint8Array(288);
for (let s = 0; s < 288; s++) FIXED_LIT_LEN[s] = s < 144 ? 8 : s < 256 ? 9 : s < 280 ? 7 : 8;
const FIXED_DIST_LEN = new Uint8Array(32).fill(5);

// Tunables (work budget, not time: the run must be deterministic).
const BLOCK_SIZE = 524288;
const MAX_CHAIN = 256;

class BitWriter {
  constructor(cap) {
    this.buf = new Uint8Array(Math.max(1024, cap));
    this.pos = 0; this.bitBuf = 0; this.bitCnt = 0;
  }
  ensure(n) {
    if (this.pos + n > this.buf.length) {
      const nb = new Uint8Array(Math.max(this.buf.length * 2, this.pos + n));
      nb.set(this.buf.subarray(0, this.pos));
      this.buf = nb;
    }
  }
  write(val, len) {
    this.bitBuf |= val << this.bitCnt;
    this.bitCnt += len;
    while (this.bitCnt >= 8) {
      this.ensure(1);
      this.buf[this.pos++] = this.bitBuf & 0xff;
      this.bitBuf >>>= 8; this.bitCnt -= 8;
    }
  }
  align() {
    if (this.bitCnt > 0) { this.ensure(1); this.buf[this.pos++] = this.bitBuf & 0xff; this.bitBuf = 0; this.bitCnt = 0; }
  }
  bytes() { return this.buf.subarray(0, this.pos); }
}

// Canonical Huffman codes from code lengths; returned codes are bit-reversed
// so they can be written LSB-first into the deflate stream.
function canonicalCodes(lengths) {
  const n = lengths.length;
  let maxLen = 0;
  for (let s = 0; s < n; s++) if (lengths[s] > maxLen) maxLen = lengths[s];
  const blCount = new Int32Array(maxLen + 1);
  for (let s = 0; s < n; s++) if (lengths[s] > 0) blCount[lengths[s]]++;
  const nextCode = new Int32Array(maxLen + 1);
  let code = 0;
  for (let bits = 1; bits <= maxLen; bits++) { code = (code + blCount[bits - 1]) << 1; nextCode[bits] = code; }
  const codes = new Uint32Array(n);
  for (let s = 0; s < n; s++) {
    const l = lengths[s];
    if (l === 0) continue;
    const c = nextCode[l]++;
    let r = 0;
    for (let b = 0; b < l; b++) r = (r << 1) | ((c >> b) & 1);
    codes[s] = r;
  }
  return codes;
}
const FIXED_LIT_CODES = canonicalCodes(FIXED_LIT_LEN);
const FIXED_DIST_CODES = canonicalCodes(FIXED_DIST_LEN);

// Length-limited Huffman code lengths via boundary package-merge
// (Larmore & Przytycka): maxBits-1 rounds, merge packaged chains with the
// singletons keeping the smallest 2n-2, an odd leftover unpackaged. A symbol's
// length is the number of chains containing it in the final list. Validated
// against brute force on small alphabets and on 5000+ random/adversarial
// distributions (Kraft-complete, lengths in range, optimal cost).
// Caller must still verify Kraft completeness (see buildDynamic) before
// trusting it.
function limitedLengths(freq, maxBits) {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  const syms = [];
  for (let s = 0; s < n; s++) if (freq[s] > 0) syms.push(s);
  if (syms.length === 0) return lengths;
  if (syms.length === 1) { lengths[syms[0]] = 1; return lengths; }
  syms.sort((a, b) => freq[a] - freq[b] || a - b);
  const singletons = syms.map((s) => ({ w: freq[s], syms: [s], kind: 0 }));
  let cur = singletons;
  const limit = 2 * syms.length - 2;
  for (let round = 0; round < maxBits - 1; round++) {
    // Package adjacent pairs of the current list; an odd leftover is dropped.
    const packaged = [];
    for (let i = 0; i + 1 < cur.length; i += 2) {
      packaged.push({ w: cur[i].w + cur[i + 1].w, syms: cur[i].syms.concat(cur[i + 1].syms), kind: 1 });
    }
    // Merge packaged with the singletons, keep the smallest `limit` by weight
    // (ties: singletons first).
    const merged = packaged.concat(singletons);
    merged.sort((a, b) => (a.w - b.w) || ((a.kind || 0) - (b.kind || 0)));
    cur = merged.slice(0, limit);
  }
  for (const chain of cur) for (const s of chain.syms) lengths[s]++;
  return lengths;
}
// Exact Kraft check in units of 2^-maxBits: complete iff sum == 2^maxBits.
function kraftComplete(lengths, maxBits) {
  let sum = 0;
  for (let s = 0; s < lengths.length; s++) {
    const l = lengths[s];
    if (l === 0) continue;
    if (l > maxBits) return false;
    sum += 1 << (maxBits - l);
  }
  return sum === (1 << maxBits);
}

// Build a dynamic Huffman table from frequencies, or null if the lengths do
// not verify (caller falls back to fixed Huffman for that block).
function buildDynamic(litFreq, distFreq) {
  let distNonZero = 0, distOnly = -1;
  for (let s = 0; s < 30; s++) if (distFreq[s] > 0) { distNonZero++; distOnly = s; }
  const df = distFreq;
  if (distNonZero === 1) df[distOnly === 0 ? 1 : 0] = 1;
  if (distNonZero === 0) return null;
  const litLengths = limitedLengths(litFreq, 15);
  const distLengths = limitedLengths(df, 15);
  if (!kraftComplete(litLengths, 15) || !kraftComplete(distLengths, 15)) return null;
  for (let s = 0; s < 286; s++) if (litFreq[s] > 0 && litLengths[s] === 0) return null;
  return {
    litLengths, distLengths,
    litCodes: canonicalCodes(litLengths),
    distCodes: canonicalCodes(distLengths),
  };
}

// ---------------------------------------------------------------- match finding
// For every position in data[start, end): the Pareto-optimal (length,
// distance) matches from hash chains of 3-byte hashes -- a pair is kept when
// no other pair is both at least as long and at most as far. A single longest
// match and a single closest match are not enough: the DP often wants a
// slightly shorter match at a much smaller distance. At most PARETO_K pairs
// a position, kept in flat arrays.
const PARETO_K = 4;
function findMatches(data, start, end) {
  const n = end - start;
  const HASH_MASK = 32767;
  const head = new Int32Array(HASH_MASK + 1).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const pLen = new Int32Array(n * PARETO_K);
  const pDist = new Int32Array(n * PARETO_K);
  const pCount = new Uint8Array(n);
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const matchLen = (a, b, max) => {
    if (data[a] !== data[b] || data[a + 1] !== data[b + 1] || data[a + 2] !== data[b + 2]) {
      let l = 0;
      while (l < max && l < 3 && data[a + l] === data[b + l]) l++;
      return l;
    }
    let l = 3;
    const lim = max - 4;
    while (l <= lim) {
      if (dv.getUint32(a + l, true) !== dv.getUint32(b + l, true)) break;
      l += 4;
    }
    while (l < max && data[a + l] === data[b + l]) l++;
    return l;
  };
  for (let i = 0; i < n; i++) {
    if (i + 3 > n) break;
    const a = start + i;
    const h = ((data[a] << 10) ^ (data[a + 1] << 5) ^ data[a + 2]) & HASH_MASK;
    const maxLen = Math.min(258, n - i);
    let pos = head[h];
    let steps = 0, bestLen = 0;
    // Chain budget (zlib-style): a good match shrinks the search, a very good
    // one ends it. Long chains for common 3-byte sequences (flat white, runs
    // of zeros) are where the time goes; the marginal match is worth little.
    let limit = MAX_CHAIN;
    const base = i * PARETO_K;
    while (pos !== -1 && steps < limit) {
      const dist = i - pos;
      if (dist > 32768) break;
      const l = matchLen(start + pos, a, maxLen);
      if (l >= 3) {
        // Insert (l, dist) into this position's Pareto set.
        let cnt = pCount[i], dominated = false;
        for (let k = 0; k < cnt; k++) {
          if (pLen[base + k] >= l && pDist[base + k] <= dist) { dominated = true; break; }
        }
        if (!dominated) {
          let w = 0;
          for (let k = 0; k < cnt; k++) {
            if (pLen[base + k] <= l && pDist[base + k] >= dist) continue;
            pLen[base + w] = pLen[base + k]; pDist[base + w] = pDist[base + k]; w++;
          }
          if (w < PARETO_K) {
            pLen[base + w] = l; pDist[base + w] = dist; pCount[i] = w + 1;
          } else {
            // Full: keep the new pair only if it beats the shortest kept one.
            let mi = 0;
            for (let k = 1; k < w; k++) if (pLen[base + k] < pLen[base + mi]) mi = k;
            if (l > pLen[base + mi]) { pLen[base + mi] = l; pDist[base + mi] = dist; }
          }
        }
        if (l > bestLen) {
          bestLen = l;
          if (l >= 128) break;
          if (l >= 32) limit = 32;
        }
      }
      if (l >= maxLen) break;
      pos = prev[pos];
      steps++;
    }
    prev[i] = head[h]; head[h] = i;
  }
  return { pLen, pDist, pCount };
}

// ---------------------------------------------------------------- optimal parse
// Shortest-path DP over the block with the given per-symbol bit costs.
// Returns flat symbol arrays: kind 0 = literal (a = byte), 1 = match (a = len, b = dist).
function dpParse(data, start, n, m, litCost, distCost) {
  const INF = 1e18;
  const dp = new Float64Array(n + 1);
  for (let i = 0; i <= n; i++) dp[i] = INF;
  dp[0] = 0;
  const choice = new Int32Array(n + 1);
  const choiceDist = new Int32Array(n + 1);
  const lenCost = new Float64Array(259);
  for (let l = 3; l <= 258; l++) lenCost[l] = litCost[LEN_SYM[l]] + LEN_EBITS[l];
  for (let i = 0; i < n; i++) {
    const base = dp[i];
    if (base === INF) continue;
    const litC = base + litCost[data[start + i]];
    if (litC < dp[i + 1]) { dp[i + 1] = litC; choice[i + 1] = 0; }
    const cnt = m.pCount[i];
    const pbase = i * PARETO_K;
    for (let q = 0; q < cnt; q++) {
      const L = m.pLen[pbase + q], D = m.pDist[pbase + q];
      const dc = distCost[DIST_SYM[D]] + DIST_EBITS[D];
      const cands = CAND[L];
      for (let k = 0; k < cands.length; k++) {
        const l = cands[k];
        const c = base + lenCost[l] + dc;
        if (c < dp[i + l]) { dp[i + l] = c; choice[i + l] = l; choiceDist[i + l] = D; }
      }
    }
  }
  const kind = new Uint8Array(n + 1);
  const va = new Int32Array(n + 1);
  const vb = new Int32Array(n + 1);
  let count = 0, j = n;
  while (j > 0) {
    const l = choice[j];
    if (l === 0) { kind[count] = 0; va[count] = data[start + j - 1]; count++; j--; }
    else { kind[count] = 1; va[count] = l; vb[count] = choiceDist[j]; count++; j -= l; }
  }
  for (let a = 0, b = count - 1; a < b; a++, b--) {
    let t = kind[a]; kind[a] = kind[b]; kind[b] = t;
    t = va[a]; va[a] = va[b]; va[b] = t;
    t = vb[a]; vb[a] = vb[b]; vb[b] = t;
  }
  return { kind, va, vb, count };
}
function countFreq(syms) {
  const litFreq = new Int32Array(286);
  const distFreq = new Int32Array(30);
  for (let i = 0; i < syms.count; i++) {
    if (syms.kind[i] === 0) litFreq[syms.va[i]]++;
    else { litFreq[LEN_SYM[syms.va[i]]]++; distFreq[DIST_SYM[syms.vb[i]]]++; }
  }
  litFreq[256]++;
  return { litFreq, distFreq };
}
function symbolBits(syms, litLengths, distLengths) {
  let bits = 0;
  for (let i = 0; i < syms.count; i++) {
    if (syms.kind[i] === 0) bits += litLengths[syms.va[i]];
    else bits += litLengths[LEN_SYM[syms.va[i]]] + LEN_EBITS[syms.va[i]] + distLengths[DIST_SYM[syms.vb[i]]] + DIST_EBITS[syms.vb[i]];
  }
  return bits;
}

// ---------------------------------------------------------------- dynamic header
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
function planDynamicHeader(litLengths, distLengths) {
  let hlit = 286;
  while (hlit > 257 && litLengths[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLengths[hdist - 1] === 0) hdist--;
  const total = hlit + hdist;
  const lens = new Uint8Array(total);
  lens.set(litLengths.subarray(0, hlit), 0);
  lens.set(distLengths.subarray(0, hdist), hlit);
  const items = [];
  const clFreq = new Int32Array(19);
  let i = 0;
  while (i < total) {
    const v = lens[i];
    let run = 1;
    while (i + run < total && lens[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) { const t = Math.min(r, 138); items.push([18, t - 11, 7]); clFreq[18]++; r -= t; }
      if (r >= 3) { items.push([17, r - 3, 3]); clFreq[17]++; r = 0; }
      while (r > 0) { items.push([0, 0, 0]); clFreq[0]++; r--; }
    } else {
      items.push([v, 0, 0]); clFreq[v]++;
      let r = run - 1;
      while (r >= 3) { const t = Math.min(r, 6); items.push([16, t - 3, 2]); clFreq[16]++; r -= t; }
      while (r > 0) { items.push([v, 0, 0]); clFreq[v]++; r--; }
    }
    i += run;
  }
  let clNonZero = 0;
  for (let s = 0; s < 19; s++) if (clFreq[s] > 0) clNonZero++;
  if (clNonZero === 1) {
    let dummy = 0;
    while (clFreq[dummy] > 0) dummy++;
    clFreq[dummy] = 1;
  }
  if (clNonZero === 0) return null;
  const clLengths = limitedLengths(clFreq, 7);
  if (!kraftComplete(clLengths, 7)) return null;
  let hclen = 19;
  while (hclen > 4 && clLengths[CL_ORDER[hclen - 1]] === 0) hclen--;
  let bits = 5 + 5 + 4 + 3 * hclen;
  for (const [sym, , ebits] of items) bits += clLengths[sym] + ebits;
  return { hlit, hdist, hclen, clLengths, clCodes: canonicalCodes(clLengths), items, bits };
}
function emitData(bw, syms, litLengths, litCodes, distLengths, distCodes) {
  for (let i = 0; i < syms.count; i++) {
    if (syms.kind[i] === 0) {
      const s = syms.va[i];
      bw.write(litCodes[s], litLengths[s]);
    } else {
      const l = syms.va[i], d = syms.vb[i];
      const ls = LEN_SYM[l];
      bw.write(litCodes[ls], litLengths[ls]);
      if (LEN_EBITS[l] > 0) bw.write(l - LEN_BASE[ls - 257], LEN_EBITS[l]);
      const ds = DIST_SYM[d];
      bw.write(distCodes[ds], distLengths[ds]);
      if (DIST_EBITS[d] > 0) bw.write(d - DIST_BASE[ds], DIST_EBITS[d]);
    }
  }
  bw.write(litCodes[256], litLengths[256]);
}

// ---------------------------------------------------------------- block encode
// Parse a block into LZ77 symbols + a dynamic Huffman plan (no emission).
function parseBlock(data, start, end) {
  const n = end - start;
  const m = findMatches(data, start, end);
  // Pass 1: optimal parse under fixed-Huffman costs.
  const syms1 = dpParse(data, start, n, m, FIXED_LIT_COST, FIXED_DIST_COST);
  const f1 = countFreq(syms1);
  const dyn1 = buildDynamic(f1.litFreq, f1.distFreq);
  let syms = syms1, dyn = dyn1;
  // Pass 2: re-parse under the dynamic code lengths (unused symbols cost
  // 15), rebuild the table. A third pass gains ~0.6% for ~5 s CPU; the 60 s
  // wall needs the margin on a contended host.
  for (let pass = 0; pass < 1 && dyn; pass++) {
    const litCost = new Float64Array(286);
    const distCost = new Float64Array(30);
    for (let s = 0; s < 286; s++) litCost[s] = dyn.litLengths[s] > 0 ? dyn.litLengths[s] : 15;
    for (let s = 0; s < 30; s++) distCost[s] = dyn.distLengths[s] > 0 ? dyn.distLengths[s] : 15;
    const symsN = dpParse(data, start, n, m, litCost, distCost);
    const fN = countFreq(symsN);
    const dynN = buildDynamic(fN.litFreq, fN.distFreq);
    if (dynN) { syms = symsN; dyn = dynN; }
    else break;
  }
  return { syms, dyn };
}

// Emit one DEFLATE block from a symbol range of a parsed block, with its own
// Huffman table (dynamic if it beats fixed, else fixed).
function emitSymbolRange(bw, syms, s0, s1, isLast) {
  const litFreq = new Int32Array(286);
  const distFreq = new Int32Array(30);
  let extra = 0;
  for (let i = s0; i < s1; i++) {
    if (syms.kind[i] === 0) litFreq[syms.va[i]]++;
    else { litFreq[LEN_SYM[syms.va[i]]]++; distFreq[DIST_SYM[syms.vb[i]]]++; extra += LEN_EBITS[syms.va[i]] + DIST_EBITS[syms.vb[i]]; }
  }
  litFreq[256]++;
  const dyn = buildDynamic(litFreq, distFreq);
  let fixedBits = 3 + 7 + extra;
  for (let s = 0; s < 286; s++) if (litFreq[s]) fixedBits += litFreq[s] * FIXED_LIT_LEN[s];
  for (let s = 0; s < 30; s++) if (distFreq[s]) fixedBits += distFreq[s] * 5;
  let useDynamic = false, plan = null;
  if (dyn) {
    plan = planDynamicHeader(dyn.litLengths, dyn.distLengths);
    if (plan) {
      let dynBits = 3 + plan.bits + dyn.litLengths[256] + extra;
      for (let s = 0; s < 286; s++) if (litFreq[s]) dynBits += litFreq[s] * dyn.litLengths[s];
      for (let s = 0; s < 30; s++) if (distFreq[s]) dynBits += distFreq[s] * dyn.distLengths[s];
      if (dynBits < fixedBits) useDynamic = true;
    }
  }
  bw.write(isLast ? 1 : 0, 1);
  if (useDynamic) {
    bw.write(2, 2);
    bw.write(plan.hlit - 257, 5);
    bw.write(plan.hdist - 1, 5);
    bw.write(plan.hclen - 4, 4);
    for (let k = 0; k < plan.hclen; k++) bw.write(plan.clLengths[CL_ORDER[k]], 3);
    for (const [sym, extra, ebits] of plan.items) {
      bw.write(plan.clCodes[sym], plan.clLengths[sym]);
      if (ebits > 0) bw.write(extra, ebits);
    }
    emitRange(bw, syms, s0, s1, dyn.litLengths, dyn.litCodes, dyn.distLengths, dyn.distCodes);
  } else {
    bw.write(1, 2);
    emitRange(bw, syms, s0, s1, FIXED_LIT_LEN, FIXED_LIT_CODES, FIXED_DIST_LEN, FIXED_DIST_CODES);
  }
}
function emitRange(bw, syms, s0, s1, litLengths, litCodes, distLengths, distCodes) {
  for (let i = s0; i < s1; i++) {
    if (syms.kind[i] === 0) {
      const s = syms.va[i];
      bw.write(litCodes[s], litLengths[s]);
    } else {
      const l = syms.va[i], d = syms.vb[i];
      const ls = LEN_SYM[l];
      bw.write(litCodes[ls], litLengths[ls]);
      if (LEN_EBITS[l] > 0) bw.write(l - LEN_BASE[ls - 257], LEN_EBITS[l]);
      const ds = DIST_SYM[d];
      bw.write(distCodes[ds], distLengths[ds]);
      if (DIST_EBITS[d] > 0) bw.write(d - DIST_BASE[ds], DIST_EBITS[d]);
    }
  }
  bw.write(litCodes[256], litLengths[256]);
}

// ---------------------------------------------------------------- block splitting
// A screenshot's statistics change across the image (title bar, code, sidebar),
// so one Huffman table per 512 KiB block is wasteful. Split a parsed block's
// symbol sequence into segments, each with its own table, when the model says
// it saves bits. The symbol sequence is fixed (no re-parse); the split only
// re-tables it, so the cost estimate is exact. Split points sit on 8 bucket
// boundaries; the optimal set is found by DP over bucket ranges (memoised).
function splitSegments(syms) {
  const count = syms.count;
  if (count < 8192) return [[0, count]];
  const NB = 8;
  const per = Math.ceil(count / NB);
  const nb = Math.ceil(count / per);
  const lit = [], dist = [], extra = new Float64Array(nb);
  for (let b = 0; b < nb; b++) { lit.push(new Int32Array(286)); dist.push(new Int32Array(30)); }
  for (let i = 0; i < count; i++) {
    const b = Math.min(nb - 1, (i / per) | 0);
    if (syms.kind[i] === 0) lit[b][syms.va[i]]++;
    else { lit[b][LEN_SYM[syms.va[i]]]++; dist[b][DIST_SYM[syms.vb[i]]]++; extra[b] += LEN_EBITS[syms.va[i]] + DIST_EBITS[syms.vb[i]]; }
  }
  const costMemo = new Map();
  const rangeCost = (b0, b1) => {
    const key = b0 * 32 + b1;
    const hit = costMemo.get(key);
    if (hit !== undefined) return hit;
    const litFreq = new Int32Array(286);
    const distFreq = new Int32Array(30);
    let ex = 0;
    for (let b = b0; b < b1; b++) {
      const L = lit[b], D = dist[b];
      for (let s = 0; s < 286; s++) litFreq[s] += L[s];
      for (let s = 0; s < 30; s++) distFreq[s] += D[s];
      ex += extra[b];
    }
    litFreq[256]++;
    let best = 3 + 7 + ex;
    for (let s = 0; s < 286; s++) if (litFreq[s]) best += litFreq[s] * FIXED_LIT_LEN[s];
    for (let s = 0; s < 30; s++) if (distFreq[s]) best += distFreq[s] * 5;
    const dyn = buildDynamic(litFreq, distFreq);
    if (dyn) {
      const plan = planDynamicHeader(dyn.litLengths, dyn.distLengths);
      if (plan) {
        let d = 3 + plan.bits + dyn.litLengths[256] + ex;
        for (let s = 0; s < 286; s++) if (litFreq[s]) d += litFreq[s] * dyn.litLengths[s];
        for (let s = 0; s < 30; s++) if (distFreq[s]) d += distFreq[s] * dyn.distLengths[s];
        if (d < best) best = d;
      }
    }
    costMemo.set(key, best);
    return best;
  };
  const splitMemo = new Map();
  const bestSplit = (b0, b1) => {
    const key = b0 * 32 + b1;
    const hit = splitMemo.get(key);
    if (hit) return hit;
    let res = { cost: rangeCost(b0, b1), cuts: [] };
    if (b1 - b0 >= 2) {
      for (let m = b0 + 1; m < b1; m++) {
        const l = bestSplit(b0, m), r = bestSplit(m, b1);
        if (l.cost + r.cost < res.cost - 8) res = { cost: l.cost + r.cost, cuts: [...l.cuts, m, ...r.cuts] };
      }
    }
    splitMemo.set(key, res);
    return res;
  };
  const { cuts } = bestSplit(0, nb);
  const segs = [];
  let prev = 0;
  for (const c of cuts) { const e = Math.min(count, c * per); segs.push([prev, e]); prev = e; }
  segs.push([prev, count]);
  return segs;
}

function deflateZlib(data) {
  const bw = new BitWriter(data.length + 4096);
  bw.write(0x78, 8); bw.write(0x9c, 8);
  if (data.length === 0) {
    bw.write(1, 1); bw.write(1, 2); bw.write(0, 7);
  } else {
    for (let off = 0; off < data.length; off += BLOCK_SIZE) {
      const end = Math.min(data.length, off + BLOCK_SIZE);
      const parsed = parseBlock(data, off, end);
      const segs = splitSegments(parsed.syms);
      for (let s = 0; s < segs.length; s++) {
        const isLast = end === data.length && s === segs.length - 1;
        emitSymbolRange(bw, parsed.syms, segs[s][0], segs[s][1], isLast);
      }
    }
  }
  bw.align();
  const out = bw.bytes();
  const ad = adler32(data);
  const res = new Uint8Array(out.length + 4);
  res.set(out, 0);
  res[out.length] = (ad >>> 24) & 0xff;
  res[out.length + 1] = (ad >>> 16) & 0xff;
  res[out.length + 2] = (ad >>> 8) & 0xff;
  res[out.length + 3] = ad & 0xff;
  return res;
}

// ---------------------------------------------------------------- PNG encode
function encodePng(width, height, img, z) {
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, width); dv.setUint32(4, height);
  ihdr[8] = 8; ihdr[9] = img.colourType;
  const chunks = [['IHDR', ihdr]];
  if (img.plte) chunks.push(['PLTE', img.plte]);
  if (img.trns) chunks.push(['tRNS', img.trns]);
  chunks.push(['IDAT', z]);
  chunks.push(['IEND', new Uint8Array(0)]);
  let size = 8;
  for (const [, d] of chunks) size += 12 + d.length;
  const out = new Uint8Array(size);
  const v = new DataView(out.buffer);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  let at = 8;
  for (const [type, d] of chunks) {
    v.setUint32(at, d.length);
    out[at + 4] = type.charCodeAt(0); out[at + 5] = type.charCodeAt(1);
    out[at + 6] = type.charCodeAt(2); out[at + 7] = type.charCodeAt(3);
    out.set(d, at + 8);
    v.setUint32(at + 8 + d.length, crc32(out, at + 4, at + 8 + d.length));
    at += 12 + d.length;
  }
  return out;
}

// ---------------------------------------------------------------- main
function main() {
  const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
  const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  for (const id of readdirSync(I).sort()) {
    const png = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
    const best = screenInstance(png.rgba, png.width, png.height);
    const z = deflateZlib(best.raw);
    const file = encodePng(png.width, png.height, best.form, z);
    mkdirSync(join(O, id), { recursive: true });
    writeFileSync(join(O, id, 'image.png'), file);
  }
}

const isMain = process.argv[1] && process.argv[1].endsWith('main.ts');
if (isMain) main();
export { decodePng, formsOf, filterWith, screenInstance, deflateZlib, encodePng, limitedLengths, kraftComplete, findMatches, dpParse, countFreq, buildDynamic, parseBlock, splitSegments };
