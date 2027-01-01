import { DEFAULT_ICE_SERVERS, PROTOCOL_TIMINGS, WS_EVENTS } from './constants.js';
import { hasTurnServer, isValidRoomCode, normalizeRoomCode } from './utils.js';

const WS_READY_STATE = {
  CONNECTING: 0,
  OPEN: 1,
  CLOSING: 2,
  CLOSED: 3,
};

/**
 * Framework-agnostic WebSocket signaling client for OxiDrop.
 * Handles session registration, 25s application heartbeat, automatic reconnection,
 * room lifecycle commands, WebRTC SDP/ICE relay, and ICE server discovery.
 */
export class SignalingClient {
  /**
   * @param {object} options
   * @param {string} options.userId
   * @param {string} options.wsUrl
   * @param {string} [options.apiUrl]
   * @param {typeof WebSocket} [options.WebSocketImpl]
   * @param {typeof fetch} [options.fetchImpl]
   * @param {number} [options.heartbeatIntervalMs]
   * @param {number} [options.reconnectDelayMs]
   */
  constructor({
    userId,
    wsUrl,
    apiUrl = '',
    WebSocketImpl = typeof WebSocket !== 'undefined' ? WebSocket : null,
    fetchImpl = typeof fetch !== 'undefined' ? (...args) => fetch(...args) : null,
    heartbeatIntervalMs = PROTOCOL_TIMINGS.HEARTBEAT_INTERVAL_MS,
    reconnectDelayMs = PROTOCOL_TIMINGS.RECONNECT_DELAY_MS,
  }) {
    this.userId = userId;
    this.wsUrl = wsUrl;
    this.apiUrl = apiUrl;
    this.WebSocketImpl = WebSocketImpl;
    this.fetchImpl = fetchImpl;
    this.heartbeatIntervalMs = heartbeatIntervalMs;
    this.reconnectDelayMs = reconnectDelayMs;

    this.socket = null;
    this.heartbeatTimer = null;
    this.reconnectTimer = null;
    this.intentionalClose = false;
    this.connected = false;
    this.listeners = new Map();
  }

  /**
   * Subscribe to signaling or lifecycle events. Returns an unsubscribe function.
   * @param {string} event
   * @param {(payload: any) => void} handler
   * @returns {() => void}
   */
  on(event, handler) {
    if (!this.listeners.has(event)) {
      this.listeners.set(event, new Set());
    }
    this.listeners.get(event).add(handler);
    return () => this.off(event, handler);
  }

  off(event, handler) {
    const set = this.listeners.get(event);
    if (set) {
      set.delete(handler);
    }
  }

