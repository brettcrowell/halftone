/**
 * Fast, allocation-friendly 32-bit byte-renormalizing rANS (Range Asymmetric
 * Numeral Systems) entropy coder for compact 32-symbol alphabets.
 *
 * Achieves near-Shannon-entropy fractional-bit coding (e.g. predictable zeros
 * cost ~0.05-0.2 bits instead of >= 1 bit) with O(1) table-lookup decoding.
 */

const PROB_BITS = 12;
const PROB_SCALE = 1 << PROB_BITS; // 4096
const RANS_L = 1 << 16; // 65536
export const RANS_ALPHABET = 32;

const MODE_CONST = 0;
const MODE_RANS = 1;

export class RansEncoder {
  private readonly counts = new Uint32Array(RANS_ALPHABET);
  private readonly freqs = new Uint16Array(RANS_ALPHABET);
  private readonly starts = new Uint16Array(RANS_ALPHABET);
  private scratch = new Uint8Array(65536);

  private ensureScratch(needed: number): void {
    if (needed <= this.scratch.length) return;
    let next = this.scratch.length << 1;
    while (next < needed) next <<= 1;
    this.scratch = new Uint8Array(next);
  }

  /**
   * Encode `symbolCount` symbols (`symbols[0..symbolCount-1]`, each in `0..31`)
   * into a self-contained byte view (valid until the next `encode` call).
   */
  encode(symbols: Uint8Array, symbolCount: number): Uint8Array {
    if (symbolCount === 0) {
      this.scratch[0] = MODE_CONST;
      this.scratch[1] = 0;
      return this.scratch.subarray(0, 2);
    }

    const counts = this.counts;
    counts.fill(0);
    for (let i = 0; i < symbolCount; i++) {
      counts[symbols[i]]++;
    }

    let unique = 0;
    let lastSym = 0;
    let mask = 0;
    for (let s = 0; s < RANS_ALPHABET; s++) {
      if (counts[s] > 0) {
        unique++;
        lastSym = s;
        mask |= 1 << s;
      }
    }

    // Degenerate single-symbol stream: 2 bytes total
    if (unique === 1) {
      this.scratch[0] = MODE_CONST;
      this.scratch[1] = lastSym;
      return this.scratch.subarray(0, 2);
    }

    // Normalize counts to sum to exact PROB_SCALE (4096), each present symbol >= 1
    const freqs = this.freqs;
    freqs.fill(0);
    let freqSum = 0;
    for (let s = 0; s < RANS_ALPHABET; s++) {
      if (counts[s] > 0) {
        const f = Math.max(1, Math.round((counts[s] * PROB_SCALE) / symbolCount));
        freqs[s] = f;
        freqSum += f;
      }
    }

    // Adjust sum to exact PROB_SCALE by nudging largest frequencies
    while (freqSum !== PROB_SCALE) {
      if (freqSum > PROB_SCALE) {
        let bestS = -1;
        let bestF = 1;
        for (let s = 0; s < RANS_ALPHABET; s++) {
          if (freqs[s] > bestF) {
            bestF = freqs[s];
            bestS = s;
          }
        }
        freqs[bestS]--;
        freqSum--;
      } else {
        let bestS = -1;
        let bestC = 0;
        for (let s = 0; s < RANS_ALPHABET; s++) {
          if (counts[s] > bestC) {
            bestC = counts[s];
            bestS = s;
          }
        }
        freqs[bestS]++;
        freqSum++;
      }
    }

    // Build cumulative starts
    const starts = this.starts;
    let cum = 0;
    for (let s = 0; s < RANS_ALPHABET; s++) {
      starts[s] = cum;
      cum += freqs[s];
    }

    // Encode symbols in reverse order, writing bytes backwards from end of scratch
    // Worst-case expansion is < 2 bytes/symbol + header
    this.ensureScratch(symbolCount * 2 + 128);
    const buf = this.scratch;
    let writePos = buf.length;
    let state = RANS_L;

    for (let i = symbolCount - 1; i >= 0; i--) {
      const s = symbols[i];
      const f = freqs[s];
      const xMax = ((RANS_L >>> PROB_BITS) << 8) * f; // 4096 * f
      while (state >= xMax) {
        buf[--writePos] = state & 0xff;
        state >>>= 8;
      }
      const q = (state / f) | 0;
      const r = state - q * f;
      state = (q << PROB_BITS) + starts[s] + r;
    }

    // Flush final 32-bit state (big-endian)
    buf[--writePos] = state & 0xff;
    buf[--writePos] = (state >>> 8) & 0xff;
    buf[--writePos] = (state >>> 16) & 0xff;
    buf[--writePos] = (state >>> 24) & 0xff;

    const payloadLen = buf.length - writePos;

    // Serialize header at start of scratch buffer:
    // [mode=1][mask u32 LE][freqs varint for all present symbols except last][payloadLen u32 LE][payload]
    let hPos = 0;
    buf[hPos++] = MODE_RANS;
    buf[hPos++] = mask & 0xff;
    buf[hPos++] = (mask >>> 8) & 0xff;
    buf[hPos++] = (mask >>> 16) & 0xff;
    buf[hPos++] = (mask >>> 24) & 0xff;

    for (let s = 0; s < RANS_ALPHABET; s++) {
      if (freqs[s] === 0 || s === lastSym) continue;
      const v = freqs[s] - 1; // 0..4094
      if (v < 128) {
        buf[hPos++] = v;
      } else {
        buf[hPos++] = 0x80 | (v >>> 8);
        buf[hPos++] = v & 0xff;
      }
    }

    // Store payload byte length so caller knows exact end offset
    buf[hPos++] = payloadLen & 0xff;
    buf[hPos++] = (payloadLen >>> 8) & 0xff;
    buf[hPos++] = (payloadLen >>> 16) & 0xff;
    buf[hPos++] = (payloadLen >>> 24) & 0xff;

    // Move backwards-written payload right after header (safe because hPos <= writePos)
    buf.copyWithin(hPos, writePos, buf.length);
    return buf.subarray(0, hPos + payloadLen);
  }
}

