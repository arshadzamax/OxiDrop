import { useState, useEffect, useRef, useCallback } from 'react';
import {
  WS_EVENTS,
  DC_MESSAGE_TYPES,
  DEFAULT_ICE_SERVERS,
  SignalingClient,
  WebRTCSession,
  generatePeerId,
  parseDataChannelPayload,
  buildChatPacket,
} from '@oxidrop/core';
import { useFileTransfer } from './useFileTransfer';
import { FEATURE_FLAGS } from '../config/features';

function resolveHosts() {
  if (import.meta.env.VITE_API_HOST && import.meta.env.VITE_WS_HOST) {
    return {
      api: import.meta.env.VITE_API_HOST,
      ws: import.meta.env.VITE_WS_HOST,
    };
  }

  const host = typeof window !== 'undefined' ? window.location.host : 'localhost:5173';
  const isLocalWeb = host.includes('localhost:5173') || host.includes('127.0.0.1:5173');

  if (isLocalWeb) {
    return {
      api: 'http://localhost:5000',
      ws: 'ws://localhost:5000',
    };
  }

  return {
    api: 'https://oxidrop-signaling-server.onrender.com',
    ws: 'wss://oxidrop-signaling-server.onrender.com',
  };
}

export function useOxiDrop() {
  const [userId] = useState(() => {
    if (typeof window !== 'undefined') {
      const stored = sessionStorage.getItem('oxi_userId');
      if (stored) return stored;
      const newId = generatePeerId('web');
      sessionStorage.setItem('oxi_userId', newId);
      return newId;
    }
    return generatePeerId('web');
  });

  const [socketConnected, setSocketConnected] = useState(false);
  const [theme, setTheme] = useState(() => {
    if (typeof window !== 'undefined') {
      return localStorage.getItem('theme') || 'dark';
    }
    return 'dark';
  });

  const [notifications, setNotifications] = useState([]);
  const addNotification = useCallback((message, type = 'info') => {
    const id = Math.random().toString(36).slice(2, 11);
    setNotifications((prev) => [...prev, { id, message, type }]);
    setTimeout(() => {
      setNotifications((prev) => prev.filter((n) => n.id !== id));
    }, 5000);
  }, []);

  const [roomCode, setRoomCode] = useState('');
  const [isHost, setIsHost] = useState(false);
  const [peerConnected, setPeerConnected] = useState(false);
  const [peerId, setPeerId] = useState('');
  const [connectionError, setConnectionError] = useState(null);
  const [iceConfiguration, setIceConfiguration] = useState({
    iceServers: DEFAULT_ICE_SERVERS.slice(0, 2),
  });
  const [chatMessages, setChatMessages] = useState([]);

  const [webrtcStats, setWebrtcStats] = useState({
    active: false,
    connectionState: 'new',
    iceConnectionState: 'new',
    localCandidateType: '—',
    remoteCandidateType: '—',
    connectionType: '—',
    rtt: null,
    bytesSent: 0,
    bytesReceived: 0,
  });

  const [devLogs, setDevLogs] = useState([]);
  const addDevLog = useCallback((message, category = 'system') => {
    const time = new Date().toTimeString().split(' ')[0];
    setDevLogs((prev) => [...prev.slice(-199), { time, message, category }]);
  }, []);
  const clearDevLogs = useCallback(() => setDevLogs([]), []);

  // Shared protocol engine refs
  const signalingRef = useRef(null);
  const webrtcRef = useRef(null);
  const dataChannelRef = useRef(null);
  const peerIdRef = useRef('');
  const roomCodeRef = useRef('');
  const isHostRef = useRef(false);
  const resetTransferStateRef = useRef(null);
  const wakeLockRef = useRef(null);
  const iceConfigurationRef = useRef({ iceServers: DEFAULT_ICE_SERVERS.slice(0, 2) });
  const handleDataChannelMessageRef = useRef(null);

  useEffect(() => {
    peerIdRef.current = peerId;
  }, [peerId]);
  useEffect(() => {
    roomCodeRef.current = roomCode;
  }, [roomCode]);
  useEffect(() => {
    isHostRef.current = isHost;
  }, [isHost]);
  useEffect(() => {
    iceConfigurationRef.current = iceConfiguration;
  }, [iceConfiguration]);

  const { api: API_HOST, ws: WS_HOST } = resolveHosts();

  useEffect(() => {
    document.documentElement.className = theme + '-theme';
  }, [theme]);

  const toggleTheme = () => {
    const next = theme === 'dark' ? 'light' : 'dark';
    setTheme(next);
    localStorage.setItem('theme', next);
  };

  const requestWakeLock = useCallback(async () => {
    if (!FEATURE_FLAGS.ENABLE_SCREEN_WAKE_LOCK) return;
    if (typeof navigator === 'undefined' || !('wakeLock' in navigator)) return;
    try {
      if (!wakeLockRef.current || wakeLockRef.current.released) {
        wakeLockRef.current = await navigator.wakeLock.request('screen');
        addDevLog('Screen Wake Lock acquired.', 'system');
        wakeLockRef.current.addEventListener('release', () => {
          addDevLog('Screen Wake Lock released.', 'system');
        });
      }
    } catch (err) {
      console.warn('Screen Wake Lock request failed:', err);
    }
  }, [addDevLog]);

  const releaseWakeLock = useCallback(async () => {
    if (wakeLockRef.current) {
      try {
        await wakeLockRef.current.release();
      } catch {
        // Ignore release errors
      }
      wakeLockRef.current = null;
    }
  }, []);

  const cleanupWebRTC = useCallback((options = {}) => {
    releaseWakeLock();
    if (webrtcRef.current) {
      webrtcRef.current.cleanup(options);
    }
  }, [releaseWakeLock]);

  const fileTransfer = useFileTransfer({
    dataChannelRef,
    addDevLog,
    addNotification,
    cleanupWebRTC,
  });

  useEffect(() => {
    resetTransferStateRef.current = fileTransfer.resetTransferState;
  }, [fileTransfer.resetTransferState]);

  const resetTransferState = useCallback((options = {}) => {
    setChatMessages([]);
    if (resetTransferStateRef.current) {
      resetTransferStateRef.current(options);
    }
  }, []);

  handleDataChannelMessageRef.current = (e, dc) => {
    const parsed = parseDataChannelPayload(e.data);
    if (parsed.kind === 'message' && parsed.type === DC_MESSAGE_TYPES.CHAT) {
      const text = parsed.payload.text;
      addDevLog(`Received P2P test message: "${text}"`, 'stream');
      setChatMessages((prev) => [
        ...prev,
        {
          senderId: peerIdRef.current || 'Peer',
          text,
          time: new Date().toTimeString().split(' ')[0],
        },
      ]);
      addNotification(`P2P Message: "${text}"`, 'info');
      return;
    }

    fileTransfer.handleDataChannelMessage(e, dc);
  };

  // Initialize @oxidrop/core SignalingClient & WebRTCSession
  useEffect(() => {
    const signaling = new SignalingClient({
      userId,
      wsUrl: WS_HOST,
      apiUrl: API_HOST,
    });
    signalingRef.current = signaling;

    const webrtc = new WebRTCSession({
      signaling,
      featureFlags: FEATURE_FLAGS,
      getIceConfig: () => iceConfigurationRef.current,
      isHost: () => isHostRef.current,
      isBackgrounded: () => typeof document !== 'undefined' && document.visibilityState === 'hidden',
    });
    webrtcRef.current = webrtc;

    signaling.on('log', ({ message, category }) => addDevLog(message, category));
    signaling.on('connected', (isOpen) => setSocketConnected(isOpen));

    signaling.on(WS_EVENTS.ROOM_CREATED, (data) => {
      addDevLog('Room created successfully. Room code: ' + data.roomCode, 'signaling');
      setRoomCode(data.roomCode);
      setIsHost(true);
      isHostRef.current = true;
    });

    signaling.on(WS_EVENTS.PEER_JOINED, (data) => {
      addDevLog('Peer joined the room: ' + data.peerId, 'signaling');
      setPeerId(data.peerId);
      setConnectionError(null);
      addNotification('Peer connected! Establishing P2P tunnel...', 'info');
      if (isHostRef.current) {
        addDevLog('Initiating WebRTC handshake as Host...', 'webrtc');
        webrtc.initiateAsHost(data.peerId);
      } else {
        addDevLog('Waiting for remote SDP Offer from Host...', 'webrtc');
      }
    });

    signaling.on(WS_EVENTS.PEER_LEFT, (data) => {
      addDevLog('Peer left the room: ' + (data.peerId || 'unknown'), 'signaling');
      addNotification('Peer disconnected from the room.', 'error');
      setPeerConnected(false);
      setPeerId('');
      cleanupWebRTC();
      resetTransferState();
    });

    signaling.on(WS_EVENTS.RECEIVE_OFFER, (data) => {
      addDevLog('Received WebRTC SDP Offer from ' + data.fromUserId, 'signaling');
      webrtc.handleOffer(data.offer, data.fromUserId);
    });

    signaling.on(WS_EVENTS.RECEIVE_ANSWER, (data) => {
      addDevLog('Received WebRTC SDP Answer from peer.', 'signaling');
      webrtc.handleAnswer(data.answer);
    });

    signaling.on(WS_EVENTS.RECEIVE_ICE_CANDIDATE, (data) => {
      addDevLog('Received remote ICE candidate from signaling server.', 'ice');
      webrtc.handleIceCandidate(data.candidate);
    });

    signaling.on(WS_EVENTS.ERROR_MESSAGE, (data) => {
      const msg = data?.message || 'Signaling error';
      addDevLog(`Server Error: ${msg}`, 'error');
      addNotification(msg, 'error');
      if (!peerIdRef.current) {
        setRoomCode('');
        setIsHost(false);
        isHostRef.current = false;
      }
    });

    webrtc.on('log', ({ message, category }) => addDevLog(message, category));
    webrtc.on('stats', (stats) => setWebrtcStats(stats));
    webrtc.on('connection_error', (errType) => {
      setConnectionError(errType);
      if (errType === 'timeout') {
        addNotification('Connection timed out. Please check firewall or network compatibility.', 'error');
      }
    });
    webrtc.on('peer_connected', (connected) => {
      setPeerConnected(connected);
      if (connected) {
        requestWakeLock();
      }
    });
    webrtc.on('datachannel_open', (dc) => {
      dataChannelRef.current = dc;
      addNotification('P2P connection established! You can now send files.', 'success');
    });
    webrtc.on('datachannel_close', () => {
      dataChannelRef.current = null;
    });
    webrtc.on('datachannel_message', ({ event, dataChannel }) => {
      handleDataChannelMessageRef.current?.(event, dataChannel);
    });
    webrtc.on('cleanup', (options) => {
      dataChannelRef.current = null;
      if (resetTransferStateRef.current) {
        resetTransferStateRef.current(options);
      }
    });

    signaling.fetchIceServers().then(({ iceServers, hasTurn, fromFallback }) => {
      if (!fromFallback) {
        const nextConfig = { iceServers };
        iceConfigurationRef.current = nextConfig;
        setIceConfiguration(nextConfig);
        if (hasTurn) {
          addDevLog('ICE configurations loaded successfully (STUN + TURN active). Ready for mobile data transfers.', 'ice');
        } else {
          addDevLog('WARNING: WebRTC loaded STUN-only routes (TURN inactive). Cross-network/mobile connections will fail.', 'error');
        }
      }
    });

    signaling.connect();

    return () => {
      signaling.disconnect();
      cleanupWebRTC();
    };
  }, [API_HOST, WS_HOST, userId, addDevLog, addNotification, cleanupWebRTC, requestWakeLock, resetTransferState]);

  // Sync wake lock with peerConnected state
  useEffect(() => {
    if (peerConnected) {
      requestWakeLock();
    } else {
      releaseWakeLock();
    }
    return () => {
      releaseWakeLock();
    };
  }, [peerConnected, requestWakeLock, releaseWakeLock]);

  // Listen to visibility and focus events to reconnect silently if the OS/browser suspended the socket
  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.visibilityState !== 'visible') return;

      const socketNeedsReconnect = !signalingRef.current?.isOpen();
      const webrtcNeedsRecovery = webrtcRef.current?.getPeerConnection()?.connectionState === 'failed';
      if (socketNeedsReconnect || webrtcNeedsRecovery) {
        addDevLog('Tab became active. Recovering signaling / WebRTC connection...', 'signaling');
      }
      if (peerConnected) {
        requestWakeLock();
      }
      signalingRef.current?.ensureConnected();
      webrtcRef.current?.recoverIfFailed();
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('focus', handleVisibilityChange);

    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('focus', handleVisibilityChange);
    };
  }, [peerConnected, addDevLog, requestWakeLock]);

  const createRoom = () => {
    if (!signalingRef.current?.isOpen()) {
      addNotification('WebSocket not connected. Please wait...', 'error');
      return;
    }
    setConnectionError(null);
    signalingRef.current.createRoom();
  };

  const joinRoom = (code) => {
    if (!code || code.trim().length !== 6) {
      addNotification('Invalid room code. Must be 6 alphanumeric characters.', 'error');
      return;
    }
    setIsHost(false);
    isHostRef.current = false;
    const res = signalingRef.current?.joinRoom(code, { hexOnly: false });
    if (res?.roomCode) {
      setRoomCode(res.roomCode);
    }
  };

  const leaveRoom = () => {
    if (!roomCodeRef.current) return;
    signalingRef.current?.leaveRoom(roomCodeRef.current);
    setRoomCode('');
    setIsHost(false);
    isHostRef.current = false;
    setPeerConnected(false);
    setPeerId('');
    cleanupWebRTC();
    addNotification('Disconnected from room.', 'info');
  };

  const sendChatMessage = (text) => {
    const dc = dataChannelRef.current;
    if (!dc || dc.readyState !== 'open') {
      addNotification('No active P2P connection to send messages.', 'error');
      return;
    }
    if (!text || !text.trim()) return;

    const cleanText = text.trim();
    addDevLog(`Sending P2P chat message: "${cleanText}"`, 'stream');
    dc.send(buildChatPacket(cleanText));

    setChatMessages((prev) => [
      ...prev,
      {
        senderId: 'You',
        text: cleanText,
        time: new Date().toTimeString().split(' ')[0],
      },
    ]);
  };

  return {
    userId,
    socketConnected,
    theme,
    toggleTheme,
    roomCode,
    isHost,
    peerConnected,
    peerId,
    connectionError,
    webrtcStats,
    devLogs,
    addDevLog,
    clearDevLogs,
    notifications,
    addNotification,
    iceConfiguration,
    createRoom,
    joinRoom,
    leaveRoom,
    chatMessages,
    sendChatMessage,
    ...fileTransfer,
  };
}
