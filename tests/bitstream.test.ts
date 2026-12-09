import { describe, expect, it } from 'vitest';
import {
  BitReader,
  BitWriter,
  expGolombBitLength,
  zigzagDecode,
  zigzagEncode,
} from '../src/codec/bitstream';

describe('bitstream primitives', () => {
  it('round-trips zigzag signed integers', () => {
    for (let n = -256; n <= 256; n++) {
      expect(zigzagDecode(zigzagEncode(n))).toBe(n);
    }
    expect(zigzagEncode(0)).toBe(0);
    expect(zigzagEncode(-1)).toBe(1);
    expect(zigzagEncode(1)).toBe(2);
    expect(zigzagEncode(-2)).toBe(3);
    expect(zigzagEncode(2)).toBe(4);
  });

  it('round-trips mixed fixed-width bits and byte alignment', () => {
    const w = new BitWriter(64);
    w.writeBits(0b101, 3);
    w.writeBits(0b110010, 6);
    w.writeByteAligned(0xab);
    w.writeBits(0x3f5, 10);
    w.writeBits(1, 1);
    const bytes = w.finishCopy();

    const r = new BitReader(bytes);
    expect(r.readBits(3)).toBe(0b101);
    expect(r.readBits(6)).toBe(0b110010);
    expect(r.readByteAligned()).toBe(0xab);
    expect(r.readBits(10)).toBe(0x3f5);
    expect(r.readBits(1)).toBe(1);
  });

  it('round-trips Exp-Golomb codes for k=0..3 including large runs', () => {
    const testValues = [0, 1, 2, 3, 4, 5, 7, 8, 15, 16, 63, 255, 1024, 32400, 131071];
    for (let k = 0; k <= 3; k++) {
      const w = new BitWriter(256);
      let expectedBits = 0;
      for (const v of testValues) {
        w.writeExpGolomb(v, k);
        expectedBits += expGolombBitLength(v, k);
      }
      expect(w.bitLength).toBe(expectedBits);
      const bytes = w.finishCopy();

      const r = new BitReader(bytes);
      for (const v of testValues) {
        expect(r.readExpGolomb(k)).toBe(v);
      }
    }
  });
});
