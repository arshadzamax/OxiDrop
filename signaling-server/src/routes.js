import express from 'express';
import crypto from 'crypto';
import rateLimit from 'express-rate-limit';
import mongoose from 'mongoose';
import {
  DEFAULT_ICE_SERVERS,
  isValidRoomCode,
  isValidUserId,
  normalizeRoomCode,
} from '@oxidrop/core';
import { Room } from './models/Room.js';
import { asyncHandler, AppError } from './middleware/errorHandler.js';

export const router = express.Router();

// --- Production Rate Limiters ---

const generalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 200,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    status: 'error',
    statusCode: 429,
    message: 'Too many requests, please try again later.',
  },
});

const roomCreateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 50,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    status: 'error',
    statusCode: 429,
    message: 'Too many room creations from this node, please try again later.',
  },
});

router.use(generalLimiter);

// --- Endpoints ---

// 1. Health Probe Route
router.get('/health', asyncHandler(async (req, res) => {
  const dbState = mongoose.connection.readyState;
  const dbConnected = dbState === 1;

  const health = {
    status: dbConnected ? 'UP' : 'DOWN',
    uptime: process.uptime(),
    timestamp: new Date().toISOString(),
    services: {
      database: dbConnected ? 'CONNECTED' : 'DISCONNECTED',
    },
  };

  if (!dbConnected) {
    return res.status(503).json(health);
  }
  res.json(health);
}));

// 2. Fetch WebRTC ICE Servers configuration (STUN/TURN)
router.get('/webrtc/ice-servers', asyncHandler(async (req, res) => {
  const iceServers = DEFAULT_ICE_SERVERS.map((s) => ({ ...s }));

  if (process.env.METERED_API_KEY) {
    try {
      const response = await fetch(
        `https://oxidrop.metered.live/api/v1/turn/credentials?apiKey=${process.env.METERED_API_KEY}`
      );
      if (response.ok) {
        const meteredServers = await response.json();
        if (Array.isArray(meteredServers)) {
          iceServers.push(...meteredServers);
        }
      } else {
        console.error('Metered.ca API returned error status:', response.status);
      }
    } catch (err) {
      console.error('Failed to fetch dynamic TURN credentials from Metered.ca:', err.message);
    }
  } else if (process.env.TURN_URL) {
    iceServers.push({
      urls: process.env.TURN_URL,
      username: process.env.TURN_USERNAME || '',
      credential: process.env.TURN_CREDENTIAL || '',
    });
  }

  res.json({ iceServers });
}));

// 3. Create a Room
router.post('/rooms', roomCreateLimiter, asyncHandler(async (req, res) => {
  const { hostId } = req.body;

  if (!isValidUserId(hostId)) {
    throw new AppError('Host ID is required and must be a valid string (max 64 chars)', 400);
  }

  const roomCode = crypto.randomBytes(3).toString('hex');

  const room = await Room.create({
    roomCode,
    hostId: hostId.trim(),
  });

  res.status(201).json({
    status: 'success',
    roomCode: room.roomCode,
  });
}));

// 4. Get Room Status
router.get('/rooms/:code', asyncHandler(async (req, res) => {
  const { code } = req.params;

  if (!isValidRoomCode(code, { hexOnly: false })) {
    throw new AppError('Invalid room code format (must be 6 hex characters)', 400);
  }

  const room = await Room.findOne({ roomCode: normalizeRoomCode(code) });
  if (!room) {
    throw new AppError('Room not found or expired', 404);
  }

  res.json({
    roomCode: room.roomCode,
    hostId: room.hostId,
    status: room.guestId ? 'paired' : 'waiting',
  });
}));