  emit(event, payload) {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const handler of set) {
      try {
        handler(payload);
      } catch (err) {
        this.log(`Listener error for "${event}": ${err.message}`, 'error');
      }
    }
  }

  log(message, category = 'signaling') {
    this.emit('log', { message, category });
  }

  /**
   * Opens the WebSocket connection unless already open or connecting.
   */
  connect() {
    this.clearReconnectTimer();

    if (!this.WebSocketImpl) {
      this.log('WebSocket implementation is unavailable in this runtime.', 'error');
      return;
    }

    if (this.socket) {
      const state = this.socket.readyState;
      if (state === WS_READY_STATE.OPEN || state === WS_READY_STATE.CONNECTING) {
        this.log('WebSocket is already open or connecting. Skipping initialization.');
        return;
      }
    }

    this.intentionalClose = false;
    this.log(`Initializing WebSocket connection to: ${this.wsUrl}`);
    const ws = new this.WebSocketImpl(this.wsUrl);
    this.socket = ws;

    ws.onopen = () => {
      this.connected = true;
      this.emit('connected', true);
      this.log(`WebSocket connection opened. Registering user session: ${this.userId}`);
      this.send(WS_EVENTS.REGISTER_USER, { userId: this.userId });
      this.startHeartbeat();
    };

    ws.onmessage = (event) => {
      try {
        const parsed = JSON.parse(event.data);
        const { type, data } = parsed || {};
        if (!type) return;
        this.emit('message', parsed);
        this.emit(type, data);
      } catch (err) {
        this.log(`WebSocket message parse error: ${err.message}`, 'error');
      }
    };

    ws.onerror = () => {
      this.log('WebSocket transport error occurred.', 'error');
      this.emit('socket_error', new Error('WebSocket error'));
    };

    ws.onclose = () => {
      this.stopHeartbeat();
      this.connected = false;
      this.emit('connected', false);

      if (!this.intentionalClose) {
        this.log(`WebSocket connection closed. Retrying in ${this.reconnectDelayMs / 1000}s...`, 'warn');
        this.clearReconnectTimer();
        this.reconnectTimer = setTimeout(() => this.connect(), this.reconnectDelayMs);
      }
    };
  }

  /**
   * Ensures socket is active when app/tab returns to foreground.
   */
  ensureConnected() {
    if (!this.socket || this.socket.readyState === WS_READY_STATE.CLOSED || this.socket.readyState === WS_READY_STATE.CLOSING) {
      this.log('Foregrounded with closed WebSocket. Reconnecting immediately...');
      this.connect();
      return;
    }
    if (this.socket.readyState === WS_READY_STATE.OPEN) {
      this.send(WS_EVENTS.PING);
    }
  }

  disconnect() {
    this.intentionalClose = true;
    this.stopHeartbeat();
    this.clearReconnectTimer();
    if (this.socket) {
      try {
        this.socket.close();
      } catch {
        // Ignore close errors during teardown
      }
      this.socket = null;
    }
    this.connected = false;
    this.emit('connected', false);
  }

  isOpen() {
    return Boolean(this.socket && this.socket.readyState === WS_READY_STATE.OPEN);
  }

  send(type, data) {
    if (!this.isOpen()) return false;
    const payload = data === undefined ? { type } : { type, data };
    this.socket.send(JSON.stringify(payload));
    return true;
  }

  createRoom() {
    if (!this.isOpen()) return false;
    this.log('Requesting room creation...');
    return this.send(WS_EVENTS.CREATE_ROOM, { userId: this.userId });
  }

  joinRoom(code, { hexOnly = false } = {}) {
    const cleanCode = normalizeRoomCode(code);
    if (!isValidRoomCode(cleanCode, { hexOnly })) {
      return { ok: false, reason: 'invalid_code' };
    }
    this.log(`Joining room: ${cleanCode}`);
    const sent = this.send(WS_EVENTS.JOIN_ROOM, { userId: this.userId, roomCode: cleanCode });
    return { ok: sent, roomCode: cleanCode, reason: sent ? null : 'socket_closed' };
  }

  leaveRoom(roomCode) {
    const cleanCode = normalizeRoomCode(roomCode);
    if (!cleanCode) return false;
    this.log(`Leaving room: ${cleanCode}`);
    return this.send(WS_EVENTS.LEAVE_ROOM, { userId: this.userId, roomCode: cleanCode });
  }

  sendOffer(toUserId, offer) {
    return this.send(WS_EVENTS.SEND_OFFER, { toUserId, offer });
  }

  sendAnswer(toUserId, answer) {
    return this.send(WS_EVENTS.SEND_ANSWER, { toUserId, answer });
  }

  sendIceCandidate(toUserId, candidate) {
    return this.send(WS_EVENTS.SEND_ICE_CANDIDATE, { toUserId, candidate });
  }

  /**
   * Fetches dynamic STUN/TURN ICE server configuration from the signaling REST API.
   * Falls back to default public STUN servers on network failure.
   * @returns {Promise<{ iceServers: Array, hasTurn: boolean, fromFallback: boolean }>}
   */
  async fetchIceServers() {
    const fallback = {
      iceServers: DEFAULT_ICE_SERVERS.map((s) => ({ ...s })),
      hasTurn: false,
      fromFallback: true,
    };

    if (!this.fetchImpl || !this.apiUrl) {
      return fallback;
    }

    try {
      const fetchFn = this.fetchImpl;
      const res = await fetchFn(`${this.apiUrl}/api/webrtc/ice-servers`);
      if (!res.ok) {
        return fallback;
      }
      const config = await res.json();
      const iceServers = Array.isArray(config?.iceServers) ? config.iceServers : fallback.iceServers;
      const hasTurn = hasTurnServer(iceServers);
      return { iceServers, hasTurn, fromFallback: false };
    } catch (err) {
      this.log(`Failed to fetch dynamic ICE configurations: ${err.message}`, 'error');
      return fallback;
    }
  }

  startHeartbeat() {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      if (this.isOpen()) {
        this.send(WS_EVENTS.PING);
      }
    }, this.heartbeatIntervalMs);
  }

  stopHeartbeat() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  clearReconnectTimer() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }
}
