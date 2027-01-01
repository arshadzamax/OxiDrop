import { DC_MESSAGE_TYPES, TRANSFER_CONFIG } from './constants.js';

/**
 * Classifies an incoming DataChannel message as either binary chunk bytes or a JSON control packet.
 * @param {ArrayBuffer | ArrayBufferView | string} data
 */
export function parseDataChannelPayload(data) {
  if (data instanceof ArrayBuffer) {
    return { kind: 'binary', bytes: new Uint8Array(data), byteLength: data.byteLength };
  }
  if (ArrayBuffer.isView(data)) {
    return {
      kind: 'binary',
      bytes: new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
      byteLength: data.byteLength,
    };
  }
  if (typeof data === 'string') {
    try {
      const message = JSON.parse(data);
      if (message && typeof message.type === 'string') {
        return { kind: 'message', type: message.type, payload: message };
      }
    } catch {
      // Fall through to unknown
    }
  }
  return { kind: 'unknown', raw: data };
}

/**
 * Creates a throttled transfer speed & progress meter shared by sender and receiver streams.
 * @param {object} options
 * @param {(pct: number, totalTransferred: number) => void} [options.onProgress]
 * @param {(bytesPerSec: number, mbPerSecFormatted: string) => void} [options.onSpeed]
 * @param {number} [options.progressIntervalMs=100]
 * @param {number} [options.speedIntervalMs=500]
 * @param {() => number} [options.nowFn]
 */
export function createTransferMeter({
  onProgress,
  onSpeed,
  progressIntervalMs = 100,
  speedIntervalMs = 500,
  nowFn = () => (typeof performance !== 'undefined' ? performance.now() : Date.now()),
} = {}) {
  let speedWindowBytes = 0;
  let lastSpeedTime = nowFn();
  let lastProgressTime = 0;

  return {
    reset() {
      speedWindowBytes = 0;
      lastSpeedTime = nowFn();
      lastProgressTime = 0;
    },
    record(deltaBytes, currentTotalBytes, expectedTotalBytes) {
      speedWindowBytes += deltaBytes;
      const now = nowFn();

      if (now - lastSpeedTime >= speedIntervalMs) {
        const elapsedSec = Math.max(0.001, (now - lastSpeedTime) / 1000);
        const bytesPerSec = speedWindowBytes / elapsedSec;
        const mbPerSec = (bytesPerSec / (1024 * 1024)).toFixed(2);
        if (onSpeed) onSpeed(bytesPerSec, mbPerSec);
        speedWindowBytes = 0;
        lastSpeedTime = now;
      }

      if (onProgress && (now - lastProgressTime >= progressIntervalMs || currentTotalBytes >= expectedTotalBytes)) {
        const safeTotal = expectedTotalBytes > 0 ? expectedTotalBytes : 1;
        const pct = Math.min(100, Math.round((currentTotalBytes / safeTotal) * 100));
        onProgress(pct, currentTotalBytes);
        lastProgressTime = now;
      }
    },
  };
}

/**
 * Streams a file/buffer over an RTCDataChannel using chunked pipelining and SCTP backpressure control.
 * Works identically for async Web disk batches (File.slice) and in-memory Uint8Array buffers (Mobile).
 *
 * @param {object} options
 * @param {RTCDataChannel} options.dataChannel
 * @param {number} options.totalSize
 * @param {(start: number, end: number) => Promise<Uint8Array> | Uint8Array} options.readSlice
 * @param {number} [options.chunkSize]
 * @param {number} [options.readBatchSize]
 * @param {number} [options.highWaterMark]
 * @param {number} [options.lowWaterMark]
 * @param {(sentDelta: number, currentOffset: number) => void} [options.onChunkSent]
 * @param {() => void | Promise<void>} [options.onComplete]
 * @param {(err: Error) => void} [options.onError]
 */
export async function streamChunksWithBackpressure({
  dataChannel,
  totalSize,
  readSlice,
  chunkSize = TRANSFER_CONFIG.WEB.CHUNK_SIZE,
  readBatchSize = TRANSFER_CONFIG.WEB.READ_BATCH_SIZE,
  highWaterMark = TRANSFER_CONFIG.WEB.HIGH_WATER_MARK,
  lowWaterMark = TRANSFER_CONFIG.WEB.LOW_WATER_MARK,
  onChunkSent,
  onComplete,
  onError,
}) {
  if (!dataChannel) {
    throw new Error('DataChannel is required to stream chunks.');
  }

  let currentOffset = 0;
  let isStreaming = false;
  let isCompleted = false;

  dataChannel.bufferedAmountLowThreshold = lowWaterMark;

  const pump = async () => {
    if (dataChannel.readyState !== 'open') return;
    if (isCompleted || isStreaming) return;
    isStreaming = true;

    try {
      while (currentOffset < totalSize) {
        if (dataChannel.bufferedAmount > highWaterMark) {
          return; // Pause until onbufferedamountlow fires
        }

        const batchEnd = Math.min(currentOffset + readBatchSize, totalSize);
        const batchBytes = await readSlice(currentOffset, batchEnd);

        if (dataChannel.readyState !== 'open') return;

        let batchOffset = 0;
        while (batchOffset < batchBytes.byteLength) {
          if (dataChannel.bufferedAmount > highWaterMark) {
            break; // Yield and wait for onbufferedamountlow
          }

          const chunkEnd = Math.min(batchOffset + chunkSize, batchBytes.byteLength);
          const chunk = batchBytes.subarray(batchOffset, chunkEnd);
          dataChannel.send(chunk);

          const sent = chunk.byteLength;
          batchOffset += sent;
          currentOffset += sent;

          if (onChunkSent) {
            onChunkSent(sent, currentOffset);
          }
        }
      }

      if (currentOffset >= totalSize && !isCompleted) {
        dataChannel.onbufferedamountlow = null;
        isCompleted = true;
        if (onComplete) {
          await onComplete();
        }
      }
    } catch (err) {
      dataChannel.onbufferedamountlow = null;
      if (onError) {
        onError(err);
      }
    } finally {
      isStreaming = false;
    }
  };

  dataChannel.onbufferedamountlow = () => {
    pump();
  };

  await pump();
}

export function buildChatPacket(text) {
  return JSON.stringify({ type: DC_MESSAGE_TYPES.CHAT, text });
}

export function buildFileOfferPacket(offer) {
  return JSON.stringify({ type: DC_MESSAGE_TYPES.FILE_OFFER, ...offer });
}

export function buildFileAcceptPacket() {
  return JSON.stringify({ type: DC_MESSAGE_TYPES.FILE_ACCEPT });
}

export function buildFileRejectPacket() {
  return JSON.stringify({ type: DC_MESSAGE_TYPES.FILE_REJECT });
}

export function buildFileCompletePacket(meta = {}) {
  return JSON.stringify({ type: DC_MESSAGE_TYPES.FILE_COMPLETE, ...meta });
}
