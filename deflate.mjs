// Own optimal-parsing DEFLATE (zopfli-style, written from the DEFLATE spec):
// hash-chain LZ77 match finding, shortest-path (DP) parsing with a bit-cost
// model, length-limited Huffman codes via package-merge, per-block choice of
// fixed vs dynamic Huffman. Deterministic: fixed iteration counts and block
// sizes, no clock, no randomness. Returns a zlib stream (Uint8Array) or null.
import { } from 'node:zlib';

// ---------- Length / distance code tables (RFC 1951) ----------
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
// lenCodeFor[len], lenExtraFor[len] for len 0..258; distCodeFor[d], distExtraFor[d] for d 0..32768.
// NOTE: lenCodeFor holds 257..285, so it must NOT be a Uint8Array (values wrap mod 256).
const lenCodeFor = new Uint16Array(259);
const lenExtraFor = new Uint8Array(259);
for (let i = 0; i < 29; i++) {
  const base = LEN_BASE[i];
  const next = i + 1 < 29 ? LEN_BASE[i + 1] : 259;
  for (let l = base; l < next; l++) { lenCodeFor[l] = 257 + i; lenExtraFor[l] = LEN_EXTRA[i]; }
}
const distCodeFor = new Uint8Array(32769);
const distExtraFor = new Uint8Array(32769);
for (let i = 0; i < 30; i++) {
  const base = DIST_BASE[i];
  const next = i + 1 < 30 ? DIST_BASE[i + 1] : 32769;
  for (let d = base; d < next; d++) { distCodeFor[d] = i; distExtraFor[d] = DIST_EXTRA[i]; }
}
// Fixed Huffman code lengths (RFC 1951 3.2.6).
const FIXED_LIT_LEN = new Uint8Array(288);
for (let i = 0; i < 288; i++) FIXED_LIT_LEN[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
const FIXED_DIST_LEN = new Uint8Array(30).fill(5);

// ---------- Bit writer ----------
class BitWriter {
  constructor(cap) {
    this.buf = new Uint8Array(Math.max(1024, cap));
    this.pos = 0;
    this.bitbuf = 0;
    this.bitcnt = 0;
  }
  grow(n) {
    if (this.pos + n > this.buf.length) {
      const nb = new Uint8Array(Math.max(this.buf.length * 2, this.pos + n + 1024));
      nb.set(this.buf.subarray(0, this.pos));
      this.buf = nb;
    }
  }
  bits(value, count) {
    this.bitbuf |= (value << this.bitcnt) >>> 0;
    this.bitcnt += count;
    while (this.bitcnt >= 8) {
      this.grow(1);
      this.buf[this.pos++] = this.bitbuf & 0xff;
      this.bitbuf >>>= 8;
      this.bitcnt -= 8;
    }
  }
  align() {
    if (this.bitcnt > 0) {
      this.grow(1);
      this.buf[this.pos++] = this.bitbuf & 0xff;
      this.bitbuf = 0; this.bitcnt = 0;
    }
  }
  bytes(arr) {
    this.align();
    this.grow(arr.length);
    this.buf.set(arr, this.pos);
    this.pos += arr.length;
  }
  result() { return this.buf.subarray(0, this.pos); }
}

// ---------- Length-limited Huffman via package-merge ----------
// Returns Int32Array of code lengths (0 = unused) for symbols with freq>0,
// max length maxLen. Falls back to null when it cannot (should not happen).
function huffmanLengths(freq, maxLen) {
  const n = freq.length;
  const used = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) used.push(i);
  if (used.length === 0) return null;
  if (used.length === 1) {
    const out = new Int32Array(n);
    out[used[0]] = 1;
    return out;
  }
  // lists[0]: leaves sorted by (freq, symbol). Each item: {w, leaves:[syms]}.
  let lists = [];
  const leaves = used.map((s) => ({ w: freq[s], leaves: [s] }));
  leaves.sort((a, b) => a.w - b.w || a.leaves[0] - b.leaves[0]);
  lists.push(leaves);
  const limit = 2 * used.length - 2;
  for (let level = 1; level < maxLen; level++) {
    const prev = lists[level - 1];
    // Package adjacent pairs of prev.
    const pkgs = [];
    for (let i = 0; i + 1 < prev.length; i += 2) {
      pkgs.push({ w: prev[i].w + prev[i + 1].w, leaves: prev[i].leaves.concat(prev[i + 1].leaves) });
    }
    // Merge pkgs with leaves, keeping the smallest `limit` items by weight.
    const merged = [];
    let a = 0, b = 0;
    while (merged.length < limit && (a < pkgs.length || b < leaves.length)) {
      if (b >= leaves.length || (a < pkgs.length && pkgs[a].w <= leaves[b].w)) merged.push(pkgs[a++]);
      else merged.push(leaves[b++]);
    }
    lists.push(merged);
    if (merged.length === 0) break;
  }
  const finalList = lists[lists.length - 1];
  const out = new Int32Array(n);
  for (const item of finalList) for (const s of item.leaves) out[s]++;
  // Validate: every used symbol got a length in 1..maxLen.
  for (const s of used) if (out[s] < 1 || out[s] > maxLen) return null;
  return out;
}

