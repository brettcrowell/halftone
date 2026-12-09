import { parseFrameHeader } from './decoder';
import {
  HTV_CLIP_HEADER_BYTES,
  HTV_CLIP_MAGIC,
  HTV_FORMAT_VERSION,
  HTV_FRAME_HEADER_BYTES,
} from './types';

export interface HtvClip {
  version: number;
  durationMs: number;
  frames: Uint8Array[];
}

/**
 * Pack an array of standalone HTV1 frame packets into a single `.htv` binary clip.
 */
export function packHtvClip(frames: readonly Uint8Array[], durationMs: number): Uint8Array {
  let payloadTotal = 0;
  for (let i = 0; i < frames.length; i++) {
    payloadTotal += frames[i].byteLength;
  }

  const out = new Uint8Array(HTV_CLIP_HEADER_BYTES + payloadTotal);
  const dv = new DataView(out.buffer, out.byteOffset, HTV_CLIP_HEADER_BYTES);
  dv.setUint32(0, HTV_CLIP_MAGIC, true);
  dv.setUint16(4, HTV_FORMAT_VERSION, true);
  dv.setUint16(6, 0, true);
  dv.setUint32(8, frames.length >>> 0, true);
  dv.setUint32(12, Math.max(0, Math.round(durationMs)) >>> 0, true);

  let offset = HTV_CLIP_HEADER_BYTES;
  for (let i = 0; i < frames.length; i++) {
    out.set(frames[i], offset);
    offset += frames[i].byteLength;
  }

  return out;
}

/**
 * Parse a `.htv` binary clip back into individual HTV1 frame packets.
 */
export function unpackHtvClip(bytes: Uint8Array): HtvClip {
  if (bytes.byteLength < HTV_CLIP_HEADER_BYTES) {
    throw new RangeError('Invalid .htv clip: file too small');
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, HTV_CLIP_HEADER_BYTES);
  const magic = dv.getUint32(0, true);
  if (magic !== HTV_CLIP_MAGIC) {
    throw new Error('Invalid .htv clip: bad magic header');
  }
  const version = dv.getUint16(4, true);
  if (version !== HTV_FORMAT_VERSION) {
    throw new Error(`Unsupported .htv clip version: ${version}`);
  }
  const frameCount = dv.getUint32(8, true);
  const durationMs = dv.getUint32(12, true);

  const frames: Uint8Array[] = [];
  let offset = HTV_CLIP_HEADER_BYTES;

  for (let i = 0; i < frameCount; i++) {
    const header = parseFrameHeader(bytes, offset);
    const frameBytes = HTV_FRAME_HEADER_BYTES + header.payloadBytes;
    if (offset + frameBytes > bytes.byteLength) {
      throw new RangeError(`Truncated .htv clip at frame ${i}`);
    }
    frames.push(bytes.slice(offset, offset + frameBytes));
    offset += frameBytes;
  }

  return { version, durationMs, frames };
}
