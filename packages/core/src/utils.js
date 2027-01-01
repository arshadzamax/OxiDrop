import { TRANSFER_CONFIG } from './constants.js';

const BASE64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const BASE64_LOOKUP = new Uint8Array(256);
for (let i = 0; i < BASE64_CHARS.length; i++) {
  BASE64_LOOKUP[BASE64_CHARS.charCodeAt(i)] = i;
}

const RESERVED_FILENAME_CHARS = '<>:"/\\|?*';

/**
 * Sanitizes filenames to prevent directory traversal and remove illegal OS characters.
 * @param {string} name
 * @returns {string}
 */
export function sanitizeFileName(name) {
  if (typeof name !== 'string' || name.length === 0) return 'download_file';
  const base = name.replace(/^.*[\\/]/, '');
  let sanitized = '';
  for (let i = 0; i < base.length; i++) {
    const code = base.charCodeAt(i);
    const ch = base[i];
    if (code <= 31 || RESERVED_FILENAME_CHARS.includes(ch)) {
      sanitized += '_';
    } else {
      sanitized += ch;
    }
  }
  return sanitized || 'download_file';
}

/**
 * Formats byte count into a human-readable string.
 * @param {number} bytes
 * @param {number} [decimals=2]
 * @returns {string}
 */
export function formatBytes(bytes, decimals = 2) {
  if (!bytes || bytes <= 0) return '0 B';
  const k = 1024;
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(k)));
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(decimals))} ${units[i]}`;
}

/**
 * Pure-JS Base64 decoder (works identically in Web, React Native, and Node without Buffer).
 * @param {string} base64
 * @returns {Uint8Array}
 */
export function decodeBase64(base64) {
  if (!base64 || typeof base64 !== 'string') return new Uint8Array(0);
  const clean = base64.replace(/[\r\n\s]/g, '');
  const len = clean.length;
  if (len === 0) return new Uint8Array(0);

  let bufferLength = Math.floor(len * 0.75);
  if (clean[len - 1] === '=') {
    bufferLength--;
    if (clean[len - 2] === '=') {
      bufferLength--;
    }
  }

  const bytes = new Uint8Array(bufferLength);
  let p = 0;
  for (let i = 0; i < len; i += 4) {
    const encoded1 = BASE64_LOOKUP[clean.charCodeAt(i)] ?? 0;
    const encoded2 = BASE64_LOOKUP[clean.charCodeAt(i + 1)] ?? 0;
    const encoded3 = BASE64_LOOKUP[clean.charCodeAt(i + 2)] ?? 0;
    const encoded4 = BASE64_LOOKUP[clean.charCodeAt(i + 3)] ?? 0;

    bytes[p++] = (encoded1 << 2) | (encoded2 >> 4);
    if (p < bufferLength) bytes[p++] = ((encoded2 & 15) << 4) | (encoded3 >> 2);
    if (p < bufferLength) bytes[p++] = ((encoded3 & 3) << 6) | (encoded4 & 63);
  }
  return bytes;
}

/**
 * Pure-JS Base64 encoder for Uint8Array payloads.
 * @param {Uint8Array} bytes
 * @returns {string}
 */
export function encodeBase64(bytes) {
  if (!bytes || bytes.length === 0) return '';
  let result = '';
  const len = bytes.length;
  for (let i = 0; i < len; i += 3) {
    const c1 = bytes[i];
    const c2 = i + 1 < len ? bytes[i + 1] : -1;
    const c3 = i + 2 < len ? bytes[i + 2] : -1;
    const byte1 = c1 >> 2;
    const byte2 = ((c1 & 3) << 4) | (c2 !== -1 ? c2 >> 4 : 0);
    const byte3 = c2 !== -1 ? ((c2 & 15) << 2) | (c3 !== -1 ? c3 >> 6 : 0) : -1;
    const byte4 = c3 !== -1 ? c3 & 63 : -1;
    result +=
      BASE64_CHARS[byte1] +
      BASE64_CHARS[byte2] +
      (byte3 !== -1 ? BASE64_CHARS[byte3] : '=') +
      (byte4 !== -1 ? BASE64_CHARS[byte4] : '=');
  }
  return result;
}

/**
 * Normalizes a room code (trim + lowercase).
 * @param {string} code
 * @returns {string}
 */
export function normalizeRoomCode(code) {
  if (typeof code !== 'string') return '';
  return code.trim().toLowerCase();
}

/**
 * Validates that a room code is a 6-character hex string (or 6-char string if hexOnly=false).
 * @param {string} code
 * @param {{ hexOnly?: boolean }} [options]
 * @returns {boolean}
 */
export function isValidRoomCode(code, { hexOnly = true } = {}) {
  const clean = normalizeRoomCode(code);
  if (clean.length !== TRANSFER_CONFIG.ROOM_CODE_LENGTH) return false;
  return hexOnly ? /^[0-9a-f]{6}$/.test(clean) : true;
}

/**
 * Validates that a userId is a non-empty string within the length limit.
 * @param {unknown} userId
 * @returns {boolean}
 */
export function isValidUserId(userId) {
  if (typeof userId !== 'string') return false;
  const trimmed = userId.trim();
  return trimmed.length > 0 && trimmed.length <= TRANSFER_CONFIG.MAX_USER_ID_LENGTH;
}

/**
 * Generates a short random peer identifier with the given platform prefix.
 * @param {string} [prefix='peer']
 * @returns {string}
 */
export function generatePeerId(prefix = 'peer') {
  return `${prefix}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Checks whether an ICE server list contains at least one TURN/TURNS relay entry.
 * @param {Array<{ urls?: string | string[] }>} iceServers
 * @returns {boolean}
 */
