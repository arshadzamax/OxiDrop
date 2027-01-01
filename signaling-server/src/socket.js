import { WebSocketServer } from 'ws';
import crypto from 'crypto';
import {
  WS_EVENTS,
  isValidRoomCode,
  isValidUserId,
  normalizeRoomCode,
} from '@oxidrop/core';
import { User } from './models/User.js';
import { Room } from './models/Room.js';
import { logger } from './utils/logger.js';
import { MAX_MESSAGE_SIZE, PING_INTERVAL } from './config.js';

// Map of userId -> WebSocket connection object (in-memory relay context)
const clients = new Map();
let heartbeatInterval = null;

const sendJson = (ws, type, data) => {
  if (ws && ws.readyState === ws.OPEN) {
    try {
      ws.send(JSON.stringify({ type, data }));
    } catch (err) {
      logger.error(`Failed to send WebSocket JSON message: ${err.message}`, err);
    }
  }
};

export const initWebSocketServer = (httpServer) => {
  const wss = new WebSocketServer({
    server: httpServer,
    maxPayload: MAX_MESSAGE_SIZE,
  });

  heartbeatInterval = setInterval(() => {
    wss.clients.forEach((ws) => {
      if (ws.isAlive === false) {
        logger.warn('Terminating unresponsive zombie WebSocket connection.');
        return ws.terminate();
      }
      ws.isAlive = false;
      try {
        ws.ping();
      } catch (err) {
        logger.error(`Error sending heartbeat ping: ${err.message}`);
        ws.terminate();
      }
    });
  }, PING_INTERVAL);

  wss.on('connection', (ws, req) => {
    const clientIp = req.socket.remoteAddress;
    ws.isAlive = true;
    let authenticatedUserId = null;

    logger.info(`New WebSocket socket handshake initialized from IP: ${clientIp}`);

    ws.on('pong', () => {
      ws.isAlive = true;
    });

    ws.on('message', async (messageStr) => {
      ws.isAlive = true;

      if (messageStr.length > MAX_MESSAGE_SIZE) {
        logger.warn(`Message payload overflow: ${messageStr.length} bytes from ${authenticatedUserId || clientIp}. Connection closed.`);
        ws.close(1009, 'Message size limit exceeded');
        return;
      }

      try {
        const message = JSON.parse(messageStr);
        const { type, data } = message;

        if (!type || typeof type !== 'string') {
          logger.warn(`Received message without type string from ${authenticatedUserId || clientIp}`);
          return;
        }

        switch (type) {
          case WS_EVENTS.REGISTER_USER: {
            const { userId } = data || {};
            if (!isValidUserId(userId)) {
              logger.warn(`Registration attempt without valid userId from IP ${clientIp}`);
              return;
            }

            const cleanUserId = userId.trim();
            authenticatedUserId = cleanUserId;
            clients.set(cleanUserId, ws);
            logger.info(`[Socket Registry] User online: ${cleanUserId}`);

            await User.findOneAndUpdate(
              { userId: cleanUserId },
              { socketId: 'ws_active', isOnline: true, lastSeen: new Date() },
              { upsert: true, new: true }
            );

            sendJson(ws, WS_EVENTS.REGISTERED, { userId: cleanUserId });

            try {
              const hostRoom = await Room.findOne({ hostId: cleanUserId });
              if (hostRoom && hostRoom.guestId) {
                logger.info(`[Reconnect Sync] Host ${cleanUserId} recovered connection. Notifying Host about existing Guest ${hostRoom.guestId}`);
                sendJson(ws, WS_EVENTS.PEER_JOINED, { peerId: hostRoom.guestId, roomCode: hostRoom.roomCode });
              }

              const guestRoom = await Room.findOne({ guestId: cleanUserId });
              if (guestRoom) {
                logger.info(`[Reconnect Sync] Guest ${cleanUserId} recovered connection. Notifying Host ${guestRoom.hostId} to restart handshake`);
                const hostWs = clients.get(guestRoom.hostId);
                if (hostWs) {
                  sendJson(hostWs, WS_EVENTS.PEER_JOINED, { peerId: cleanUserId, roomCode: guestRoom.roomCode });
                }
              }
            } catch (err) {
              logger.error(`[Reconnect Sync] Error during state recovery for ${cleanUserId}: ${err.message}`, err);
            }
            break;
          }

          case WS_EVENTS.CREATE_ROOM: {
            const { userId } = data || {};
            if (!isValidUserId(userId)) {
              sendJson(ws, WS_EVENTS.ERROR_MESSAGE, { message: 'Valid userId is required to create a room' });
              return;
            }

            const cleanUserId = userId.trim();
            const roomCode = crypto.randomBytes(3).toString('hex');

            try {
              await Room.create({
                roomCode,
                hostId: cleanUserId,
              });

              logger.info(`[Room] Created room ${roomCode} by host ${cleanUserId}`);
              sendJson(ws, WS_EVENTS.ROOM_CREATED, { roomCode });
            } catch (err) {
              logger.error(`[Room] Failed to create room: ${err.message}`, err);
              sendJson(ws, WS_EVENTS.ERROR_MESSAGE, { message: 'Failed to create room, please try again' });
            }
            break;
          }

          case WS_EVENTS.JOIN_ROOM: {
            const { roomCode, userId } = data || {};
            if (!isValidRoomCode(roomCode, { hexOnly: false })) {
              sendJson(ws, WS_EVENTS.ERROR_MESSAGE, { message: 'Invalid room code format (must be 6 hex characters)' });
              return;
            }
            if (!isValidUserId(userId)) {
              sendJson(ws, WS_EVENTS.ERROR_MESSAGE, { message: 'Valid userId is required to join a room' });
              return;
            }

            const cleanRoomCode = normalizeRoomCode(roomCode);
            const cleanUserId = userId.trim();

            const existingRoom = await Room.findOne({ roomCode: cleanRoomCode });
            if (!existingRoom) {
              sendJson(ws, WS_EVENTS.ERROR_MESSAGE, { message: 'Room not found or expired' });
              return;
            }

            if (existingRoom.hostId === cleanUserId) {
              sendJson(ws, WS_EVENTS.ERROR_MESSAGE, { message: 'Cannot join your own room' });
              return;
            }

            const room = await Room.findOneAndUpdate(
              { roomCode: cleanRoomCode, guestId: null },
              { guestId: cleanUserId },
              { new: true }
            );

            if (!room) {
              sendJson(ws, WS_EVENTS.ERROR_MESSAGE, { message: 'Room is already full' });
              return;
            }

            logger.info(`[Room] Guest ${cleanUserId} joined room ${cleanRoomCode} (host: ${room.hostId})`);

            sendJson(ws, WS_EVENTS.PEER_JOINED, { peerId: room.hostId, roomCode: cleanRoomCode });

            const hostWs = clients.get(room.hostId);
            if (hostWs) {
              sendJson(hostWs, WS_EVENTS.PEER_JOINED, { peerId: cleanUserId, roomCode: cleanRoomCode });
            }
            break;
          }

          case WS_EVENTS.SEND_OFFER: {
            const { toUserId, offer } = data || {};
            if (!toUserId || typeof toUserId !== 'string' || !offer || typeof offer !== 'string') return;

            const targetWs = clients.get(toUserId);
            if (targetWs) {
              sendJson(targetWs, WS_EVENTS.RECEIVE_OFFER, {
                fromUserId: authenticatedUserId,
                offer,
              });
              logger.debug(`Relayed SDP Offer from ${authenticatedUserId} to ${toUserId}`);
            }
            break;
          }

          case WS_EVENTS.SEND_ANSWER: {
            const { toUserId, answer } = data || {};
            if (!toUserId || typeof toUserId !== 'string' || !answer || typeof answer !== 'string') return;

            const targetWs = clients.get(toUserId);
            if (targetWs) {
              sendJson(targetWs, WS_EVENTS.RECEIVE_ANSWER, {
                fromUserId: authenticatedUserId,
                answer,
              });
              logger.debug(`Relayed SDP Answer from ${authenticatedUserId} to ${toUserId}`);
            }
            break;
          }

          case WS_EVENTS.SEND_ICE_CANDIDATE: {
            const { toUserId, candidate } = data || {};
            if (!toUserId || typeof toUserId !== 'string' || !candidate) return;

            const targetWs = clients.get(toUserId);
            if (targetWs) {
              sendJson(targetWs, WS_EVENTS.RECEIVE_ICE_CANDIDATE, {
                fromUserId: authenticatedUserId,
                candidate,
              });
            }
            break;
          }

          case WS_EVENTS.LEAVE_ROOM: {
            const { roomCode } = data || {};
            if (!roomCode || typeof roomCode !== 'string') return;

            const cleanRoomCode = normalizeRoomCode(roomCode);
            const room = await Room.findOne({ roomCode: cleanRoomCode });

            if (room) {
              const peerId = room.hostId === authenticatedUserId ? room.guestId : room.hostId;
              await Room.deleteOne({ roomCode: cleanRoomCode });
              logger.info(`[Room] Room ${cleanRoomCode} deleted by ${authenticatedUserId}`);

              if (peerId) {
                const peerWs = clients.get(peerId);
                if (peerWs) {
                  sendJson(peerWs, WS_EVENTS.PEER_LEFT, { peerId: authenticatedUserId });
                }
              }
            }
            break;
          }

          case WS_EVENTS.PING: {
            sendJson(ws, WS_EVENTS.PONG, {});
            break;
          }

          default:
            logger.warn(`Unregistered WebSocket event type parsed: ${type}`);
        }
      } catch (err) {
        logger.error('Error parsing Socket message packet:', err);
      }
    });

    ws.on('error', (err) => {
      logger.error(`WebSocket socket error for ${authenticatedUserId || clientIp}: ${err.message}`, err);
    });

    ws.on('close', async (code, reason) => {
      logger.info(`WebSocket closed connection for ${authenticatedUserId || clientIp}. Code: ${code}, Reason: ${reason}`);

      if (authenticatedUserId) {
        clients.delete(authenticatedUserId);

        try {
          await User.findOneAndUpdate(
            { userId: authenticatedUserId },
            { isOnline: false, socketId: null, lastSeen: new Date() }
          );
        } catch (err) {
          logger.error(`Database error during session cleanup for user ${authenticatedUserId}: ${err.message}`);
        }
      }
    });
  });
};

export const closeWebSocketServer = () => {
  logger.info('Stopping WebSocket signaling heartbeats...');
  if (heartbeatInterval) {
    clearInterval(heartbeatInterval);
    heartbeatInterval = null;
  }

  logger.info(`Closing active socket streams for ${clients.size} clients...`);
  for (const [, ws] of clients.entries()) {
    try {
      ws.close(1001, 'Server shutting down');
    } catch {
      ws.terminate();
    }
  }
  clients.clear();
};
