import test from 'node:test';
import assert from 'node:assert/strict';
import { WebRTCSession } from '../src/WebRTCSession.js';

class MockDataChannel {
  constructor(label) {
    this.label = label;
    this.readyState = 'connecting';
    this.binaryType = 'blob';
    this.closed = false;
  }
  close() {
    this.closed = true;
    this.readyState = 'closed';
  }
}

class MockRTCPeerConnection {
  constructor(config) {
    this.config = config;
    this.signalingState = 'stable';
    this.connectionState = 'new';
    this.iceConnectionState = 'new';
    this.localDescription = null;
    this.remoteDescription = null;
    this.addedCandidates = [];
    this.closed = false;
    MockRTCPeerConnection.instances.push(this);
  }
  createDataChannel(label) {
    this.createdDc = new MockDataChannel(label);
    return this.createdDc;
  }
  async createOffer(opts) {
    return { type: 'offer', sdp: opts?.iceRestart ? 'v=0\r\nrestart-offer' : 'v=0\r\noffer' };
  }
  async createAnswer() {
    return { type: 'answer', sdp: 'v=0\r\nanswer' };
  }
  async setLocalDescription(desc) {
    this.localDescription = desc;
  }
  async setRemoteDescription(desc) {
    this.remoteDescription = desc;
  }
  async addIceCandidate(cand) {
    this.addedCandidates.push(cand);
  }
  async getStats() {
    return new Map();
  }
  close() {
    this.closed = true;
    this.signalingState = 'closed';
    this.connectionState = 'closed';
  }
}
MockRTCPeerConnection.instances = [];

class FakeDesc {
  constructor(init) {
    Object.assign(this, init);
  }
}
class FakeCand {
  constructor(init) {
    Object.assign(this, init);
  }
}

test('WebRTCSession queues Trickle ICE candidates until remoteDescription is set', async () => {
  MockRTCPeerConnection.instances = [];
  const sent = [];
  const signaling = {
    isOpen: () => true,
    sendOffer: (to, offer) => sent.push(['offer', to, offer]),
    sendAnswer: (to, answer) => sent.push(['answer', to, answer]),
    sendIceCandidate: (to, cand) => sent.push(['ice', to, cand]),
  };

  const session = new WebRTCSession({
    signaling,
    isHost: () => true,
    webrtcImpl: {
      RTCPeerConnection: MockRTCPeerConnection,
      RTCSessionDescription: FakeDesc,
      RTCIceCandidate: FakeCand,
    },
    statsIntervalMs: 60000,
    connectionTimeoutMs: 60000,
  });

  await session.initiateAsHost('guest-1');
  const pc = MockRTCPeerConnection.instances[0];
  assert.equal(sent[0][0], 'offer');
  assert.equal(sent[0][1], 'guest-1');

  // Arrive before remoteDescription is set -> should queue
  await session.handleIceCandidate({ candidate: 'candidate:1 1 udp 1 1.2.3.4 9000 typ srflx' });
  await session.handleIceCandidate({ candidate: 'candidate:2 1 udp 1 2409::1 9001 typ host' });
  assert.equal(pc.addedCandidates.length, 0);

  // Answer arrives -> sets remoteDescription and flushes queue in order
  await session.handleAnswer('v=0\r\nanswer');
  assert.equal(pc.addedCandidates.length, 2);
  assert.equal(pc.addedCandidates[0].candidate.includes('1.2.3.4'), true);
  assert.equal(pc.addedCandidates[1].candidate.includes('2409::1'), true);

  session.cleanup();
});

test('WebRTCSession handles guest offer and in-place ICE restart offers', async () => {
  MockRTCPeerConnection.instances = [];
  const sent = [];
  const signaling = {
    isOpen: () => true,
    sendOffer: (to, offer) => sent.push(['offer', to, offer]),
    sendAnswer: (to, answer) => sent.push(['answer', to, answer]),
    sendIceCandidate: (to, cand) => sent.push(['ice', to, cand]),
  };

  const session = new WebRTCSession({
    signaling,
    isHost: () => false,
    webrtcImpl: {
      RTCPeerConnection: MockRTCPeerConnection,
      RTCSessionDescription: FakeDesc,
      RTCIceCandidate: FakeCand,
    },
    statsIntervalMs: 60000,
    connectionTimeoutMs: 60000,
  });

  await session.handleOffer('v=0\r\noffer', 'host-1');
  assert.equal(MockRTCPeerConnection.instances.length, 1);
  assert.deepEqual(sent[0], ['answer', 'host-1', 'v=0\r\nanswer']);

  // Second offer from same host while stable -> in-place ICE restart (no new RTCPeerConnection)
  await session.handleOffer('v=0\r\nrestart-offer', 'host-1');
  assert.equal(MockRTCPeerConnection.instances.length, 1);
  assert.equal(sent.length, 2);

  session.cleanup();
});

test('WebRTCSession queues ICE candidates arriving before offer and flushes after handleOffer', async () => {
  MockRTCPeerConnection.instances = [];
  const signaling = {
    isOpen: () => true,
    sendOffer: () => {},
    sendAnswer: () => {},
    sendIceCandidate: () => {},
  };

  const session = new WebRTCSession({
    signaling,
    isHost: () => false,
    webrtcImpl: {
      RTCPeerConnection: MockRTCPeerConnection,
      RTCSessionDescription: FakeDesc,
      RTCIceCandidate: FakeCand,
    },
    statsIntervalMs: 60000,
    connectionTimeoutMs: 60000,
  });

  // Candidate arrives BEFORE offer (this.pc is still null)
  await session.handleIceCandidate({ candidate: 'candidate:1 1 udp 1 127.0.0.1 9000 typ host' });
  await session.handleOffer('v=0\r\noffer', 'host-2');

  const pc = MockRTCPeerConnection.instances[0];
  assert.equal(pc.addedCandidates.length, 1);
  assert.equal(pc.addedCandidates[0].candidate.includes('127.0.0.1'), true);

  session.cleanup();
});
