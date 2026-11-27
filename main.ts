// png-squeeze-01 entry: lossless PNG re-encoder.
// Decodes the stored RGBA input, reduces colour type (palette / grey / tRNS key),
// picks per-row filters (fixed / minsum / pairs / brute-force by real deflate cost),
// and compresses with both Node zlib level 9 and a custom optimal-parse deflate
// (hash-chain LZ77 + dynamic Huffman, block-split), keeping the smallest output.
// Deterministic: fixed work budgets only, no clock / env / randomness.
import { inflateSync, deflateSync, constants } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const W = 1280;
const H = 720;

// ---------- CRC32 / Adler32 / PNG assembly ----------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(bytes: Uint8Array, start: number, end: number): number {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function adler32(bytes: Uint8Array): number {
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) { a += bytes[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}
const SIG = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
function pngOf(chunks: [string, Uint8Array][]): Uint8Array {
  let size = 8;
  for (const [, d] of chunks) size += 12 + d.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIG, 0);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out[at + 4] = type.charCodeAt(0); out[at + 5] = type.charCodeAt(1);
    out[at + 6] = type.charCodeAt(2); out[at + 7] = type.charCodeAt(3);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}
function ihdrOf(width: number, height: number, ct: number): Uint8Array {
  const d = new Uint8Array(13);
  new DataView(d.buffer).setUint32(0, width);
  new DataView(d.buffer).setUint32(4, height);
  d[8] = 8; d[9] = ct;
  return d;
}

// ---------- PNG decode (to RGBA) ----------
function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}
const CH: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
export function decodePng(bytes: Uint8Array): { width: number; height: number; rgba: Uint8Array } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header: { width: number; height: number; colourType: number } | null = null;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), colourType: data[9] };
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }
  if (!header) throw new Error('no IHDR');
  const { width, height, colourType } = header;
  const bpp = CH[colourType];
  const stride = width * bpp;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride, p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) { for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0); }
    else if (ft === 2) { for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0); }
    else if (ft === 3) { for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1); }
    else {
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
    const entries = (palette as Uint8Array).length / 3;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i] * 3;
      rgba[d] = (palette as Uint8Array)[e];
      rgba[d + 1] = (palette as Uint8Array)[e + 1];
      rgba[d + 2] = (palette as Uint8Array)[e + 2];
      rgba[d + 3] = trns !== null && samples[i] < trns.length ? trns[samples[i]] : 255;
    }
  }
  return { width, height, rgba };
}

// ---------- Image analysis / colour-type reduction ----------
interface Colour { r: number; g: number; b: number; a: number; word: number; count: number }
function analyse(rgba: Uint8Array): { opaque: boolean; grey: boolean; colours: Colour[] | null } {
  const n = rgba.length >>> 2;
  let opaque = true, grey = true;
  const counts = new Map<number, number>();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = ((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]) >>> 0;
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  if (many) return { opaque, grey, colours: null };
  const colours: Colour[] = [];
  for (const [c, count] of counts) {
    colours.push({ r: (c >>> 24) & 0xff, g: (c >>> 16) & 0xff, b: (c >>> 8) & 0xff, a: c & 0xff, word: c, count });
  }
  return { opaque, grey, colours };
}
function transparentKey(rgba: Uint8Array, grey: boolean): number {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return -1;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return -1;
  }
  if (key === -1) return -1;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return -1;
  }
  return key;
}
function samplesOf(rgba: Uint8Array, ct: number): Uint8Array {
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
interface Form { colourType: number; bpp: number; samples: Uint8Array; plte: Uint8Array | null; trns: Uint8Array | null; filters: (number | string)[] }
function paletteForm(rgba: Uint8Array, colours: Colour[], order: string): Form {
  const lum = (c: Colour) => 299 * c.r + 587 * c.g + 114 * c.b;
  const entries = [...colours].sort((x, y) => {
    const ta = x.a === 255 ? 1 : 0, tb = y.a === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map<number, number>(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r; plte[i * 3 + 1] = c.g; plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    indices[i] = index.get(((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]) >>> 0) as number;
  }
  return { colourType: 3, bpp: 1, samples: indices, plte, trns, filters: order === 'count' ? [0] : [0, 'minsum', 'brute'] };
}
export function formsOf(rgba: Uint8Array): Form[] {
  const { opaque, grey, colours } = analyse(rgba);
  const forms: Form[] = [];
  if (colours !== null) {
    forms.push(paletteForm(rgba, colours, 'count'));
    forms.push(paletteForm(rgba, colours, 'luminance'));
    if (!grey) return forms;
  }
  const key = opaque ? -1 : transparentKey(rgba, grey);
  let ct: number;
  let trns: Uint8Array | null = null;
  if (grey) {
    ct = opaque || key !== -1 ? 0 : 4;
    if (key !== -1) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== -1 ? 2 : 6;
    if (key !== -1) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct] as number;
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: [0, 1, 2, 4, 'minsum', 'brute'] });
  return forms;
}

// ---------- Filtering ----------
function filterRow(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) { for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0); }
  else if (type === 2) { for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]); }
  else if (type === 3) { for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1); }
  else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}
