/// <reference lib="webworker" />

import { HalftoneDecoder } from '../codec/decoder';
import { HalftoneEncoder } from '../codec/encoder';
import { ColorMode, type DecodedFrame, type RawPlanes } from '../codec/types';
import type {
  CodecWorkerRequest,
  CodecWorkerResponse,
  SpareDecodedBuffers,
} from './codecWorkerTypes';

let encoder: HalftoneEncoder | null = null;
const decoder = new HalftoneDecoder();

function fillTransferBuffers(
  decoded: DecodedFrame,
  spare?: SpareDecodedBuffers,
): SpareDecodedBuffers {
  const yLen = decoded.y.byteLength;
  const cLen = decoded.cb.byteLength;
  const diffLen = decoded.changedMask.byteLength;

  const yBuf = spare && spare.y.byteLength === yLen ? spare.y : new ArrayBuffer(yLen);
  const cbBuf = spare && spare.cb.byteLength === cLen ? spare.cb : new ArrayBuffer(cLen);
  const crBuf = spare && spare.cr.byteLength === cLen ? spare.cr : new ArrayBuffer(cLen);
  const diffBuf =
    spare && spare.changedMask.byteLength === diffLen
      ? spare.changedMask
      : new ArrayBuffer(diffLen);

  new Uint8Array(yBuf).set(decoded.y);
  new Uint8Array(cbBuf).set(decoded.cb);
  new Uint8Array(crBuf).set(decoded.cr);
  new Uint8Array(diffBuf).set(decoded.changedMask);

  return { y: yBuf, cb: cbBuf, cr: crBuf, changedMask: diffBuf };
}

function collectTransferList(bufs?: SpareDecodedBuffers): Transferable[] {
  if (!bufs) return [];
  return [bufs.y, bufs.cb, bufs.cr, bufs.changedMask];
}

self.onmessage = (event: MessageEvent<CodecWorkerRequest>) => {
  const msg = event.data;

  try {
    switch (msg.type) {
      case 'init': {
        encoder = new HalftoneEncoder(msg.config);
        decoder.reset();
        return;
      }

      case 'updateConfig': {
        encoder?.updateConfig(msg.partial);
        return;
      }

      case 'forceKeyframe': {
        encoder?.requestKeyframe();
        return;
      }

      case 'resetDecoder': {
        decoder.reset();
        return;
      }

      case 'encodeAndDecode': {
        if (!encoder) {
          throw new Error('Codec worker not initialized');
        }

        const planes: RawPlanes = {
          cols: msg.cols,
          rows: msg.rows,
          chromaCols: msg.chromaCols,
          chromaRows: msg.chromaRows,
          y: new Uint8Array(msg.y),
          cb: msg.cb ? new Uint8Array(msg.cb) : undefined,
          cr: msg.cr ? new Uint8Array(msg.cr) : undefined,
        };

        // Ensure encoder config matches incoming buffer dimensions (guards against transient resize)
        const encCfg = encoder.getConfig();
        if (
          encCfg.cols !== msg.cols ||
          encCfg.rows !== msg.rows ||
          (encCfg.colorMode === ColorMode.Mono) !== (msg.chromaCols === 0)
        ) {
          // Stale capture from before config switch; just recycle input buffers back
          const transfer: Transferable[] = [msg.y];
          if (msg.cb) transfer.push(msg.cb);
          if (msg.cr) transfer.push(msg.cr);
          if (msg.spareOut) transfer.push(...collectTransferList(msg.spareOut));
          const skipResp: CodecWorkerResponse = {
            type: 'error',
            id: msg.id,
            gen: -1,
            message: 'stale-frame',
          };
          self.postMessage(skipResp, transfer);
          return;
        }

        const encoded = encoder.encode(planes, msg.timestampMs);
        const decoded = decoder.decode(encoded.packet);

        const planesUnchanged = decoded.totalChangedCells === 0;
        const outBuffers = planesUnchanged
          ? msg.spareOut
          : fillTransferBuffers(decoded, msg.spareOut);

        const transfer: Transferable[] = [msg.y];
        if (msg.cb) transfer.push(msg.cb);
        if (msg.cr) transfer.push(msg.cr);
        if (outBuffers) transfer.push(...collectTransferList(outBuffers));

        let packetBuf: ArrayBuffer | undefined;
        if (msg.wantPacket) {
          // encoded.packet is freshly allocated with exact byteLength, safe to transfer directly
          packetBuf = encoded.packet.buffer as ArrayBuffer;
          transfer.push(packetBuf);
        }

        const resp: CodecWorkerResponse = {
          type: 'encodedAndDecoded',
          id: msg.id,
          gen: msg.gen,
          header: encoded.header,
          chromaCols: decoded.chromaCols,
          chromaRows: decoded.chromaRows,
          packetBytes: encoded.packet.byteLength,
          rawPackedBytes: encoded.rawPackedBytes,
          packet: packetBuf,
          changedCells: encoded.changedCells,
          totalChangedCells: encoded.totalChangedCells,
          totalCells: encoded.totalCells,
          mvTiles: encoded.mvTiles,
          captureMs: msg.captureMs,
          encodeMs: encoded.encodeMs,
          decodeMs: decoded.decodeMs,
          planesUnchanged,
          out: outBuffers,
          recycledIn: {
            y: msg.y,
            cb: msg.cb,
            cr: msg.cr,
          },
        };

        self.postMessage(resp, transfer);
        return;
      }

      case 'decodeOnly': {
        const packetView = new Uint8Array(msg.packet);
        const decoded = decoder.decode(packetView);
        const planesUnchanged = decoded.totalChangedCells === 0;
        const outBuffers = planesUnchanged
          ? msg.spareOut
          : fillTransferBuffers(decoded, msg.spareOut);

        const transfer = collectTransferList(outBuffers);
        const resp: CodecWorkerResponse = {
          type: 'decodedOnly',
          id: msg.id,
          gen: msg.gen,
          header: decoded.header,
          chromaCols: decoded.chromaCols,
          chromaRows: decoded.chromaRows,
          packetBytes: packetView.byteLength,
          changedCells: decoded.changedCells,
          totalChangedCells: decoded.totalChangedCells,
          decodeMs: decoded.decodeMs,
          planesUnchanged,
          out: outBuffers,
        };
        self.postMessage(resp, transfer);
        return;
      }
    }
  } catch (err) {
    const id = 'id' in msg ? msg.id : -1;
    const gen = 'gen' in msg ? msg.gen : -1;
    const resp: CodecWorkerResponse = {
      type: 'error',
      id,
      gen,
      message: err instanceof Error ? err.message : String(err),
    };
    self.postMessage(resp);
  }
};
