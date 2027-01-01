/**
 * Shared protocol constants, WebSocket event names, DataChannel message types,
 * feature flags, and transfer tuning parameters for OxiDrop.
 */

export const WS_EVENTS = Object.freeze({
  // Client -> Server
  REGISTER_USER: 'register_user',
  CREATE_ROOM: 'create_room',
  JOIN_ROOM: 'join_room',
  LEAVE_ROOM: 'leave_room',
  SEND_OFFER: 'send_offer',
  SEND_ANSWER: 'send_answer',
  SEND_ICE_CANDIDATE: 'send_ice_candidate',
  PING: 'ping',

  // Server -> Client
  REGISTERED: 'registered',
  ROOM_CREATED: 'room_created',
  PEER_JOINED: 'peer_joined',
  PEER_LEFT: 'peer_left',
  RECEIVE_OFFER: 'receive_offer',
  RECEIVE_ANSWER: 'receive_answer',
  RECEIVE_ICE_CANDIDATE: 'receive_ice_candidate',
  PONG: 'pong',
  ERROR_MESSAGE: 'error_message',
});

export const DC_MESSAGE_TYPES = Object.freeze({
  CHAT: 'chat',
  FILE_OFFER: 'file_offer',
  FILE_ACCEPT: 'file_accept',
  FILE_REJECT: 'file_reject',
  FILE_COMPLETE: 'file_complete',
});

export const DEFAULT_ICE_SERVERS = Object.freeze([
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun2.l.google.com:19302' },
]);

export const DEFAULT_FEATURE_FLAGS = Object.freeze({
  PERSIST_SELECTED_FILE_ON_DISCONNECT: true,
  WEBRTC_DISCONNECT_GRACE_PERIOD_MS: 7000,
  ENABLE_SCREEN_WAKE_LOCK: true,
  ENABLE_ICE_RESTART_ON_FAILED: true,
});

export const PROTOCOL_TIMINGS = Object.freeze({
  HEARTBEAT_INTERVAL_MS: 25000,
  RECONNECT_DELAY_MS: 3000,
  CONNECTION_TIMEOUT_MS: 25000,
  STATS_INTERVAL_MS: 1000,
});

export const TRANSFER_CONFIG = Object.freeze({
  WEB: Object.freeze({
    CHUNK_SIZE: 64 * 1024, // 64KB optimal WebRTC SCTP packet
    READ_BATCH_SIZE: 1024 * 1024, // 1MB disk read batch
    HIGH_WATER_MARK: 8 * 1024 * 1024, // 8MB SCTP buffer ceiling
    LOW_WATER_MARK: 2 * 1024 * 1024, // 2MB resume threshold
    DISK_FLUSH_BATCH_SIZE: 2 * 1024 * 1024, // 2MB disk write flush batch
  }),
  MOBILE: Object.freeze({
    CHUNK_SIZE: 48 * 1024, // 48KB (multiple of 3 for clean Base64)
    HIGH_WATER_MARK: 4 * 1024 * 1024, // 4MB SCTP buffer ceiling
    LOW_WATER_MARK: 1 * 1024 * 1024, // 1MB resume threshold
  }),
  MAX_FILE_SIZE_BYTES: 10 * 1024 * 1024 * 1024 * 1024, // 10 TB safety limit
  ROOM_CODE_LENGTH: 6,
  MAX_USER_ID_LENGTH: 64,
});
