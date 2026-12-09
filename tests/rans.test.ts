import { describe, expect, it } from 'vitest';
import { RANS_ALPHABET, RansDecoder, RansEncoder } from '../src/codec/rans';

describe('rANS entropy coder', () => {
  it('round-trips constant single-symbol streams in 2 bytes', () => {
    const enc = new RansEncoder();
    const dec = new RansDecoder();
    const src = new Uint8Array(10_000).fill(0);
    const packed = enc.encode(src, src.length);
    expect(packed.byteLength).toBe(2);

    const out = new Uint8Array(src.length);
    const end = dec.decode(packed, 0, src.length, out);
    expect(end).toBe(packed.byteLength);
    expect(out).toEqual(src);
  });

  it('compresses heavily skewed zero-dominant streams to fractional bits per symbol', () => {
    const enc = new RansEncoder();
    const dec = new RansDecoder();
    const n = 32_400;
    const src = new Uint8Array(n);
    // 96% zeros, 4% small non-zero symbols (typical P-frame residual distribution)
    for (let i = 0; i < n; i++) {
      if (i % 25 === 0) src[i] = 1 + (i % 3);
    }

    const packed = enc.encode(src, n);
    // 4% non-zero entropy is ~0.3 bits/symbol (~1.2 KB); verify well under 2 KB!
    expect(packed.byteLength).toBeLessThan(2000);

    const out = new Uint8Array(n);
    const end = dec.decode(packed, 0, n, out);
    expect(end).toBe(packed.byteLength);
    expect(out).toEqual(src);
  });

  it('round-trips full 32-symbol pseudo-random distributions', () => {
    const enc = new RansEncoder();
    const dec = new RansDecoder();
    const n = 16_384;
    const src = new Uint8Array(n);
    let seed = 42;
    for (let i = 0; i < n; i++) {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      src[i] = (seed >>> 27) % RANS_ALPHABET;
    }

    const packed = enc.encode(src, n);
    const out = new Uint8Array(n);
    const end = dec.decode(packed, 0, n, out);
    expect(end).toBe(packed.byteLength);
    expect(out).toEqual(src);
  });
});
