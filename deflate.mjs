// A small from-scratch DEFLATE encoder: lazy LZ77 matching over hash chains plus
// dynamic Huffman coding. Pure JavaScript, no dependencies. Input: a Uint8Array,
// output: raw DEFLATE bytes (no zlib wrapper). Deterministic: no clock, no randomness;
// every choice is a function of the input bytes.
//
// The encoder is written for PNG filtered data: long runs of similar rows, so matches
// are long and the dictionary stays useful across the whole image. Blocks are 256 KiB
// with the 32 KiB window shared across blocks (like zlib); only the Huffman trees reset.

// ---- bit writer (LSB-first) ----
class BitWriter {
  constructor() { this.bytes = []; this.acc = 0; this.nbits = 0; }
  put(value, len) {
    this.acc |= (value & ((1 << len) - 1)) << this.nbits;
    this.nbits += len;
    while (this.nbits >= 8) { this.bytes.push(this.acc & 0xff); this.acc >>>= 8; this.nbits -= 8; }
  }
  align() {
    if (this.nbits > 0) { this.bytes.push(this.acc & 0xff); this.acc = 0; this.nbits = 0; }
  }
  result() { return Uint8Array.from(this.bytes); }
}

// ---- DEFLATE constants (RFC 1951) ----
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function lenCode(len) {
  // Length 258 is code 285 alone (code 284 covers 227-257, despite its 5 extra
  // bits reaching 258: that value is reserved for 285).
  if (len === 258) return 28;
  for (let i = 0; i < 28; i++) {
    const max = LEN_BASE[i] + (LEN_EXTRA[i] ? (1 << LEN_EXTRA[i]) - 1 : 0);
    if (len <= max) return i;
  }
  return 28;
}
function distCode(dist) {
  for (let i = 0; i < 30; i++) {
    const max = DIST_BASE[i] + (DIST_EXTRA[i] ? (1 << DIST_EXTRA[i]) - 1 : 0);
    if (dist <= max) return i;
  }
  return 29;
}

// ---- Huffman: lengths from frequencies (max 15, zlib-style overflow fix) ----
function huffmanLengths(freq, maxBits) {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  const syms = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  if (syms.length === 0) return lengths;
  if (syms.length === 1) { lengths[syms[0]] = 1; return lengths; }
  const heap = [];
  const heapPush = (nd) => {
    heap.push(nd);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heap[p].f <= heap[i].f) break;
      [heap[p], heap[i]] = [heap[i], heap[p]];
      i = p;
    }
  };
  const heapPop = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length > 0) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1, r = l + 1;
        let m = i;
        if (l < heap.length && heap[l].f < heap[m].f) m = l;
        if (r < heap.length && heap[r].f < heap[m].f) m = r;
        if (m === i) break;
        [heap[m], heap[i]] = [heap[i], heap[m]];
        i = m;
      }
    }
    return top;
  };
  for (const s of syms) heapPush({ f: freq[s], leaves: [s] });
  const depth = new Uint8Array(n);
  while (heap.length > 1) {
    const a = heapPop();
    const b = heapPop();
    for (const s of a.leaves) depth[s]++;
    for (const s of b.leaves) depth[s]++;
    heapPush({ f: a.f + b.f, leaves: a.leaves.concat(b.leaves) });
  }
  const blCount = new Int32Array(maxBits + 1);
  for (const s of syms) blCount[Math.min(depth[s], maxBits)]++;
  let over = 0;
  for (const s of syms) if (depth[s] > maxBits) over++;
  while (over > 0) {
    let bits = maxBits - 1;
    while (bits > 0 && blCount[bits] === 0) bits--;
    blCount[bits]--;
    blCount[bits + 1] += 2;
    blCount[maxBits]--;
    over -= 2;
  }
  const order = syms.slice().sort((a, b) => freq[b] - freq[a] || a - b);
  let idx = 0;
  for (let bits = 1; bits <= maxBits; bits++) {
    for (let k = 0; k < blCount[bits]; k++) lengths[order[idx++]] = bits;
  }
  return lengths;
}

// Canonical codes from lengths.
function huffmanCodes(lengths) {
  const maxBits = Math.max(0, ...lengths);
  const blCount = new Int32Array(maxBits + 1);
  for (const l of lengths) if (l > 0) blCount[l]++;
  const nextCode = new Int32Array(maxBits + 1);
  let code = 0;
  for (let bits = 1; bits <= maxBits; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const codes = new Uint32Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) {
    const l = lengths[i];
    if (l > 0) codes[i] = nextCode[l]++;
  }
  return codes;
}

function reverseBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) { r = (r << 1) | (code & 1); code >>>= 1; }
  return r;
}

// ---- LZ77 matching ----
const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_MASK = HASH_SIZE - 1;
const MIN_MATCH = 3;
const MAX_MATCH = 258;

function hash3(d, i) {
  return (((d[i] << 10) ^ (d[i + 1] << 5) ^ d[i + 2]) & HASH_MASK);
}