export class RansDecoder {
  private readonly freqs = new Uint16Array(RANS_ALPHABET);
  private readonly starts = new Uint16Array(RANS_ALPHABET);
  private readonly slotToSym = new Uint8Array(PROB_SCALE);

  /**
   * Decode `symbolCount` symbols from `src[offset..]` into `dst[0..symbolCount-1]`.
   * Returns the new byte offset immediately following the rANS block.
   */
  decode(src: Uint8Array, offset: number, symbolCount: number, dst: Uint8Array): number {
    let pos = offset;
    const mode = src[pos++];

    if (mode === MODE_CONST) {
      const sym = src[pos++];
      dst.fill(sym, 0, symbolCount);
      return pos;
    }

    if (mode !== MODE_RANS) {
      throw new Error(`Invalid rANS block mode: ${mode}`);
    }

    const mask =
      (src[pos] | (src[pos + 1] << 8) | (src[pos + 2] << 16) | (src[pos + 3] << 24)) >>> 0;
    pos += 4;

    let lastSym = -1;
    for (let s = RANS_ALPHABET - 1; s >= 0; s--) {
      if (((mask >>> s) & 1) !== 0) {
        lastSym = s;
        break;
      }
    }
    if (lastSym < 0) {
      throw new Error('Corrupt rANS header: empty symbol mask');
    }

    const freqs = this.freqs;
    const starts = this.starts;
    const slotToSym = this.slotToSym;
    freqs.fill(0);

    let cum = 0;
    for (let s = 0; s < RANS_ALPHABET; s++) {
      if (((mask >>> s) & 1) === 0) continue;
      let f: number;
      if (s === lastSym) {
        f = PROB_SCALE - cum;
      } else {
        const b0 = src[pos++];
        if ((b0 & 0x80) === 0) {
          f = b0 + 1;
        } else {
          const b1 = src[pos++];
          f = (((b0 & 0x7f) << 8) | b1) + 1;
        }
      }
      if (f <= 0 || cum + f > PROB_SCALE) {
        throw new RangeError('Corrupt rANS frequency table');
      }
      freqs[s] = f;
      starts[s] = cum;
      slotToSym.fill(s, cum, cum + f);
      cum += f;
    }

    const payloadLen =
      (src[pos] | (src[pos + 1] << 8) | (src[pos + 2] << 16) | (src[pos + 3] << 24)) >>> 0;
    pos += 4;
    const endPos = pos + payloadLen;
    if (endPos > src.byteLength) {
      throw new RangeError('Truncated rANS payload');
    }

    // Initialize 32-bit state (big-endian)
    let state =
      ((src[pos] << 24) | (src[pos + 1] << 16) | (src[pos + 2] << 8) | src[pos + 3]) >>> 0;
    pos += 4;

    for (let i = 0; i < symbolCount; i++) {
      const slot = state & (PROB_SCALE - 1);
      const s = slotToSym[slot];
      dst[i] = s;
      state = freqs[s] * (state >>> PROB_BITS) + (slot - starts[s]);
      while (state < RANS_L && pos < endPos) {
        state = ((state << 8) | src[pos++]) >>> 0;
      }
    }

    return endPos;
  }
}
