import test from 'node:test';
import assert from 'node:assert/strict';
import {
  sanitizeFileName,
  formatBytes,
  encodeBase64,
  decodeBase64,
  normalizeRoomCode,
  isValidRoomCode,
  isValidUserId,
  hasTurnServer,
  parseIceCandidateInfo,
  classifyCandidateType,
  parseWebRtcStats,
} from '../src/utils.js';

test('sanitizeFileName strips traversal paths and illegal characters', () => {
  assert.equal(sanitizeFileName('../../etc/passwd'), 'passwd');
  assert.equal(sanitizeFileName('C:\\Users\\test\\my:file*?.txt'), 'my_file__.txt');
  assert.equal(sanitizeFileName('hello\u0000\u001fworld.bin'), 'hello__world.bin');
  assert.equal(sanitizeFileName(null), 'download_file');
  assert.equal(sanitizeFileName(''), 'download_file');
});

test('formatBytes formats byte sizes cleanly', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(1024), '1 KB');
  assert.equal(formatBytes(1536, 2), '1.5 KB');
  assert.equal(formatBytes(5 * 1024 * 1024), '5 MB');
});

test('encodeBase64 and decodeBase64 roundtrip arbitrary binary buffers', () => {
  const samples = [
    new Uint8Array([]),
    new Uint8Array([1]),
    new Uint8Array([1, 2]),
    new Uint8Array([0, 127, 128, 255, 42, 99, 10]),
  ];

  for (const input of samples) {
    const encoded = encodeBase64(input);
    const decoded = decodeBase64(encoded);
    assert.deepEqual(decoded, input);
  }

  // Whitespace/newlines injected by mobile Base64 encoders should be stripped
  const raw = new Uint8Array([72, 101, 108, 108, 111]); // "Hello"
  const b64 = encodeBase64(raw);
  assert.deepEqual(decodeBase64(`${b64.slice(0, 4)}\r\n ${b64.slice(4)}`), raw);
});

test('room code and userId validators enforce protocol bounds', () => {
  assert.equal(normalizeRoomCode(' A3F1B2 '), 'a3f1b2');
  assert.equal(isValidRoomCode('A3F1B2'), true);
  assert.equal(isValidRoomCode('z3f1b2', { hexOnly: true }), false);
  assert.equal(isValidRoomCode('z3f1b2', { hexOnly: false }), true);
  assert.equal(isValidRoomCode('abc'), false);

  assert.equal(isValidUserId('web-abc123'), true);
  assert.equal(isValidUserId('   '), false);
  assert.equal(isValidUserId('a'.repeat(65)), false);
});

test('ICE helpers detect TURN servers and parse candidate strings', () => {
  assert.equal(hasTurnServer([{ urls: 'stun:stun.l.google.com:19302' }]), false);
  assert.equal(hasTurnServer([{ urls: ['stun:a', 'turns:relay.example.com:443'] }]), true);

  const parsed = parseIceCandidateInfo({
    candidate: 'candidate:1 1 udp 2113937151 2409:40e4:10::1 54321 typ srflx raddr 0.0.0.0 rport 0',
  });
  assert.deepEqual(parsed, { ip: '2409:40e4:10::1', candType: 'srflx' });

  assert.equal(classifyCandidateType('host'), 'Local LAN (Host)');
  assert.equal(classifyCandidateType('srflx'), 'Public P2P (STUN)');
  assert.equal(classifyCandidateType('relay'), 'Relay (TURN)');
  assert.equal(classifyCandidateType('unknown'), '—');
});

test('parseWebRtcStats extracts active candidate pair, RTT, and transport bytes', () => {
  const report = new Map([
    ['cand-local', { id: 'cand-local', type: 'local-candidate', candidateType: 'srflx' }],
    ['cand-remote', { id: 'cand-remote', type: 'remote-candidate', candidateType: 'host' }],
    [
      'pair-1',
      {
        id: 'pair-1',
        type: 'candidate-pair',
        state: 'succeeded',
        nominated: true,
        localCandidateId: 'cand-local',
        remoteCandidateId: 'cand-remote',
        currentRoundTripTime: 0.042,
      },
    ],
    ['transport-1', { id: 'transport-1', type: 'transport', bytesSent: 4096, bytesReceived: 8192 }],
  ]);

  const parsed = parseWebRtcStats(report, { connectionState: 'connected', iceConnectionState: 'connected' });
  assert.equal(parsed.active, true);
  assert.equal(parsed.connectionState, 'connected');
  assert.equal(parsed.localCandidateType, 'srflx');
  assert.equal(parsed.remoteCandidateType, 'host');
  assert.equal(parsed.connectionType, 'Public P2P (STUN)');
  assert.equal(parsed.rtt, 42);
  assert.equal(parsed.bytesSent, 4096);
  assert.equal(parsed.bytesReceived, 8192);
});
