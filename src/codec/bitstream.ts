/**
 * Fast, allocation-free bit-level reader/writer supporting fixed-width packing
 * and order-k Exponential-Golomb entropy coding.
 */

export class BitWriter {
  private buf: Uint8Array;
  private bytePos = 0;
  private bitBuf = 0;
  private bitCount = 0;

  constructor(initialCapacity = 65536) {
    this.buf = new Uint8Array(initialCapacity);
  }

  reset(): void {
    this.bytePos = 0;
    this.bitBuf = 0;
    this.bitCount = 0;
  }

  get bitLength(): number {
    return (this.bytePos << 3) + this.bitCount;
  }

  get byteLength(): number {
    return this.bytePos + (this.bitCount > 0 ? 1 : 0);
  }

  private ensureSpace(extraBytes: number): void {
    const needed = this.bytePos + extraBytes + 8;
    if (needed <= this.buf.length) return;
    let nextLen = this.buf.length << 1;
    while (nextLen < needed) nextLen <<= 1;
    const grown = new Uint8Array(nextLen);
    grown.set(this.buf.subarray(0, this.bytePos));
    this.buf = grown;
  }

  /** Write up to 24 bits (MSB-first). */
  writeBits(value: number, numBits: number): void {
    if (numBits === 0) return;
    const masked = value & ((1 << numBits) - 1);
    this.bitBuf = (this.bitBuf << numBits) | masked;
    this.bitCount += numBits;
    if (this.bitCount >= 8) {
      this.ensureSpace(4);
      while (this.bitCount >= 8) {
        this.bitCount -= 8;
        this.buf[this.bytePos++] = (this.bitBuf >>> this.bitCount) & 0xff;
      }
      this.bitBuf &= (1 << this.bitCount) - 1;
    }
  }

  /** Write a single byte (byte-aligning first if needed). */
  writeByteAligned(byte: number): void {
    this.alignToByte();
    this.ensureSpace(1);
    this.buf[this.bytePos++] = byte & 0xff;
  }

  /** Bulk copy a byte slice (byte-aligning first if needed). */
  writeBytesAligned(bytes: Uint8Array): void {
    this.alignToByte();
    this.ensureSpace(bytes.byteLength);
    this.buf.set(bytes, this.bytePos);
    this.bytePos += bytes.byteLength;
  }

  /**
   * Write non-negative integer `value` using order-k Exponential-Golomb code.
   * Compact for small values and logarithmic O(log n) for arbitrarily large runs.
   */
  writeExpGolomb(value: number, k: number): void {
    const x = value + (1 << k);
    const totalValueBits = 32 - Math.clz32(x);
    const leadingZeros = totalValueBits - k - 1;

    if (leadingZeros > 0) {
      this.writeBits(0, leadingZeros);
    }

    if (totalValueBits <= 24) {
      this.writeBits(x, totalValueBits);
    } else {
      const hiBits = totalValueBits - 16;
      this.writeBits(x >>> 16, hiBits);
      this.writeBits(x & 0xffff, 16);
    }
  }

  alignToByte(): void {
    if (this.bitCount > 0) {
      this.ensureSpace(1);
      this.buf[this.bytePos++] = (this.bitBuf << (8 - this.bitCount)) & 0xff;
      this.bitBuf = 0;
      this.bitCount = 0;
    }
  }

  /** Return a tightly-sized view of the written bytes (valid until next reset). */
  finishView(): Uint8Array {
    this.alignToByte();
    return this.buf.subarray(0, this.bytePos);
  }

  /** Return an independent copy of the written bytes. */
  finishCopy(): Uint8Array {
    this.alignToByte();
    return this.buf.slice(0, this.bytePos);
  }
}

export class BitReader {
  private buf: Uint8Array;
  private bytePos: number;
  private endByte: number;
  private bitBuf = 0;
  private bitCount = 0;

  constructor(buf: Uint8Array, byteOffset = 0, byteLength = buf.length - byteOffset) {
    this.buf = buf;
    this.bytePos = byteOffset;
    this.endByte = byteOffset + byteLength;
  }

  reset(buf: Uint8Array, byteOffset = 0, byteLength = buf.length - byteOffset): void {
    this.buf = buf;
    this.bytePos = byteOffset;
    this.endByte = byteOffset + byteLength;
    this.bitBuf = 0;
    this.bitCount = 0;
  }

  readByteAligned(): number {
    this.alignToByte();
    if (this.bytePos >= this.endByte) {
      throw new RangeError('HTV1 bitstream truncated while reading aligned byte');
    }
    return this.buf[this.bytePos++];
  }

  alignToByte(): void {
    this.bitBuf = 0;
    this.bitCount = 0;
  }

  readBit(): number {
    if (this.bitCount === 0) {
      if (this.bytePos >= this.endByte) {
        throw new RangeError('HTV1 bitstream truncated while reading bit');
      }
      this.bitBuf = this.buf[this.bytePos++];
      this.bitCount = 8;
    }
    this.bitCount--;
    return (this.bitBuf >>> this.bitCount) & 1;
  }

  /** Read up to 24 bits (MSB-first). */
  readBits(numBits: number): number {
    if (numBits === 0) return 0;
    while (this.bitCount < numBits) {
      if (this.bytePos >= this.endByte) {
        throw new RangeError('HTV1 bitstream truncated while reading bits');
      }
      this.bitBuf = (this.bitBuf << 8) | this.buf[this.bytePos++];
      this.bitCount += 8;
    }
    this.bitCount -= numBits;
    const val = (this.bitBuf >>> this.bitCount) & ((1 << numBits) - 1);
    this.bitBuf &= (1 << this.bitCount) - 1;
    return val;
  }

  readExpGolomb(k: number): number {
    let leadingZeros = 0;
    while (this.readBit() === 0) {
      leadingZeros++;
      if (leadingZeros > 26) {
        throw new RangeError('HTV1 corrupt Exp-Golomb code (too many leading zeros)');
      }
    }
    const suffixBits = leadingZeros + k;
    let suffix = 0;
    if (suffixBits <= 24) {
      suffix = this.readBits(suffixBits);
    } else {
      const hi = this.readBits(suffixBits - 16);
      const lo = this.readBits(16);
      suffix = (hi << 16) | lo;
    }
    const x = (1 << suffixBits) | suffix;
    return x - (1 << k);
  }
}

/** Map signed integer to unsigned: 0->0, -1->1, +1->2, -2->3, +2->4, ... */
export function zigzagEncode(n: number): number {
  return n >= 0 ? n << 1 : (-n << 1) - 1;
}

/** Map unsigned ZigZag integer back to signed integer. */
export function zigzagDecode(zz: number): number {
  return (zz & 1) !== 0 ? -((zz + 1) >>> 1) : zz >>> 1;
}

/** Compute exact bit length of order-k Exp-Golomb code for non-negative `value`. */
export function expGolombBitLength(value: number, k: number): number {
  const x = value + (1 << k);
  const bits = 32 - Math.clz32(x);
  return (bits << 1) - k - 1;
}
