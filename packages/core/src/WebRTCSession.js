import { DEFAULT_FEATURE_FLAGS, DEFAULT_ICE_SERVERS, PROTOCOL_TIMINGS } from './constants.js';
import { parseIceCandidateInfo, parseWebRtcStats } from './utils.js';

/**
 * Framework-agnostic WebRTC PeerConnection & Trickle ICE session controller.
 * Encapsulates host/guest offer/answer negotiation, remote ICE candidate queueing,
 * disconnect grace period handling, in-place ICE restart, connection timeouts,
 * DataChannel lifecycle, and periodic WebRTC stats collection.
 */
export class WebRTCSession {
  /**
   * @param {object} options
   * @param {import('./SignalingClient.js').SignalingClient} options.signaling
   * @param {object} [options.featureFlags]
   * @param {() => { iceServers: Array }} [options.getIceConfig]
   * @param {() => boolean} [options.isHost]
   * @param {() => boolean} [options.isBackgrounded]
   * @param {object} [options.webrtcImpl]
   * @param {number} [options.connectionTimeoutMs]
   * @param {number} [options.statsIntervalMs]
   */
  constructor({
    signaling,
    featureFlags = DEFAULT_FEATURE_FLAGS,
    getIceConfig = () => ({ iceServers: DEFAULT_ICE_SERVERS }),
    isHost = () => false,
    isBackgrounded = () => false,
    webrtcImpl = {},
    connectionTimeoutMs = PROTOCOL_TIMINGS.CONNECTION_TIMEOUT_MS,
    statsIntervalMs = PROTOCOL_TIMINGS.STATS_INTERVAL_MS,
  }) {
    this.signaling = signaling;
    this.featureFlags = { ...DEFAULT_FEATURE_FLAGS, ...featureFlags };
    this.getIceConfig = getIceConfig;
    this.isHost = isHost;
    this.isBackgrounded = isBackgrounded;
    this.connectionTimeoutMs = connectionTimeoutMs;
    this.statsIntervalMs = statsIntervalMs;

    this.RTCPeerConnectionImpl =
      webrtcImpl.RTCPeerConnection || (typeof RTCPeerConnection !== 'undefined' ? RTCPeerConnection : null);
    this.RTCSessionDescriptionImpl =
      webrtcImpl.RTCSessionDescription || (typeof RTCSessionDescription !== 'undefined' ? RTCSessionDescription : null);
    this.RTCIceCandidateImpl =
      webrtcImpl.RTCIceCandidate || (typeof RTCIceCandidate !== 'undefined' ? RTCIceCandidate : null);

    this.pc = null;
    this.dc = null;
    this.peerId = null;
    this.remoteIceQueue = [];
    this.connectionTimeoutTimer = null;
    this.disconnectGraceTimer = null;
    this.statsInterval = null;
    this.listeners = new Map();
  }

  on(event, handler) {
    if (!this.listeners.has(event)) {
      this.listeners.set(event, new Set());
    }
    this.listeners.get(event).add(handler);
    return () => this.off(event, handler);
  }

  off(event, handler) {
    const set = this.listeners.get(event);
    if (set) set.delete(handler);
  }