function signedSum(row: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < row.length; i++) { const v = row[i]; s += v < 128 ? v : 256 - v; }
  return s;
}
const BRUTE_CONTEXT = 32768;
export function filtered(samples: Uint8Array, width: number, height: number, bpp: number, choice: number | string): Uint8Array {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial: Uint8Array[] = [];
  for (let t = 0; t < 5; t++) { const r = new Uint8Array(stride + 1); r[0] = t; trial.push(r); }
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0, best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost: number;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') {
        stamp++;
        let n = 0;
        const row = trial[t].subarray(1);
        for (let i = 1; i < row.length; i++) {
          const pair = (row[i - 1] << 8) | row[i];
          if (seen[pair] !== stamp) { seen[pair] = stamp; n++; }
        }
        cost = n;
      } else {
        cost = deflateSync(trial[t], before.length === 0
          ? { level: 4, memLevel: 9 }
          : { level: 4, memLevel: 9, dictionary: before }).length;
      }
      if (cost < best) { best = cost; type = t; }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// ---------- Custom optimal-parse deflate (zopfli-style, deterministic) ----------
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
function lenSymbol(len: number): number {
  for (let s = 28; s >= 0; s--) if (len >= LEN_BASE[s]) return s;
  return 0;
}
function distSymbol(dist: number): number {
  for (let s = 29; s >= 0; s--) if (dist >= DIST_BASE[s]) return s;
  return 0;
}
// Fixed Huffman lengths (deflate spec) for the first cost pass.
const FIXED_LIT_LEN = new Uint8Array(288);
for (let i = 0; i < 288; i++) FIXED_LIT_LEN[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;

// Package-merge length-limited Huffman (maxLen 15). Returns lengths array or null on failure.
export function packageMergeLengths(freq: Uint32Array, maxLen: number): Uint8Array | null {
  const syms: number[] = [];
  for (let i = 0; i < freq.length; i++) if (freq[i] > 0) syms.push(i);
  const n = syms.length;
  if (n === 0) return null;
  if (n === 1) {
    // A one-symbol Huffman code must still be complete: give a second,
    // never-used symbol a 1-bit code so the Kraft sum is 1.
    const out = new Uint8Array(freq.length);
    out[syms[0]] = 1;
    out[(syms[0] + 1) % freq.length] = 1;
    return out;
  }
  // lists[0]: items sorted by freq ascending: each item {f, set: number[]}
  let cur: { f: number; set: number[] }[] = syms.map((s) => ({ f: freq[s], set: [s] }));
  cur.sort((a, b) => a.f - b.f || a.set[0] - b.set[0]);
  const orig = cur;
  const limit = 2 * n - 2;
  for (let level = 1; level < maxLen; level++) {
    // package cur pairwise
    const packaged: { f: number; set: number[] }[] = [];
    for (let i = 0; i + 1 < cur.length; i += 2) {
      packaged.push({ f: cur[i].f + cur[i + 1].f, set: cur[i].set.concat(cur[i + 1].set) });
    }
    // merge packaged with orig, keep smallest `limit`
    const merged: { f: number; set: number[] }[] = [];
    let a = 0, b = 0;
    while (merged.length < limit && (a < packaged.length || b < orig.length)) {
      if (b >= orig.length || (a < packaged.length && packaged[a].f <= orig[b].f)) merged.push(packaged[a++]);
      else merged.push(orig[b++]);
    }
    cur = merged;
  }
  const lengths = new Uint8Array(freq.length);
  for (const item of cur) for (const s of item.set) lengths[s]++;
  // Validate Kraft sum == 1 (for a complete code with >= 2 symbols).
  let kraft = 0;
  for (let i = 0; i < lengths.length; i++) if (lengths[i] > 0) kraft += 1 << (maxLen - lengths[i]);
  if (kraft !== (1 << maxLen)) return null;
  return lengths;
}
export function huffmanCodes(lengths: Uint8Array): Uint32Array {
  const maxLen = Math.max(...lengths);
  const blCount = new Uint32Array(maxLen + 1);
  for (const l of lengths) if (l > 0) blCount[l]++;
  const nextCode = new Uint32Array(maxLen + 1);
  let code = 0;
  for (let bits = 1; bits <= maxLen; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const codes = new Uint32Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) {
    if (lengths[i] > 0) codes[i] = nextCode[lengths[i]]++;
  }
  return codes;
}
// Reverse bits for deflate (codes are written MSB-first within the code, LSB-first stream).
function reverseBits(code: number, len: number): number {
  let r = 0;
  for (let i = 0; i < len; i++) { r = (r << 1) | (code & 1); code >>>= 1; }
  return r;
}

class BitWriter {
  buf: Uint8Array;
  pos = 0;
  bitBuf = 0;
  bitCnt = 0;
  constructor(cap: number) { this.buf = new Uint8Array(cap); }
  ensure(n: number): void {
    if (this.pos + n + 8 > this.buf.length) {
      const nb = new Uint8Array(Math.max(this.buf.length * 2, this.pos + n + 1024));
      nb.set(this.buf.subarray(0, this.pos));
      this.buf = nb;
    }
  }
  bits(val: number, len: number): void {
    this.bitBuf |= (val & ((1 << len) - 1)) << this.bitCnt;
    this.bitCnt += len;
    while (this.bitCnt >= 8) {
      this.ensure(1);
      this.buf[this.pos++] = this.bitBuf & 0xff;
      this.bitBuf >>>= 8;
      this.bitCnt -= 8;
    }
  }
  // Write a Huffman code (stored MSB-first, emitted LSB-first).
  huff(code: number, len: number): void { this.bits(reverseBits(code, len), len); }
  finish(): Uint8Array {
    if (this.bitCnt > 0) {
      this.ensure(1);
      this.buf[this.pos++] = this.bitBuf & 0xff;
      this.bitBuf = 0; this.bitCnt = 0;
    }
    return this.buf.subarray(0, this.pos);
  }
}

const HASH_BITS = 17;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_MASK = HASH_SIZE - 1;
function hash3(data: Uint8Array, pos: number): number {
  const v = (data[pos] << 16) | (data[pos + 1] << 8) | data[pos + 2];
  return (Math.imul(v, 2654435761) >>> 15) & HASH_MASK;
}
const IS_BOUNDARY = (() => {
  const b = new Uint8Array(259);
  for (const L of [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258]) b[L] = 1;
  return b;
})();
// Scratch space for match candidates (avoids one allocation per position).
const CAND_LEN = new Uint16Array(64);
const CAND_DIST = new Uint32Array(64);
const MAX_CHAIN_DP = 256;
const MAX_CHAIN_GREEDY = 128;
const BLOCK = 524288;

interface Seq { litFreq: Uint32Array; distFreq: Uint32Array; seqLen: Uint16Array; seqDist: Uint32Array; seqLit: Int16Array }

// Longest match at pos via the hash chain; inserts pos into the chain.
function longestMatch(data: Uint8Array, pos: number, head: Int32Array, prev: Int32Array, maxChain: number): { len: number; dist: number } {
  const n = data.length;
  if (pos + 3 > n) return { len: 0, dist: 0 };
  const h = hash3(data, pos);
  let bestLen = 0, bestDist = 0;
  let cand = head[h];
  let chain = 0;
  const maxDist = Math.min(pos, 32768);
  const maxLen = Math.min(258, n - pos);
  while (cand >= 0 && chain < maxChain) {
    const dist = pos - cand;
    if (dist > maxDist) break;
    if (bestLen > 0 && data[cand + bestLen] !== data[pos + bestLen]) { cand = prev[cand]; chain++; continue; }
    let len = 0;
    while (len < maxLen && data[cand + len] === data[pos + len]) len++;
    if (len > bestLen) {
      bestLen = len; bestDist = dist;
      if (len >= maxLen) break;
    }
    cand = prev[cand];
    chain++;
  }
  prev[pos] = head[h];
  head[h] = pos;
  return { len: bestLen, dist: bestDist };
}
// All "record" matches while walking the chain: each entry is the longest
// match found so far at a distinct (closer) distance. Trying every distance
// matters: a slightly shorter match at a much closer distance can be cheaper.
// Returns the number of candidates written into CAND_LEN / CAND_DIST.
function matchCandidates(data: Uint8Array, pos: number, head: Int32Array, prev: Int32Array, maxChain: number): number {
  const n = data.length;
  let count = 0;
  if (pos + 3 > n) return 0;
  const h = hash3(data, pos);
  let bestLen = 0;
  let cand = head[h];
  let chain = 0;
  const maxDist = Math.min(pos, 32768);
  const maxLen = Math.min(258, n - pos);
  while (cand >= 0 && chain < maxChain) {
    const dist = pos - cand;
    if (dist > maxDist) break;
    if (bestLen > 0 && data[cand + bestLen] !== data[pos + bestLen]) { cand = prev[cand]; chain++; continue; }
    let len = 0;
    while (len < maxLen && data[cand + len] === data[pos + len]) len++;
    if (len > bestLen) {
      bestLen = len;
      if (count < 64) { CAND_LEN[count] = len; CAND_DIST[count] = dist; count++; }
      if (len >= maxLen) break;
    }
    cand = prev[cand];
    chain++;
  }
  return count;
}
function insertPos(data: Uint8Array, pos: number, head: Int32Array, prev: Int32Array): void {
  if (pos + 3 > data.length) return;
  const h = hash3(data, pos);
  prev[pos] = head[h];
  head[h] = pos;
}

// Greedy lazy matching (zlib-style): fast first pass whose symbol frequencies
// seed the dynamic-Huffman cost model for the optimal parse.
function greedyParse(data: Uint8Array): Seq {
  const n = data.length;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(30);
  const lens: number[] = [];
  const dists: number[] = [];
  const lits: number[] = [];
  let pos = 0;
  let pending: { len: number; dist: number } | null = null;
  while (pos < n) {
    const m = pending !== null ? pending : longestMatch(data, pos, head, prev, MAX_CHAIN_GREEDY);
    pending = null;
    if (m.len < 3) {
      litFreq[data[pos]]++;
      lens.push(0); dists.push(0); lits.push(data[pos]);
      pos++;
      continue;
    }
    if (pos + 1 < n) {
      const m1 = longestMatch(data, pos + 1, head, prev, MAX_CHAIN_GREEDY);
      if (m1.len > m.len) {
        litFreq[data[pos]]++;
        lens.push(0); dists.push(0); lits.push(data[pos]);
        pos++;
        pending = m1;
        continue;
      }
      // m1 stale after the match jump; its chain insertion stands.
    }
    const ls = lenSymbol(m.len);
    litFreq[257 + ls]++;
    distFreq[distSymbol(m.dist)]++;
    lens.push(m.len); dists.push(m.dist); lits.push(-1);
    for (let k = pos + 2; k < pos + m.len; k++) insertPos(data, k, head, prev);
    pos += m.len;
  }
  litFreq[256]++;
  return {
    litFreq, distFreq,
    seqLen: Uint16Array.from(lens), seqDist: Uint32Array.from(dists), seqLit: Int16Array.from(lits),
  };
}

// Optimal-parse DP with a dynamic-Huffman cost model (one iteration from the
// greedy pass's frequencies). Tries every length-code boundary for the best
// match distance at each position.
function dpParse(data: Uint8Array, litLen: Uint8Array, distLen: Uint8Array): Seq {
  const n = data.length;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const cost = new Float64Array(n + 1).fill(Infinity);
  cost[0] = 0;
  const seqLen = new Uint16Array(n + 1);
  const seqDist = new Uint32Array(n + 1);
  const seqLit = new Int16Array(n + 1).fill(-1);
  // Cost of a match of length L (length-symbol bits + extra bits), dist aside.
  const lenCost = new Float64Array(259);
  for (let L = 3; L <= 258; L++) {
    const ls = lenSymbol(L);
    lenCost[L] = litLen[257 + ls] + LEN_EXTRA[ls];
  }
  const tryLens = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
  for (let i = 0; i < n; i++) {
    const ci = cost[i];
    // Literal.
    const lc = ci + litLen[data[i]];
    if (lc < cost[i + 1]) {
      cost[i + 1] = lc;
      seqLen[i + 1] = 0; seqLit[i + 1] = data[i]; seqDist[i + 1] = 0;
    }
    // Note: longestMatch also inserts position i into the chain; the
    // candidates walk the chain as it stood before that insertion.
    const ncand = matchCandidates(data, i, head, prev, MAX_CHAIN_DP);
    // Insert i into the chain (matchCandidates does not insert).
    insertPos(data, i, head, prev);
    for (let k = 0; k < ncand; k++) {
      const mLen = CAND_LEN[k];
      const mDist = CAND_DIST[k];
      if (mLen < 3) continue;
      const ds = distSymbol(mDist);
      const dc = distLen[ds] + DIST_EXTRA[ds];
      const base = ci + dc;
      for (let t = 0; t < tryLens.length; t++) {
        const L = tryLens[t];
        if (L > mLen) break;
        const c = base + lenCost[L];
        if (c < cost[i + L]) {
          cost[i + L] = c;
          seqLen[i + L] = L; seqDist[i + L] = mDist; seqLit[i + L] = -1;
        }
      }
      if (mLen > 3 && IS_BOUNDARY[mLen] === 0) {
        const c = base + lenCost[mLen];
        if (c < cost[i + mLen]) {
          cost[i + mLen] = c;
          seqLen[i + mLen] = mLen; seqDist[i + mLen] = mDist; seqLit[i + mLen] = -1;
        }
      }
    }
  }
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(30);
  let pos = n;
  const lens: number[] = [];
  const dists: number[] = [];
  const lits: number[] = [];
  while (pos > 0) {
    const L = seqLen[pos];
    if (L === 0) {
      litFreq[seqLit[pos]]++;
      lens.push(0); dists.push(0); lits.push(seqLit[pos]);
      pos -= 1;
    } else {
      const d = seqDist[pos];
      litFreq[257 + lenSymbol(L)]++;
      distFreq[distSymbol(d)]++;
      lens.push(L); dists.push(d); lits.push(-1);
      pos -= L;
    }
  }
  lens.reverse(); dists.reverse(); lits.reverse();
  litFreq[256]++;
  return {
    litFreq, distFreq,
    seqLen: Uint16Array.from(lens), seqDist: Uint32Array.from(dists), seqLit: Int16Array.from(lits),
  };
}

// Encode one block's sequence: dynamic Huffman when the code is valid,
// fixed Huffman otherwise.
function encodeBlock(w: BitWriter, data: Uint8Array, last: boolean, seq: Seq): void {
  const litLengths = packageMergeLengths(seq.litFreq, 15);
  const distLengths = packageMergeLengths(seq.distFreq, 15);
  if (litLengths === null || distLengths === null) {
    encodeBlockFixed(w, seq, last);
    return;
  }
  let hlit = 29;
  while (hlit > 0 && litLengths[256 + hlit] === 0) hlit--;
  let hdist = 29;
  while (hdist > 0 && distLengths[hdist] === 0) hdist--;
  const litCount = 257 + hlit;
  const distCount = 1 + hdist;
  const all = new Uint8Array(litCount + distCount);
  all.set(litLengths.subarray(0, litCount));
  all.set(distLengths.subarray(0, distCount), litCount);
  const clSeq: number[] = [];
  let i = 0;
  while (i < all.length) {
    const v = all[i];
    let run = 1;
    while (i + run < all.length && all[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) { const take = Math.min(r, 138); clSeq.push(18, take - 11); r -= take; }
      if (r >= 3) { clSeq.push(17, r - 3); r = 0; }
      while (r > 0) { clSeq.push(0); r--; }
    } else {
      clSeq.push(v);
      let r = run - 1;
      while (r >= 3) { const take = Math.min(r, 6); clSeq.push(16, take - 3); r -= take; }
      while (r > 0) { clSeq.push(v); r--; }
    }
    i += run;
  }
  const clFreq = new Uint32Array(19);
  for (let k = 0; k < clSeq.length; k++) {
    const s = clSeq[k];
    clFreq[s]++;
    if (s === 16 || s === 17 || s === 18) k++;
  }
  const clLengths = packageMergeLengths(clFreq, 7);
  if (clLengths === null) { encodeBlockFixed(w, seq, last); return; }
  const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
  let hclen = 19;
  while (hclen > 4 && clLengths[CL_ORDER[hclen - 1]] === 0) hclen--;
  const clCodes = huffmanCodes(clLengths);
  const litCodes = huffmanCodes(litLengths);
  const distCodes = huffmanCodes(distLengths);
  w.bits(last ? 1 : 0, 1);
  w.bits(2, 2); // dynamic
  w.bits(litCount - 257, 5);
  w.bits(distCount - 1, 5);
  w.bits(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) w.bits(clLengths[CL_ORDER[k]], 3);
  for (let k = 0; k < clSeq.length; k++) {
    const s = clSeq[k];
    w.huff(clCodes[s], clLengths[s]);
    if (s === 16) w.bits(clSeq[++k], 2);
    else if (s === 17) w.bits(clSeq[++k], 3);
    else if (s === 18) w.bits(clSeq[++k], 7);
  }
  for (let k = 0; k < seq.seqLen.length; k++) {
    if (seq.seqLen[k] === 0) {
      const lit = seq.seqLit[k];
      w.huff(litCodes[lit], litLengths[lit]);
    } else {
      const L = seq.seqLen[k];
      const ls = lenSymbol(L);
      w.huff(litCodes[257 + ls], litLengths[257 + ls]);
      if (LEN_EXTRA[ls] > 0) w.bits(L - LEN_BASE[ls], LEN_EXTRA[ls]);
      const ds = distSymbol(seq.seqDist[k]);
      w.huff(distCodes[ds], distLengths[ds]);
      if (DIST_EXTRA[ds] > 0) w.bits(seq.seqDist[k] - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
  w.huff(litCodes[256], litLengths[256]);
}

const FIXED_LIT_CODES = huffmanCodes(FIXED_LIT_LEN);
const FIXED_DIST_CODES = huffmanCodes(new Uint8Array(30).fill(5));
function encodeBlockFixed(w: BitWriter, seq: Seq, last: boolean): void {
  w.bits(last ? 1 : 0, 1);
  w.bits(1, 2); // fixed Huffman
  for (let k = 0; k < seq.seqLen.length; k++) {
    if (seq.seqLen[k] === 0) {
      const lit = seq.seqLit[k];
      w.huff(FIXED_LIT_CODES[lit], FIXED_LIT_LEN[lit]);
    } else {
      const L = seq.seqLen[k];
      const ls = lenSymbol(L);
      w.huff(FIXED_LIT_CODES[257 + ls], FIXED_LIT_LEN[257 + ls]);
      if (LEN_EXTRA[ls] > 0) w.bits(L - LEN_BASE[ls], LEN_EXTRA[ls]);
      const ds = distSymbol(seq.seqDist[k]);
      w.huff(FIXED_DIST_CODES[ds], 5);
      if (DIST_EXTRA[ds] > 0) w.bits(seq.seqDist[k] - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
  w.huff(FIXED_LIT_CODES[256], FIXED_LIT_LEN[256]);
}

export function deflateOptimal(data: Uint8Array): Uint8Array {
  // Write zlib stream: header bytes 0x78 0xda, then deflate blocks, then adler32.
  // (bits() writes 8 bits LSB-first, which reproduces a raw byte exactly.)
  const out = new BitWriter(Math.max(1024, data.length));
  out.bits(0x78, 8);
  out.bits(0xda, 8);
  const nblocks = Math.max(1, Math.ceil(data.length / BLOCK));
  for (let b = 0; b < nblocks; b++) {
    const chunk = data.subarray(b * BLOCK, Math.min(data.length, (b + 1) * BLOCK));
    const g = greedyParse(chunk);
    const litLen = packageMergeLengths(g.litFreq, 15);
    const distLen = packageMergeLengths(g.distFreq, 15);
    let seq: Seq = g;
    if (litLen !== null && distLen !== null) {
      seq = dpParse(chunk, litLen, distLen);
    }
    encodeBlock(out, chunk, b === nblocks - 1, seq);
  }
  const finished = out.finish();
  const res = new Uint8Array(finished.length + 4);
  res.set(finished);
  new DataView(res.buffer).setUint32(finished.length, adler32(data));
  return res;
}

// ---------- Encode one image ----------
const chunkBytes = (form: Form): number =>
  (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

function pngOfForm(width: number, height: number, form: Form, idat: Uint8Array): Uint8Array {
  const chunks: [string, Uint8Array][] = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

function encodeImage(rgba: Uint8Array, width: number, height: number): Uint8Array {
  const forms = formsOf(rgba);
  // Screen every form x filter choice with zlib level 6; keep the best two
  // distinct filtered datasets.
  interface Cand { form: Form; data: Uint8Array; bytes: number }
  const cands: Cand[] = [];
  for (const form of forms) {
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const z = deflateSync(data, { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY });
      const bytes = z.length + chunkBytes(form);
      cands.push({ form, data, bytes });
    }
  }
  cands.sort((a, b) => a.bytes - b.bytes);
  const best: Cand[] = [];
  for (const c of cands) {
    if (best.length >= 2) break;
    if (best.some((b) => b.data === c.data)) continue;
    best.push(c);
  }
  let bestPng: Uint8Array | null = null;
  let bestLen = Infinity;
  const consider = (form: Form, idat: Uint8Array) => {
    const png = pngOfForm(width, height, form, new Uint8Array(idat));
    if (png.length < bestLen) { bestLen = png.length; bestPng = png; }
  };
  for (const c of best) {
    const z9 = deflateSync(c.data, { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY });
    consider(c.form, z9);
    const z9f = deflateSync(c.data, { level: 9, memLevel: 9, strategy: constants.Z_FILTERED });
    consider(c.form, z9f);
    const z9r = deflateSync(c.data, { level: 9, memLevel: 9, strategy: constants.Z_RLE });
    consider(c.form, z9r);
  }
  // Custom optimal-parse deflate on the single best screened dataset.
  try {
    const opt = deflateOptimal(best[0].data);
    consider(best[0].form, opt);
  } catch { /* fall back to zlib candidates */ }
  return bestPng as Uint8Array;
}

// ---------- Main ----------
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const img = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  if (img.width !== W || img.height !== H) throw new Error(`${id}: unexpected size ${img.width}x${img.height}`);
  const png = encodeImage(img.rgba, img.width, img.height);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), png);
}
