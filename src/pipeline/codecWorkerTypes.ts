import type { EncoderConfig, FrameHeader } from '../codec/types';

export interface SpareDecodedBuffers {
  y: ArrayBuffer;
  cb: ArrayBuffer;
  cr: ArrayBuffer;
  changedMask: ArrayBuffer;
}

export type CodecWorkerRequest =
  | {
      type: 'init';
      config: EncoderConfig;
    }
  | {
      type: 'updateConfig';
      partial: Partial<EncoderConfig>;
    }
  | {
      type: 'forceKeyframe';
    }
  | {
      type: 'resetDecoder';
    }
  | {
      type: 'encodeAndDecode';
      id: number;
      gen: number;
      cols: number;
      rows: number;
      chromaCols: number;
      chromaRows: number;
      y: ArrayBuffer;
      cb?: ArrayBuffer;
      cr?: ArrayBuffer;
      timestampMs: number;
      captureMs: number;
      wantPacket: boolean;
      spareOut?: SpareDecodedBuffers;
    }
  | {
      type: 'decodeOnly';
      id: number;
      gen: number;
      packet: ArrayBuffer;
      spareOut?: SpareDecodedBuffers;
    };

export type CodecWorkerResponse =
  | {
      type: 'encodedAndDecoded';
      id: number;
      gen: number;
      header: FrameHeader;
      chromaCols: number;
      chromaRows: number;
      packetBytes: number;
      rawPackedBytes: number;
      packet?: ArrayBuffer;
      changedCells: number;
      totalChangedCells: number;
      totalCells: number;
      mvTiles: number;
      captureMs: number;
      encodeMs: number;
      decodeMs: number;
      planesUnchanged: boolean;
      out?: SpareDecodedBuffers;
      recycledIn: {
        y: ArrayBuffer;
        cb?: ArrayBuffer;
        cr?: ArrayBuffer;
      };
    }
  | {
      type: 'decodedOnly';
      id: number;
      gen: number;
      header: FrameHeader;
      chromaCols: number;
      chromaRows: number;
      packetBytes: number;
      changedCells: number;
      totalChangedCells: number;
      decodeMs: number;
      planesUnchanged: boolean;
      out?: SpareDecodedBuffers;
    }
  | {
      type: 'error';
      id: number;
      gen: number;
      message: string;
    };