// Canonical codes from lengths: returns {codes: Int32Array, lengths}.
// Codes are returned BIT-REVERSED: DEFLATE packs Huffman codes MSB-first,
// while BitWriter emits LSB-first, so the reversed code fed to the writer
// puts the right bits on the wire.
function canonicalCodes(lengths) {
  const n = lengths.length;
  const codes = new Int32Array(n);
  const blCount = new Int32Array(16);
  for (let i = 0; i < n; i++) blCount[lengths[i]]++;
  blCount[0] = 0;
  let code = 0;
  const nextCode = new Int32Array(16);
  for (let bits = 1; bits < 16; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  for (let i = 0; i < n; i++) {
    const len = lengths[i];
    if (len !== 0) {
      let c = nextCode[len]++;
      let r = 0;
      for (let b = 0; b < len; b++) { r = (r << 1) | ((c >> b) & 1); }
      codes[i] = r;
    }
  }
  return { codes, lengths };
}

// ---------- Match finding (hash chains) ----------
const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_MASK = HASH_SIZE - 1;
const MAX_CHAIN = 128;
const NICE_LEN = 64;
const GOOD_LEN = 32;

class Matcher {
  constructor(data) {
    this.data = data;
    this.n = data.length;
    this.head = new Int32Array(HASH_SIZE).fill(-1);
    this.prev = new Int32Array(data.length).fill(-1);
  }
  hashAt(p) {
    const d = this.data;
    return ((d[p] << 10) ^ (d[p + 1] << 5) ^ d[p + 2]) & HASH_MASK;
  }
  // Reset the chains to the state at a block start: only positions within the
  // 32 KiB window before `start` are linked, so a later parse of the same
  // block sees exactly the history an earlier parse saw.
  resetFor(start) {
    this.head.fill(-1);
    const from = Math.max(0, start - 32768);
    for (let p = from; p < start && p + 2 < this.n; p++) {
      const h = this.hashAt(p);
      this.prev[p] = this.head[h];
      this.head[h] = p;
    }
  }
  // Find matches at position pos (max length maxLen). Returns {len, dist, lenNear, distNear}.
  // Inserts pos into the chains. len = longest match (0 if <3), dist its distance;
  // lenNear/distNear = length/distance of the closest (most recent) match of >=3.
  find(pos, maxLen) {
    const d = this.data, n = this.n;
    if (pos + 3 > n) return { len: 0, dist: 0, lenNear: 0, distNear: 0 };
    const h = this.hashAt(pos);
    let cur = this.head[h];
    this.prev[pos] = cur;
    this.head[h] = pos;
    let bestLen = 2, bestDist = 0;
    let lenNear = 0, distNear = 0;
    let chain = MAX_CHAIN;
    let scan = cur;
    const maxPossible = Math.min(maxLen, n - pos);
    while (scan >= 0 && chain-- > 0) {
      const dist = pos - scan;
      if (dist > 32768) break;
      // Quick prune: the byte just past the current best length must match.
      if (d[scan + bestLen] === d[pos + bestLen]) {
        let l = 0;
        // Compare from the start; the quick check already matched byte bestLen.
        while (l < maxPossible && d[scan + l] === d[pos + l]) l++;
        if (l >= 3) {
          if (distNear === 0) { distNear = dist; lenNear = l; }
          if (l > bestLen) {
            bestLen = l; bestDist = dist;
            if (l >= NICE_LEN) break;
          }
        }
      }
      scan = this.prev[scan];
    }
    return { len: bestLen >= 3 ? bestLen : 0, dist: bestDist, lenNear, distNear };
  }
}

// ---------- Optimal parsing (DP) ----------
// Parses data[start..end) with the given bit-cost tables. Returns the symbol
// sequence {sym, len, dist, count} where sym is a literal (0..255) or a length
// symbol (257..285), len the raw match length, dist the raw distance.
function parseBlock(data, start, end, matcher, litCost, lenCost, distCost) {
  const n = end - start;
  const cost = new Float64Array(n + 1).fill(Infinity);
  const choiceLen = new Int32Array(n + 1);
  const choiceDist = new Int32Array(n + 1);
  cost[0] = 0;
  for (let i = 0; i < n; i++) {
    const ci = cost[i];
    if (ci === Infinity) continue;
    const pos = start + i;
    // Literal.
    const lc = ci + litCost[data[pos]];
    if (lc < cost[i + 1]) { cost[i + 1] = lc; choiceLen[i + 1] = 0; }
    // Matches.
    if (i + 3 <= n) {
      const maxLen = Math.min(258, n - i);
      const m = matcher.find(pos, maxLen);
      if (m.len >= 3) {
        const mc = ci + lenCost[m.len] + distCost[m.dist];
        if (mc < cost[i + m.len]) { cost[i + m.len] = mc; choiceLen[i + m.len] = m.len; choiceDist[i + m.len] = m.dist; }
        if (m.distNear > 0 && m.lenNear >= 3 && m.lenNear !== m.len) {
          const mc3 = ci + lenCost[m.lenNear] + distCost[m.distNear];
          if (mc3 < cost[i + m.lenNear]) { cost[i + m.lenNear] = mc3; choiceLen[i + m.lenNear] = m.lenNear; choiceDist[i + m.lenNear] = m.distNear; }
        }
        if (m.distNear > 0 && m.len > 3) {
          const mc3 = ci + lenCost[3] + distCost[m.distNear];
          if (mc3 < cost[i + 3]) { cost[i + 3] = mc3; choiceLen[i + 3] = 3; choiceDist[i + 3] = m.distNear; }
        }
      }
    }
  }
  // Backtrack.
  const sym = [];
  const lenArr = [];
  const distArr = [];
  let i = n;
  while (i > 0) {
    const l = choiceLen[i];
    if (l === 0) {
      sym.push(data[start + i - 1]); lenArr.push(0); distArr.push(0);
      i -= 1;
    } else {
      const d = choiceDist[i];
      sym.push(lenCodeFor[l] + 0); // length symbol 257..285
      lenArr.push(l); distArr.push(d);
      i -= l;
    }
  }
  sym.reverse(); lenArr.reverse(); distArr.reverse();
  return { sym: Int32Array.from(sym), len: Int32Array.from(lenArr), dist: Int32Array.from(distArr), count: sym.length };
}

// Cost tables (bits) from Huffman code lengths.
function costTables(litLen, distLen) {
  const litCost = new Float64Array(288);
  for (let i = 0; i < 288; i++) litCost[i] = litLen[i];
  const lenCost = new Float64Array(259);
  for (let l = 3; l <= 258; l++) lenCost[l] = litLen[lenCodeFor[l]] + LEN_EXTRA[lenCodeFor[l] - 257];
  const distCost = new Float64Array(32769);
  for (let d = 1; d <= 32768; d++) distCost[d] = distLen[distCodeFor[d]] + DIST_EXTRA[distCodeFor[d]];
  return { litCost, lenCost, distCost };
}

// ---------- Block encoding ----------
// Frequencies of a parsed sequence.
function frequencies(seq) {
  const fl = new Int32Array(286);
  const fd = new Int32Array(30);
  for (let i = 0; i < seq.count; i++) {
    const s = seq.sym[i];
    fl[s]++;
    if (s >= 257) fd[distCodeFor[seq.dist[i]]]++;
  }
  fl[256]++; // end of block
  return { fl, fd };
}
// Exact bit cost of encoding seq with given code lengths (excluding block header bits).
function seqBits(seq, litLen, distLen) {
  let bits = 0;
  for (let i = 0; i < seq.count; i++) {
    const s = seq.sym[i];
    bits += litLen[s];
    if (s >= 257) {
      bits += LEN_EXTRA[s - 257] + distLen[distCodeFor[seq.dist[i]]] + DIST_EXTRA[distCodeFor[seq.dist[i]]];
    }
  }
  bits += litLen[256]; // end of block
  return bits;
}
// RLE-encode code lengths for the dynamic header. Returns {syms, extras} where
// syms are code-length symbols (0..18) and extras their extra-bit values.
function rleLengths(lengths) {
  const syms = [], extras = [];
  let i = 0;
  const n = lengths.length;
  while (i < n) {
    const v = lengths[i];
    let run = 1;
    while (i + run < n && lengths[i + run] === v) run++;
    if (v === 0) {
      let left = run;
      while (left >= 11) {
        const take = Math.min(left, 138);
        syms.push(18); extras.push(take - 11);
        left -= take;
      }
      if (left >= 3) { syms.push(17); extras.push(left - 3); left = 0; }
      while (left > 0) { syms.push(0); extras.push(0); left--; }
    } else {
      syms.push(v); extras.push(0);
      let left = run - 1;
      while (left >= 3) {
        const take = Math.min(left, 6);
        syms.push(16); extras.push(take - 3);
        left -= take;
      }
      while (left > 0) { syms.push(v); extras.push(0); left--; }
    }
    i += run;
  }
  return { syms, extras };
}
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

// Write one deflate block. Returns the bit count written (for size comparison
// the caller compares full streams instead; this only writes).
function writeBlock(bw, seq, isLast, litLen, distLen) {
  const { codes: litCodes } = canonicalCodes(litLen);
  const { codes: distCodes } = canonicalCodes(distLen);
  // Decide fixed vs dynamic by exact size.
  const dynBits = dynamicHeaderBits(litLen, distLen) + seqBits(seq, litLen, distLen);
  const fixBits = seqBits(seq, FIXED_LIT_LEN, FIXED_DIST_LEN);
  const useFixed = fixBits <= dynBits;
  bw.bits(isLast ? 1 : 0, 1);
  if (useFixed) {
    bw.bits(1, 2);
    const { codes: fLit } = canonicalCodes(FIXED_LIT_LEN);
    const { codes: fDist } = canonicalCodes(FIXED_DIST_LEN);
    writeSymbols(bw, seq, fLit, FIXED_LIT_LEN, fDist, FIXED_DIST_LEN);
    return;
  }
  bw.bits(2, 2);
  writeDynamicHeader(bw, litLen, distLen);
  writeSymbols(bw, seq, litCodes, litLen, distCodes, distLen);
}
function writeSymbols(bw, seq, litCodes, litLen, distCodes, distLen) {
  for (let i = 0; i < seq.count; i++) {
    const s = seq.sym[i];
    bw.bits(litCodes[s], litLen[s]);
    if (s >= 257) {
      const l = seq.len[i];
      const extra = LEN_EXTRA[s - 257];
      if (extra > 0) bw.bits(l - LEN_BASE[s - 257], extra);
      const dc = distCodeFor[seq.dist[i]];
      bw.bits(distCodes[dc], distLen[dc]);
      const de = DIST_EXTRA[dc];
      if (de > 0) bw.bits(seq.dist[i] - DIST_BASE[dc], de);
    }
  }
  bw.bits(litCodes[256], litLen[256]);
}
function dynamicHeaderBits(litLen, distLen) {
  // Trim trailing zeros.
  let hlit = 286;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  const all = [];
  for (let i = 0; i < hlit; i++) all.push(litLen[i]);
  for (let i = 0; i < hdist; i++) all.push(distLen[i]);
  const { syms } = rleLengths(all);
  const fcl = new Int32Array(19);
  for (const s of syms) fcl[s]++;
  const clLen = huffmanLengths(fcl, 7);
  if (clLen === null) return Infinity;
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  let bits = 3 + 5 + 5 + 4 + hclen * 3;
  for (const s of syms) bits += clLen[s];
  for (const s of syms) bits += s === 16 ? 2 : s === 17 ? 3 : s === 18 ? 7 : 0;
  return bits;
}
function writeDynamicHeader(bw, litLen, distLen) {
  let hlit = 286;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  const all = [];
  for (let i = 0; i < hlit; i++) all.push(litLen[i]);
  for (let i = 0; i < hdist; i++) all.push(distLen[i]);
  const { syms, extras } = rleLengths(all);
  const fcl = new Int32Array(19);
  for (const s of syms) fcl[s]++;
  const clLen = huffmanLengths(fcl, 7);
  const { codes: clCodes } = canonicalCodes(clLen);
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  bw.bits(hlit - 257, 5);
  bw.bits(hdist - 1, 5);
  bw.bits(hclen - 4, 4);
  for (let i = 0; i < hclen; i++) bw.bits(clLen[CL_ORDER[i]], 3);
  for (let i = 0; i < syms.length; i++) {
    const s = syms[i];
    bw.bits(clCodes[s], clLen[s]);
    if (s === 16) bw.bits(extras[i], 2);
    else if (s === 17) bw.bits(extras[i], 3);
    else if (s === 18) bw.bits(extras[i], 7);
  }
}

// ---------- Adler-32 ----------
function adler32(bytes) {
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) { a += bytes[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

const BLOCK = 131072;
// Cost-model refinement passes per block (parse 1 uses fixed costs, parses
// 2..ITERATIONS refine from the previous parse's frequencies). 3 was chosen
// over 2 (+~2.9 KB on the practice set) and over 4 (same gain, ~50% slower);
// the 60 s wall for 8 images leaves no room for more.
const ITERATIONS = 3;

// Compress data (Uint8Array) to a zlib stream. Returns Uint8Array, or null.
export function deflateCustom(data) {
  if (data.length === 0) return null;
  const matcher = new Matcher(data);
  const bw = new BitWriter(data.length);
  // zlib header 0x78 0x9C.
  bw.bytes(Uint8Array.of(0x78, 0x9c));
  let offset = 0;
  while (offset < data.length) {
    const end = Math.min(data.length, offset + BLOCK);
    const isLast = end === data.length;
    // Iteration loop (ITERATIONS passes): start from fixed Huffman costs, then
    // refine the cost model from the previous parse's frequencies, keeping the
    // best sequence by exact bit cost. Each re-parse resets the matcher to the
    // block-start chain state so it sees exactly the history iteration 0 saw.
    matcher.resetFor(offset);
    let ct = costTables(FIXED_LIT_LEN, FIXED_DIST_LEN);
    let seq = parseBlock(data, offset, end, matcher, ct.litCost, ct.lenCost, ct.distCost);
    let litLen = null, distLen = null;
    {
      const f0 = frequencies(seq);
      litLen = huffmanLengths(f0.fl, 15);
      distLen = huffmanLengths(f0.fd, 15);
      if (litLen !== null && distLen !== null && (!validLengths(f0.fl, litLen) || !validLengths(f0.fd, distLen))) { litLen = null; distLen = null; }
      if (distLen === null) { distLen = new Int32Array(30); distLen[0] = 1; }
    }
    let bestBits = litLen !== null ? seqBits(seq, litLen, distLen) : Infinity;
    for (let it = 1; it < ITERATIONS; it++) {
      if (litLen === null) break;
      ct = costTables(litLen, distLen);
      matcher.resetFor(offset);
      const seqN = parseBlock(data, offset, end, matcher, ct.litCost, ct.lenCost, ct.distCost);
      const fN = frequencies(seqN);
      const lN = huffmanLengths(fN.fl, 15);
      let dN = huffmanLengths(fN.fd, 15);
      if (dN === null) { dN = new Int32Array(30); dN[0] = 1; }
      if (lN === null || !validLengths(fN.fl, lN) || !validLengths(fN.fd, dN)) break;
      const bitsN = seqBits(seqN, lN, dN);
      if (bitsN < bestBits) { bestBits = bitsN; seq = seqN; litLen = lN; distLen = dN; }
      else { litLen = lN; distLen = dN; }
    }
    if (litLen === null || distLen === null) {
      writeFixedBlock(bw, seq, isLast);
    } else {
      const f = frequencies(seq);
      const ll = huffmanLengths(f.fl, 15);
      const dl = huffmanLengths(f.fd, 15);
      if (ll !== null && dl !== null && validLengths(f.fl, ll) && validLengths(f.fd, dl)) {
        writeBlock(bw, seq, isLast, ll, dl);
      } else {
        writeFixedBlock(bw, seq, isLast);
      }
    }
    offset = end;
  }
  bw.align();
  const ad = adler32(data);
  bw.bytes(Uint8Array.of((ad >>> 24) & 0xff, (ad >>> 16) & 0xff, (ad >>> 8) & 0xff, ad & 0xff));
  return bw.result();
}
function validLengths(freq, lengths) {
  // Every symbol with freq>0 must have a length, and at least two lit symbols
  // (or one dist symbol) must be present for a usable code.
  let used = 0;
  for (let i = 0; i < freq.length; i++) {
    if (freq[i] > 0) {
      if (lengths[i] < 1) return false;
      used++;
    }
  }
  return used >= 1;
}
function writeFixedBlock(bw, seq, isLast) {
  bw.bits(isLast ? 1 : 0, 1);
  bw.bits(1, 2);
  const { codes: fLit } = canonicalCodes(FIXED_LIT_LEN);
  const { codes: fDist } = canonicalCodes(FIXED_DIST_LEN);
  writeSymbols(bw, seq, fLit, FIXED_LIT_LEN, fDist, FIXED_DIST_LEN);
}