// Longest match for data at pos (pos+2 < end) from the chain tables.
function findMatch(data, pos, end, head, prev, maxChain) {
  const h = hash3(data, pos);
  let bestLen = 0;
  let bestDist = 0;
  let cand = head[h];
  let chain = 0;
  const maxLen = Math.min(MAX_MATCH, end - pos);
  const limit = pos - 32768;
  while (cand >= 0 && cand > limit && chain < maxChain) {
    chain++;
    if (bestLen > 0 && (cand + bestLen >= end || data[cand + bestLen] !== data[pos + bestLen])) {
      cand = prev[cand];
      continue;
    }
    let len = 0;
    while (len < maxLen && data[cand + len] === data[pos + len]) len++;
    if (len > bestLen && len >= MIN_MATCH) {
      bestLen = len;
      bestDist = pos - cand;
      if (len >= maxLen) break;
    }
    cand = prev[cand];
  }
  return { len: bestLen, dist: bestDist };
}

// Lazy parse of data[lo, hi): tokens plus literal/length and distance frequencies.
function lazyParse(data, lo, hi, head, prev, maxChain) {
  const tokens = [];
  const litFreq = new Int32Array(286);
  const distFreq = new Int32Array(30);
  let pos = lo;
  while (pos < hi) {
    let curLen = 0, curDist = 0;
    if (pos + MIN_MATCH <= hi) {
      const m = findMatch(data, pos, hi, head, prev, maxChain);
      curLen = m.len; curDist = m.dist;
    }
    if (pos + 2 < hi) {
      const h = hash3(data, pos);
      prev[pos] = head[h];
      head[h] = pos;
    }
    if (curLen >= MIN_MATCH) {
      let nextLen = 0;
      if (pos + 1 + MIN_MATCH <= hi) {
        nextLen = findMatch(data, pos + 1, hi, head, prev, maxChain).len;
      }
      if (nextLen > curLen) {
        tokens.push({ lit: data[pos] });
        litFreq[data[pos]]++;
        pos++;
        continue;
      }
      tokens.push({ len: curLen, dist: curDist });
      litFreq[257 + lenCode(curLen)]++;
      distFreq[distCode(curDist)]++;
      for (let k = 1; k < curLen; k++) {
        const p = pos + k;
        if (p + 2 < hi) {
          const h = hash3(data, p);
          prev[p] = head[h];
          head[h] = p;
        }
      }
      pos += curLen;
    } else {
      tokens.push({ lit: data[pos] });
      litFreq[data[pos]]++;
      pos++;
    }
  }
  litFreq[256] = 1; // end of block
  return { tokens, litFreq, distFreq };
}

// ---- dynamic block header ----
function writeDynamicHeader(w, litLen, distLen) {
  let hlit = 286;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  const all = [];
  for (let i = 0; i < hlit; i++) all.push(litLen[i]);
  for (let i = 0; i < hdist; i++) all.push(distLen[i]);
  const seq = [];
  let i = 0;
  while (i < all.length) {
    const v = all[i];
    let run = 1;
    while (i + run < all.length && all[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) { const n = Math.min(r, 138); seq.push({ s: 18, e: n - 11, eb: 7 }); r -= n; }
      if (r >= 3) { seq.push({ s: 17, e: r - 3, eb: 3 }); r = 0; }
      while (r > 0) { seq.push({ s: 0, e: 0, eb: 0 }); r--; }
    } else {
      seq.push({ s: v, e: 0, eb: 0 });
      let r = run - 1;
      while (r >= 3) { const n = Math.min(r, 6); seq.push({ s: 16, e: n - 3, eb: 2 }); r -= n; }
      while (r > 0) { seq.push({ s: v, e: 0, eb: 0 }); r--; }
    }
    i += run;
  }
  const clFreq = new Int32Array(19);
  for (const t of seq) clFreq[t.s]++;
  const clLen = huffmanLengths(clFreq, 7);
  let clSyms = 0;
  for (let k = 0; k < 19; k++) if (clLen[k] > 0) clSyms++;
  if (clSyms < 2) {
    for (let k = 0; k < 19 && clSyms < 2; k++) {
      if (clLen[k] === 0) { clLen[k] = 1; clSyms++; }
    }
  }
  const clCode = huffmanCodes(clLen);
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  w.put(hlit - 257, 5);
  w.put(hdist - 1, 5);
  w.put(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) w.put(clLen[CL_ORDER[k]], 3);
  for (const t of seq) {
    w.put(reverseBits(clCode[t.s], clLen[t.s]), clLen[t.s]);
    if (t.eb > 0) w.put(t.e, t.eb);
  }
}

