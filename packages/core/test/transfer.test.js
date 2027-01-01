import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseDataChannelPayload,
  createTransferMeter,
  streamChunksWithBackpressure,
} from '../src/TransferProtocol.js';

test('parseDataChannelPayload differentiates binary chunks and JSON control messages', () => {
  const buf = new Uint8Array([10, 20, 30]).buffer;
  const binRes = parseDataChannelPayload(buf);
  assert.equal(binRes.kind, 'binary');
  assert.equal(binRes.byteLength, 3);

  const msgRes = parseDataChannelPayload(JSON.stringify({ type: 'file_offer', name: 'a.zip', size: 100 }));
  assert.equal(msgRes.kind, 'message');
  assert.equal(msgRes.type, 'file_offer');
  assert.equal(msgRes.payload.name, 'a.zip');

  const invalidRes = parseDataChannelPayload('not-json');
  assert.equal(invalidRes.kind, 'unknown');
});

test('createTransferMeter throttles progress and computes speed', () => {
  let fakeNow = 1000;
  const progressCalls = [];
  const speedCalls = [];

  const meter = createTransferMeter({
    nowFn: () => fakeNow,
    progressIntervalMs: 100,
    speedIntervalMs: 500,
    onProgress: (pct, total) => progressCalls.push([pct, total]),
    onSpeed: (_bps, mbps) => speedCalls.push(mbps),
  });

  meter.record(512, 512, 2048);
  fakeNow = 1050;
  meter.record(512, 1024, 2048); // suppressed progress (<100ms)
  fakeNow = 1550;
  meter.record(1024, 2048, 2048); // emits both speed & 100% progress

  assert.equal(progressCalls.length, 2);
  assert.deepEqual(progressCalls[1], [100, 2048]);
  assert.equal(speedCalls.length, 1);
});

test('streamChunksWithBackpressure pauses at highWaterMark and resumes on onbufferedamountlow', async () => {
  const payload = new Uint8Array(100);
  for (let i = 0; i < payload.length; i++) payload[i] = i;

  const sentChunks = [];
  const mockDc = {
    readyState: 'open',
    bufferedAmount: 0,
    bufferedAmountLowThreshold: 0,
    onbufferedamountlow: null,
    send(chunk) {
      sentChunks.push(new Uint8Array(chunk));
      this.bufferedAmount += chunk.byteLength;
    },
  };

  let completed = false;
  const streamPromise = streamChunksWithBackpressure({
    dataChannel: mockDc,
    totalSize: payload.length,
    readSlice: (start, end) => payload.subarray(start, end),
    chunkSize: 20,
    readBatchSize: 50,
    highWaterMark: 35,
    lowWaterMark: 10,
    onComplete: () => {
      completed = true;
    },
  });

  // First pump sends 2 chunks (40 bytes > 35 highWaterMark) and pauses
  await Promise.resolve();
  assert.equal(completed, false);
  assert.equal(sentChunks.length, 2);

  // Drain buffer repeatedly until stream finishes
  while (!completed) {
    mockDc.bufferedAmount = 0;
    if (typeof mockDc.onbufferedamountlow === 'function') {
      await mockDc.onbufferedamountlow();
    } else {
      break;
    }
  }
  await streamPromise;

  assert.equal(completed, true);
  const reassembled = new Uint8Array(sentChunks.reduce((acc, c) => acc + c.byteLength, 0));
  let offset = 0;
  for (const c of sentChunks) {
    reassembled.set(c, offset);
    offset += c.byteLength;
  }
  assert.deepEqual(reassembled, payload);
});