  emit(event, payload) {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const handler of set) {
      handler(payload);
    }
  }

  log(message, category = 'webrtc') {
    this.emit('log', { message, category });
  }

  getDataChannel() {
    return this.dc;
  }

  getPeerConnection() {
    return this.pc;
  }

  /**
   * Host-side initiation: creates RTCPeerConnection, DataChannel, and dispatches SDP Offer.
   * @param {string} targetPeerId
   */
  async initiateAsHost(targetPeerId) {
    if (!this.RTCPeerConnectionImpl) {
      this.log('WebRTC is not supported in this runtime.', 'error');
      this.emit('error', new Error('WebRTC unavailable'));
      return;
    }

    try {
      this.cleanup({ keepSelectedFile: true });
      this.peerId = targetPeerId;
      this.log('Creating RTCPeerConnection as host...');

      const pc = this.createPeerConnection(targetPeerId);
      this.pc = pc;
      this.startConnectionTimeout();
      this.startStatsMonitoring(pc);

      this.log('Creating WebRTC Data Channel: file-transfer');
      const dc = pc.createDataChannel('file-transfer', { ordered: true });
      this.attachDataChannel(dc);

      const offer = await pc.createOffer();
      this.log('Generated local WebRTC SDP Offer.');
      await pc.setLocalDescription(offer);

      const sdp = pc.localDescription?.sdp || offer.sdp;
      this.log('Sending SDP Offer to peer via signaling server.', 'signaling');
      this.signaling.sendOffer(targetPeerId, sdp);
    } catch (err) {
      this.log(`Failed to establish WebRTC connection: ${err.message}`, 'error');
      this.clearConnectionTimeout();
      this.emit('peer_connected', false);
      this.emit('error', err);
    }
  }

  /**
   * Guest-side initiation (or in-place ICE restart handler when already paired).
   * @param {string} sdpOffer
   * @param {string} senderId
   */
  async handleOffer(sdpOffer, senderId) {
    if (!this.RTCPeerConnectionImpl || !this.RTCSessionDescriptionImpl) {
      this.log('WebRTC is not supported in this runtime.', 'error');
      return;
    }

    try {
      this.clearDisconnectGraceTimer();

      // In-place ICE restart on existing stable connection from the same peer
      if (
        this.featureFlags.ENABLE_ICE_RESTART_ON_FAILED &&
        this.pc &&
        this.pc.signalingState === 'stable' &&
        this.peerId === senderId
      ) {
        this.log('Applying ICE restart offer on existing RTCPeerConnection...');
        await this.pc.setRemoteDescription(new this.RTCSessionDescriptionImpl({ type: 'offer', sdp: sdpOffer }));
        await this.processQueuedIceCandidates();
        const answer = await this.pc.createAnswer();
        await this.pc.setLocalDescription(answer);
        this.signaling.sendAnswer(senderId, this.pc.localDescription?.sdp || answer.sdp);
        return;
      }

      this.cleanup({ keepSelectedFile: true, preserveIceQueue: true });
      this.peerId = senderId;
      this.log('Creating RTCPeerConnection as joiner...');

      const pc = this.createPeerConnection(senderId);
      this.pc = pc;
      this.startConnectionTimeout();
      this.startStatsMonitoring(pc);

      pc.ondatachannel = (event) => {
        const dc = event.channel;
        this.log(`Received WebRTC Data Channel creation event: ${dc.label}`);
        this.attachDataChannel(dc);
      };

      this.log('Setting remote WebRTC description (Offer)...');
      await pc.setRemoteDescription(new this.RTCSessionDescriptionImpl({ type: 'offer', sdp: sdpOffer }));
      await this.processQueuedIceCandidates();

      this.log('Creating WebRTC SDP Answer...');
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);

      this.log('Sending SDP Answer to peer via signaling server.', 'signaling');
      this.signaling.sendAnswer(senderId, pc.localDescription?.sdp || answer.sdp);
    } catch (err) {
      this.log(`Error setting up WebRTC connection: ${err.message}`, 'error');
      this.clearConnectionTimeout();
      this.cleanup({ keepSelectedFile: true });
      this.emit('peer_connected', false);
      this.emit('error', err);
    }
  }

  async handleAnswer(sdpAnswer) {
    if (!this.pc || !this.RTCSessionDescriptionImpl) return;
    try {
      await this.pc.setRemoteDescription(new this.RTCSessionDescriptionImpl({ type: 'answer', sdp: sdpAnswer }));
      await this.processQueuedIceCandidates();
    } catch (err) {
      this.log(`Error setting remote description: ${err.message}`, 'error');
      this.clearConnectionTimeout();
      this.cleanup();
      this.emit('peer_connected', false);
    }
  }

  async handleIceCandidate(candidate) {
    if (!this.RTCIceCandidateImpl || !candidate) return;

    if (!this.pc || !this.pc.remoteDescription) {
      this.log('Queueing remote ICE candidate (peer connection or remoteDescription not ready yet)', 'ice');
      this.remoteIceQueue.push(candidate);
      return;
    }

    try {
      await this.pc.addIceCandidate(new this.RTCIceCandidateImpl(candidate));
      const { candType, ip } = parseIceCandidateInfo(candidate);
      this.log(`Added remote ICE candidate: type=${candType} IP=${ip}`, 'ice');
    } catch (err) {
      this.log(`Error adding remote ICE candidate: ${err.message}`, 'error');
    }
  }

  async processQueuedIceCandidates() {
    if (!this.pc || !this.RTCIceCandidateImpl || this.remoteIceQueue.length === 0) return;

    const queue = this.remoteIceQueue;
    this.remoteIceQueue = [];
    this.log(`Processing ${queue.length} queued remote ICE candidates...`, 'ice');

    for (const candidate of queue) {
      try {
        await this.pc.addIceCandidate(new this.RTCIceCandidateImpl(candidate));
        const { candType, ip } = parseIceCandidateInfo(candidate);
        this.log(`Successfully added queued remote ICE candidate: type=${candType} IP=${ip}`, 'ice');
      } catch (err) {
        this.log(`Error adding queued remote ICE candidate: ${err.message}`, 'error');
      }
    }
  }

  async attemptIceRestart() {
    if (!this.featureFlags.ENABLE_ICE_RESTART_ON_FAILED) return false;
    if (!this.pc || this.pc.signalingState === 'closed') return false;
    try {
      this.log('Attempting in-place WebRTC ICE restart on failed state...', 'ice');
      const offer = await this.pc.createOffer({ iceRestart: true });
      await this.pc.setLocalDescription(offer);
      if (this.signaling.isOpen() && this.peerId) {
        this.signaling.sendOffer(this.peerId, this.pc.localDescription?.sdp || offer.sdp);
        this.log('Dispatched ICE restart offer to peer.', 'ice');
        return true;
      }
    } catch (err) {
      this.log(`ICE restart attempt failed: ${err.message}. Falling back to full teardown.`, 'error');
    }
    return false;
  }

  /**
   * Attempts ICE restart if connection failed while backgrounded.
   */
  async recoverIfFailed() {
    if (
      this.pc &&
      this.pc.connectionState === 'failed' &&
      this.featureFlags.ENABLE_ICE_RESTART_ON_FAILED &&
      this.isHost() &&
      this.pc.signalingState === 'stable'
    ) {
      this.log('WebRTC marked failed while tab was hidden. Triggering automatic ICE restart...');
      await this.attemptIceRestart();
    }
  }

  createPeerConnection(targetPeerId) {
    const rtcConfig = {
      ...this.getIceConfig(),
      iceCandidatePoolSize: 10,
      bundlePolicy: 'max-bundle',
    };
    const pc = new this.RTCPeerConnectionImpl(rtcConfig);

    pc.onicecandidate = (event) => {
      if (event.candidate) {
        const { candType, ip } = parseIceCandidateInfo(event.candidate);
        this.log(`Gathered local ICE candidate: type=${candType} IP=${ip}`, 'ice');
        this.signaling.sendIceCandidate(targetPeerId, event.candidate);
      }
    };

    pc.onconnectionstatechange = () => this.handleStateTransition(pc, pc.connectionState);
    pc.oniceconnectionstatechange = () => {
      if (!pc.connectionState) {
        const mapped = pc.iceConnectionState === 'completed' ? 'connected' : pc.iceConnectionState;
        this.handleStateTransition(pc, mapped);
      }
    };

    return pc;
  }

  attachDataChannel(dc) {
    try {
      dc.binaryType = 'arraybuffer';
    } catch {
      // Some native WebRTC shims treat binaryType as read-only
    }
    this.dc = dc;

    const handleOpen = () => {
      this.log('WebRTC Data Channel is open. P2P connection established!');
      this.clearConnectionTimeout();
      this.emit('peer_connected', true);
      this.emit('datachannel_open', dc);
    };

    if (dc.readyState === 'open') {
      handleOpen();
    } else {
      dc.onopen = handleOpen;
    }

    dc.onmessage = (event) => {
      this.emit('datachannel_message', { event, dataChannel: dc });
    };

    dc.onclose = () => {
      this.log('WebRTC Data Channel closed.');
      this.emit('peer_connected', false);
      this.emit('datachannel_close');
    };
  }

  async handleStateTransition(pc, state) {
    if (!state) return;
    this.log(`WebRTC Peer connection state changed: ${state}`);

    if (state === 'connected') {
      this.clearConnectionTimeout();
      this.clearDisconnectGraceTimer();
      this.emit('connection_error', null);
      this.emit('peer_connected', true);
      return;
    }

    if (state === 'disconnected') {
      const graceMs = this.featureFlags.WEBRTC_DISCONNECT_GRACE_PERIOD_MS;
      if (graceMs > 0) {
        this.log(`Transient WebRTC disconnect detected. Entering ${graceMs}ms grace period...`);
        this.startDisconnectGraceTimer(() => {
          this.log('WebRTC disconnect grace period expired without recovery.');
          this.cleanup({ keepSelectedFile: true });
          this.emit('peer_connected', false);
          this.emit('connection_error', 'failed');
        }, graceMs);
      } else {
        this.clearConnectionTimeout();
        this.cleanup({ keepSelectedFile: true });
        this.emit('peer_connected', false);
        this.emit('connection_error', 'failed');
      }
      return;
    }

    if (state === 'failed') {
      this.clearConnectionTimeout();
      this.clearDisconnectGraceTimer();
      let restarted = false;
      if (this.isHost() && pc.signalingState === 'stable') {
        restarted = await this.attemptIceRestart();
      }
      if (!restarted) {
        this.cleanup({ keepSelectedFile: true });
        this.emit('peer_connected', false);
        this.emit('connection_error', 'failed');
      }
      return;
    }

    if (state === 'closed') {
      this.clearConnectionTimeout();
      this.clearDisconnectGraceTimer();
      this.cleanup({ keepSelectedFile: true });
      this.emit('peer_connected', false);
    }
  }

  startConnectionTimeout() {
    this.clearConnectionTimeout();
    this.connectionTimeoutTimer = setTimeout(() => {
      if (this.isBackgrounded()) {
        this.log('Connection timeout deferred: app/tab is currently in background.');
        return;
      }
      this.log(`WebRTC connection establishment timed out (${this.connectionTimeoutMs / 1000}s limit reached).`, 'error');
      this.cleanup({ keepSelectedFile: true });
      this.emit('peer_connected', false);
      this.emit('connection_error', 'timeout');
    }, this.connectionTimeoutMs);
  }

  clearConnectionTimeout() {
    if (this.connectionTimeoutTimer) {
      clearTimeout(this.connectionTimeoutTimer);
      this.connectionTimeoutTimer = null;
    }
  }

  startDisconnectGraceTimer(callback, delayMs) {
    this.clearDisconnectGraceTimer();
    this.disconnectGraceTimer = setTimeout(callback, delayMs);
  }

  clearDisconnectGraceTimer() {
    if (this.disconnectGraceTimer) {
      clearTimeout(this.disconnectGraceTimer);
      this.disconnectGraceTimer = null;
    }
  }

  startStatsMonitoring(pc) {
    this.stopStatsMonitoring();
    this.statsInterval = setInterval(async () => {
      if (!pc || pc.signalingState === 'closed' || pc.connectionState === 'closed') {
        this.stopStatsMonitoring();
        return;
      }
      try {
        const stats = await pc.getStats();
        const parsed = parseWebRtcStats(stats, {
          connectionState: pc.connectionState || pc.iceConnectionState,
          iceConnectionState: pc.iceConnectionState,
        });
        this.emit('stats', parsed);
      } catch {
        // Ignore transient getStats failures during teardown
      }
    }, this.statsIntervalMs);
  }

  stopStatsMonitoring() {
    if (this.statsInterval) {
      clearInterval(this.statsInterval);
      this.statsInterval = null;
    }
  }

  cleanup(options = {}) {
    this.clearConnectionTimeout();
    this.clearDisconnectGraceTimer();
    this.stopStatsMonitoring();
    if (!options.preserveIceQueue) {
      this.remoteIceQueue = [];
    }

    this.emit('stats', {
      active: false,
      connectionState: 'closed',
      iceConnectionState: 'closed',
      iceState: 'closed',
      localCandidateType: '—',
      remoteCandidateType: '—',
      connectionType: '—',
      candidateType: null,
      rtt: null,
      bytesSent: 0,
      bytesReceived: 0,
    });

    if (this.dc) {
      try {
        this.dc.close();
      } catch {
        // Ignore close error
      }
      this.dc = null;
    }

    if (this.pc) {
      try {
        this.pc.close();
      } catch {
        // Ignore close error
      }
      this.pc = null;
    }

    this.emit('cleanup', options);
  }
}