function writeTokens(w, tokens, litLen, litCode, distLen, distCodes) {
  for (const t of tokens) {
    if (t.lit !== undefined) {
      w.put(reverseBits(litCode[t.lit], litLen[t.lit]), litLen[t.lit]);
    } else {
      const lc = lenCode(t.len);
      w.put(reverseBits(litCode[257 + lc], litLen[257 + lc]), litLen[257 + lc]);
      if (LEN_EXTRA[lc] > 0) w.put(t.len - LEN_BASE[lc], LEN_EXTRA[lc]);
      const dc = distCode(t.dist);
      w.put(reverseBits(distCodes[dc], distLen[dc]), distLen[dc]);
      if (DIST_EXTRA[dc] > 0) w.put(t.dist - DIST_BASE[dc], DIST_EXTRA[dc]);
    }
  }
  w.put(reverseBits(litCode[256], litLen[256]), litLen[256]);
}

// Fixed Huffman lengths/codes (RFC 1951).
const FIXED_LIT_LEN = new Uint8Array(288);
for (let i = 0; i < 144; i++) FIXED_LIT_LEN[i] = 8;
for (let i = 144; i < 256; i++) FIXED_LIT_LEN[i] = 9;
for (let i = 256; i < 280; i++) FIXED_LIT_LEN[i] = 7;
for (let i = 280; i < 288; i++) FIXED_LIT_LEN[i] = 8;
const FIXED_DIST_LEN = new Uint8Array(30).fill(5);
const FIXED_LIT_CODE = huffmanCodes(FIXED_LIT_LEN);
const FIXED_DIST_CODE = huffmanCodes(FIXED_DIST_LEN);

// Compress one block of data[lo,hi). head/prev are the shared LZ77 chain tables
// (the 32 KiB window is kept across blocks, like zlib; only the Huffman trees reset).
function compressBlock(data, lo, hi, w, maxChain, head, prev) {
  const { tokens, litFreq, distFreq } = lazyParse(data, lo, hi, head, prev, maxChain);
  let staticBits = 0;
  for (const t of tokens) {
    if (t.lit !== undefined) staticBits += FIXED_LIT_LEN[t.lit];
    else {
      const lc = lenCode(t.len);
      staticBits += FIXED_LIT_LEN[257 + lc] + LEN_EXTRA[lc];
      const dc = distCode(t.dist);
      staticBits += FIXED_DIST_LEN[dc] + DIST_EXTRA[dc];
    }
  }
  staticBits += FIXED_LIT_LEN[256];
  const litLen = huffmanLengths(litFreq, 15);
  const distLen = huffmanLengths(distFreq, 15);
  let litSyms = 0, distSyms = 0;
  for (let i = 0; i < 286; i++) if (litLen[i] > 0) litSyms++;
  for (let i = 0; i < 30; i++) if (distLen[i] > 0) distSyms++;
  let dynBits = Infinity;
  if (litSyms >= 2 && distSyms >= 1) {
    dynBits = 0;
    for (const t of tokens) {
      if (t.lit !== undefined) dynBits += litLen[t.lit];
      else {
        const lc = lenCode(t.len);
        dynBits += litLen[257 + lc] + LEN_EXTRA[lc];
        const dc = distCode(t.dist);
        dynBits += distLen[dc] + DIST_EXTRA[dc];
      }
    }
    dynBits += litLen[256];
    const scratch = new BitWriter();
    writeDynamicHeader(scratch, litLen, distLen);
    dynBits += scratch.nbits + scratch.bytes.length * 8;
  }
  const storedBits = (hi - lo + 5) * 8;
  if (storedBits <= staticBits && storedBits <= dynBits) {
    return { kind: 'stored', bits: storedBits, tokens: null };
  }
  if (dynBits < staticBits) {
    return { kind: 'dynamic', bits: dynBits, tokens, litLen, distLen };
  }
  return { kind: 'static', bits: staticBits, tokens };
}

/** Compress a whole Uint8Array into raw DEFLATE bytes. */
export function deflateOptimal(data, { blockSize = 262144, maxChain = 4096 } = {}) {
  const w = new BitWriter();
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(data.length).fill(-1);
  let pos = 0;
  while (pos < data.length) {
    const hi = Math.min(data.length, pos + blockSize);
    const last = hi === data.length;
    const res = compressBlock(data, pos, hi, w, maxChain, head, prev);
    if (res.kind === 'stored') {
      w.put(last ? 1 : 0, 1);
      w.put(0, 2);
      w.align();
      const len = hi - pos;
      w.bytes.push(len & 0xff, (len >>> 8) & 0xff, (~len) & 0xff, ((~len) >>> 8) & 0xff);
      for (let i = pos; i < hi; i++) w.bytes.push(data[i]);
    } else if (res.kind === 'static') {
      w.put(last ? 1 : 0, 1);
      w.put(1, 2);
      writeTokens(w, res.tokens, FIXED_LIT_LEN, FIXED_LIT_CODE, FIXED_DIST_LEN, FIXED_DIST_CODE);
    } else {
      w.put(last ? 1 : 0, 1);
      w.put(2, 2);
      writeDynamicHeader(w, res.litLen, res.distLen);
      const litCode = huffmanCodes(res.litLen);
      const distCodeArr = huffmanCodes(res.distLen);
      writeTokens(w, res.tokens, res.litLen, litCode, res.distLen, distCodeArr);
    }
    pos = hi;
  }
  w.align();
  return w.result();
}