export function hasTurnServer(iceServers) {
  if (!Array.isArray(iceServers)) return false;
  return iceServers.some((server) => {
    const urls = server?.urls;
    if (Array.isArray(urls)) {
      return urls.some((u) => typeof u === 'string' && (u.startsWith('turn:') || u.startsWith('turns:')));
    }
    return typeof urls === 'string' && (urls.startsWith('turn:') || urls.startsWith('turns:'));
  });
}

/**
 * Parses candidate type and IP address from an RTCIceCandidate object or SDP candidate string.
 * @param {{ candidate?: string } | string} candidate
 * @returns {{ ip: string, candType: string }}
 */
export function parseIceCandidateInfo(candidate) {
  const candStr = typeof candidate === 'string' ? candidate : candidate?.candidate || '';
  const parts = candStr.split(' ');
  return {
    ip: parts[4] || 'unknown',
    candType: parts[7] || 'unknown',
  };
}

/**
 * Maps raw WebRTC candidateType codes to human-readable route labels.
 * @param {string | null | undefined} candidateType
 * @returns {string}
 */
export function classifyCandidateType(candidateType) {
  switch (candidateType) {
    case 'host':
      return 'Local LAN (Host)';
    case 'srflx':
      return 'Public P2P (STUN)';
    case 'relay':
      return 'Relay (TURN)';
    case 'prflx':
      return 'Peer Reflexive';
    default:
      return '—';
  }
}

/**
 * Normalizes an RTCStatsReport into a unified telemetry snapshot for Web and Mobile.
 * @param {Iterable<any> | { forEach: Function }} statsReport
 * @param {{ connectionState?: string, iceConnectionState?: string }} [pcState]
 */
export function parseWebRtcStats(statsReport, pcState = {}) {
  const reports = [];
  if (statsReport && typeof statsReport.forEach === 'function') {
    statsReport.forEach((report) => reports.push(report));
  } else if (Array.isArray(statsReport)) {
    reports.push(...statsReport);
  }

  let activePair = null;
  let fallbackSucceededPair = null;
  let localCand = null;
  let remoteCand = null;
  let bytesSent = 0;
  let bytesReceived = 0;

  for (const report of reports) {
    if (report.type === 'candidate-pair' && report.state === 'succeeded') {
      if (report.nominated) {
        activePair = report;
      } else if (!fallbackSucceededPair) {
        fallbackSucceededPair = report;
      }
    }
    if (report.type === 'transport') {
      bytesSent = report.bytesSent || 0;
      bytesReceived = report.bytesReceived || 0;
    }
  }

  const chosenPair = activePair || fallbackSucceededPair;
  if (chosenPair) {
    for (const report of reports) {
      if (report.id === chosenPair.localCandidateId) localCand = report;
      if (report.id === chosenPair.remoteCandidateId) remoteCand = report;
    }
  }

  const rtt =
    chosenPair && chosenPair.currentRoundTripTime !== undefined && chosenPair.currentRoundTripTime !== null
      ? Math.round(chosenPair.currentRoundTripTime * 1000)
      : null;

  const localCandidateType = localCand ? localCand.candidateType : '—';
  const remoteCandidateType = remoteCand ? remoteCand.candidateType : '—';
  const connectionType = classifyCandidateType(localCand?.candidateType);

  return {
    active: true,
    connectionState: pcState.connectionState || 'new',
    iceConnectionState: pcState.iceConnectionState || 'new',
    iceState: pcState.iceConnectionState || 'new',
    localCandidateType,
    remoteCandidateType,
    connectionType,
    candidateType: connectionType,
    rtt,
    bytesSent,
    bytesReceived,
  };
}
