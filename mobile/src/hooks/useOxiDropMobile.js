import { useState, useEffect, useRef, useCallback } from 'react';
import { Alert, AppState } from 'react-native';
import * as DocumentPicker from 'expo-document-picker';
import * as FileSystem from 'expo-file-system/legacy';
import * as Sharing from 'expo-sharing';
import {
  WS_EVENTS,
  DC_MESSAGE_TYPES,
  DEFAULT_ICE_SERVERS,
  TRANSFER_CONFIG,
  SignalingClient,
  WebRTCSession,
  generatePeerId,
  parseDataChannelPayload,
  createTransferMeter,
  streamChunksWithBackpressure,
  buildChatPacket,
  buildFileOfferPacket,
  buildFileAcceptPacket,
  buildFileRejectPacket,
  buildFileCompletePacket,
  decodeBase64,
  encodeBase64,
  sanitizeFileName,
  formatBytes,
} from '@oxidrop/core';

let RTCPeerConnection = null;
let RTCIceCandidate = null;
let RTCSessionDescription = null;

try {
  const webrtc = require('react-native-webrtc');
  RTCPeerConnection = webrtc.RTCPeerConnection;
  RTCIceCandidate = webrtc.RTCIceCandidate;
  RTCSessionDescription = webrtc.RTCSessionDescription;
} catch (e) {
  console.warn('WebRTC not available', e);
}

const SERVER_ADDRESS =
  process.env.EXPO_PUBLIC_SIGNALING_HOST || 'oxidrop-signaling-server.onrender.com';

const isSecure =
  !SERVER_ADDRESS.startsWith('192.168.') &&
  !SERVER_ADDRESS.startsWith('10.') &&
  !SERVER_ADDRESS.includes('localhost') &&
  !SERVER_ADDRESS.includes('127.0.0.1');

const API_HOST = isSecure ? `https://${SERVER_ADDRESS}` : `http://${SERVER_ADDRESS}`;
const WS_HOST = isSecure ? `wss://${SERVER_ADDRESS}` : `ws://${SERVER_ADDRESS}`;

export const useOxiDropMobile = () => {
  const [userId] = useState(() => generatePeerId('mobile'));
  const [socketConnected, setSocketConnected] = useState(false);
  const [devLogs, setDevLogs] = useState([]);
  const [roomCode, setRoomCode] = useState(null);
  const [isHost, setIsHost] = useState(false);
  const [peerConnected, setPeerConnected] = useState(false);
  const [peerId, setPeerId] = useState(null);
  const [chatMessages, setChatMessages] = useState([]);

  // Multi-file selection & sender state
  const [selectedFiles, setSelectedFiles] = useState([]);
  const [senderProgress, setSenderProgress] = useState(0);
  const [senderBatchProgress, setSenderBatchProgress] = useState(0);
  const [senderCurrentFile, setSenderCurrentFile] = useState(null);
  const [senderTransferSpeed, setSenderTransferSpeed] = useState(0);
  const [isUploading, setIsUploading] = useState(false);

  // Multi-file receiver state
  const [incomingFileOffer, setIncomingFileOffer] = useState(null);
  const [receiverFileMeta, setReceiverFileMeta] = useState(null);
  const [receiverProgress, setReceiverProgress] = useState(0);
  const [receiverBatchProgress, setReceiverBatchProgress] = useState(0);
  const [receiverTransferSpeed, setReceiverTransferSpeed] = useState(0);
  const [isDownloading, setIsDownloading] = useState(false);
  const [receivedFiles, setReceivedFiles] = useState([]);

  // Telemetry
  const [webrtcStats, setWebrtcStats] = useState({
    connectionState: 'new',
    iceState: 'new',
    rtt: null,
    candidateType: null,
    localCandidateType: null,
    remoteCandidateType: null,
    bytesSent: 0,
    bytesReceived: 0,
  });

  // Shared protocol engine & native refs
  const signalingRef = useRef(null);
  const webrtcRef = useRef(null);
  const dataChannelRef = useRef(null);
  const isHostRef = useRef(false);
  const peerIdRef = useRef(null);
  const iceConfigurationRef = useRef({ iceServers: [DEFAULT_ICE_SERVERS[0]] });
  const appStateRef = useRef(AppState.currentState);
  const handleDataChannelMessageRef = useRef(null);

  // Transfer engine refs
  const selectedFilesRef = useRef([]);
  const uploadQueueRef = useRef([]);
  const currentUploadIndexRef = useRef(0);
  const totalUploadBytesRef = useRef(0);
  const sentUploadBytesRef = useRef(0);

  const isBatchAcceptActiveRef = useRef(false);
  const receiverFileMetaRef = useRef(null);
  const receiverBatchTotalBytesRef = useRef(0);
  const receiverBatchReceivedBytesRef = useRef(0);
  const receiverBytesRef = useRef(0);
  const receiverWriteQueueRef = useRef(Promise.resolve());
  const downloadedFileUriRef = useRef(null);

  useEffect(() => { isHostRef.current = isHost; }, [isHost]);
  useEffect(() => { peerIdRef.current = peerId; }, [peerId]);
  useEffect(() => { selectedFilesRef.current = selectedFiles; }, [selectedFiles]);
  useEffect(() => { receiverFileMetaRef.current = receiverFileMeta; }, [receiverFileMeta]);

  const addDevLog = useCallback((msg, type = 'info') => {
    setDevLogs((prev) => [...prev, { time: new Date().toLocaleTimeString(), msg, type }]);
  }, []);

  const receiverMeterRef = useRef(null);
  if (!receiverMeterRef.current) {
    receiverMeterRef.current = createTransferMeter({
      nowFn: () => Date.now(),
      progressIntervalMs: 500,
      speedIntervalMs: 500,
      onSpeed: (bytesPerSec) => setReceiverTransferSpeed(bytesPerSec),
      onProgress: (progressPercent) => {
        setReceiverProgress(progressPercent);
        if (receiverBatchTotalBytesRef.current > 0) {
          const batchPercent = Math.min(
            100,
            Math.round((receiverBatchReceivedBytesRef.current / receiverBatchTotalBytesRef.current) * 100)
          );
          setReceiverBatchProgress(batchPercent);
        }
      },
    });
  }

  const cleanupWebRTC = useCallback(() => {
    if (webrtcRef.current) {
      webrtcRef.current.cleanup();
    }
    dataChannelRef.current = null;
    setPeerConnected(false);
    setPeerId(null);
    setWebrtcStats({
      connectionState: 'new',
      iceState: 'new',
      rtt: null,
      candidateType: null,
      localCandidateType: null,
      remoteCandidateType: null,
      bytesSent: 0,
      bytesReceived: 0,
    });
    addDevLog('WebRTC connection closed');
  }, [addDevLog]);

  // ── Multi-File Sender Streamer via @oxidrop/core ──
  const streamCurrentQueueFile = async (dc) => {
    const queue = uploadQueueRef.current;
    const currentIndex = currentUploadIndexRef.current;
    if (!queue || currentIndex >= queue.length || !dc) return;

    const file = queue[currentIndex];
    const totalFiles = queue.length;
    const totalBytes = totalUploadBytesRef.current || file.size;

    setSenderCurrentFile({
      index: currentIndex,
      total: totalFiles,
      name: file.name,
      size: file.size,
    });

    try {
      addDevLog(`Reading file from device: ${file.name}...`);
      const fileBase64 = await FileSystem.readAsStringAsync(file.uri, {
        encoding: 'base64',
      });

      const fileBytes = decodeBase64(fileBase64);
      const actualSize = fileBytes.length;
      addDevLog(`Loaded ${file.name} (${formatBytes(actualSize)})`);

      const senderMeter = createTransferMeter({
        nowFn: () => Date.now(),
        progressIntervalMs: 500,
        speedIntervalMs: 500,
        onSpeed: (bytesPerSec) => setSenderTransferSpeed(bytesPerSec),
        onProgress: (progressPercent, currentOffset) => {
          setSenderProgress(progressPercent);
          const overallSent = sentUploadBytesRef.current + currentOffset;
          const overallPercent = Math.min(100, Math.round((overallSent / Math.max(1, totalBytes)) * 100));
          setSenderBatchProgress(overallPercent);
        },
      });

      await streamChunksWithBackpressure({
        dataChannel: dc,
        totalSize: actualSize,
        chunkSize: TRANSFER_CONFIG.MOBILE.CHUNK_SIZE,
        readBatchSize: actualSize || 1,
        highWaterMark: TRANSFER_CONFIG.MOBILE.HIGH_WATER_MARK,
        lowWaterMark: TRANSFER_CONFIG.MOBILE.LOW_WATER_MARK,
        readSlice: (start, end) => fileBytes.subarray(start, end),
        onChunkSent: (sentBytes, currentOffset) => {
          senderMeter.record(sentBytes, currentOffset, actualSize);
        },
        onComplete: () => {
          sentUploadBytesRef.current += actualSize;
          const isLastFile = currentIndex === totalFiles - 1;

          dc.send(
            buildFileCompletePacket({
              fileIndex: currentIndex,
              totalFiles,
              name: file.name,
              isLast: isLastFile,
            })
          );

          if (!isLastFile) {
            currentUploadIndexRef.current += 1;
            const nextFile = queue[currentUploadIndexRef.current];
            addDevLog(
              `Sending file offer (${currentUploadIndexRef.current + 1}/${totalFiles}): ${nextFile.name}`
            );

            dc.send(
              buildFileOfferPacket({
                name: nextFile.name,
                size: nextFile.size,
                fileIndex: currentUploadIndexRef.current,
                totalFiles,
                batchTotalSize: totalBytes,
              })
            );
          } else {
            setIsUploading(false);
            setSenderProgress(100);
            setSenderBatchProgress(100);
            setSenderCurrentFile(null);
            addDevLog(`All ${totalFiles} file(s) transferred successfully!`, 'success');
            Alert.alert('Transfer Complete', `Successfully sent ${totalFiles} file(s).`);
          }
        },
        onError: (err) => {
          addDevLog(`File streaming error: ${err.message}`, 'error');
          setIsUploading(false);
          Alert.alert('Upload Error', 'Failed to stream file: ' + err.message);
        },
      });
    } catch (err) {
      addDevLog(`File streaming error: ${err.message}`, 'error');
      setIsUploading(false);
      Alert.alert('Upload Error', 'Failed to stream file: ' + err.message);
    }
  };

  // ── DataChannel Message Dispatcher ──
  const handleDataChannelMessage = async (event) => {
    const parsed = parseDataChannelPayload(event.data);

    if (parsed.kind === 'binary') {
      const bytes = parsed.bytes;
      if (downloadedFileUriRef.current && receiverFileMetaRef.current) {
        const chunkBase64 = encodeBase64(bytes);

        receiverWriteQueueRef.current = receiverWriteQueueRef.current.then(async () => {
          await FileSystem.writeAsStringAsync(downloadedFileUriRef.current, chunkBase64, {
            encoding: 'base64',
            append: true,
          });
        });

        receiverBytesRef.current += bytes.length;
        receiverBatchReceivedBytesRef.current += bytes.length;
        receiverMeterRef.current.record(
          bytes.length,
          receiverBytesRef.current,
          receiverFileMetaRef.current.sizeBytes || 1
        );
      }
      return;
    }

    if (parsed.kind !== 'message') {
      addDevLog('Unknown string message from data channel');
      return;
    }

    const payload = parsed.payload;

    if (parsed.type === DC_MESSAGE_TYPES.CHAT) {
      setChatMessages((prev) => [
        ...prev,
        {
          id: Math.random().toString(),
          sender: 'peer',
          text: payload.text,
          time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        },
      ]);
      return;
    }

    if (parsed.type === DC_MESSAGE_TYPES.FILE_OFFER) {
      const { name, size, fileIndex = 0, totalFiles = 1, batchTotalSize = size, batchFiles } = payload;

      if (isBatchAcceptActiveRef.current && totalFiles > 1) {
        const cleanName = sanitizeFileName(name);
        const targetUri = FileSystem.documentDirectory + cleanName;
        downloadedFileUriRef.current = targetUri;

        setReceiverFileMeta({
          fileName: name,
          sizeBytes: size,
          fileIndex,
          totalFiles,
        });
        setReceiverProgress(0);
        setIsDownloading(true);
        receiverBytesRef.current = 0;
        receiverMeterRef.current.reset();
        receiverWriteQueueRef.current = Promise.resolve();

        FileSystem.writeAsStringAsync(targetUri, '', { encoding: 'utf8' })
          .then(() => {
            dataChannelRef.current?.send(buildFileAcceptPacket());
            addDevLog(`Receiving file (${fileIndex + 1}/${totalFiles}): ${name}`);
          })
          .catch((err) => {
            Alert.alert('Error', 'Could not initialize download file: ' + err.message);
            setIsDownloading(false);
          });
        return;
      }

      addDevLog(
        `File offer: ${totalFiles > 1 ? `${totalFiles} files (${formatBytes(batchTotalSize)})` : `${name} (${formatBytes(size)})`}`
      );
      setIncomingFileOffer({
        name,
        size,
        fileIndex,
        totalFiles,
        batchTotalSize,
        batchFiles,
      });
      return;
    }

    if (parsed.type === DC_MESSAGE_TYPES.FILE_ACCEPT) {
      addDevLog(`Peer accepted file offer, starting stream for file ${currentUploadIndexRef.current + 1}...`);
      setIsUploading(true);
      setSenderProgress(0);
      setSenderTransferSpeed(0);
      streamCurrentQueueFile(dataChannelRef.current);
      return;
    }

    if (parsed.type === DC_MESSAGE_TYPES.FILE_REJECT) {
      addDevLog('Peer rejected file offer');
      setIsUploading(false);
      setSenderCurrentFile(null);
      Alert.alert('File Rejected', 'The peer rejected the file transfer.');
      return;
    }

    if (parsed.type === DC_MESSAGE_TYPES.FILE_COMPLETE) {
      await receiverWriteQueueRef.current;

      const completedFileName = receiverFileMetaRef.current?.fileName || payload.name || 'download_file';
      const completedFileSize = receiverFileMetaRef.current?.sizeBytes || receiverBytesRef.current;
      const completedFileUri = downloadedFileUriRef.current;

      const newReceivedFile = {
        id: Math.random().toString(36).substring(2, 9) + Date.now().toString(36),
        name: completedFileName,
        size: completedFileSize,
        uri: completedFileUri,
        time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      };
      setReceivedFiles((prev) => [newReceivedFile, ...prev]);

      const totalFiles = payload.totalFiles || 1;
      const fileIndex = payload.fileIndex !== undefined ? payload.fileIndex : 0;
      const isLastFile = payload.isLast || fileIndex === totalFiles - 1;

      if (isLastFile) {
        isBatchAcceptActiveRef.current = false;
        setIsDownloading(false);
        setReceiverProgress(100);
        setReceiverBatchProgress(100);
        addDevLog(`All ${totalFiles} file(s) received successfully!`, 'success');
        Alert.alert('Download Complete', `Saved ${totalFiles} file(s) to device.`);
      } else {
        setReceiverProgress(100);
        addDevLog(`Received file (${fileIndex + 1}/${totalFiles}): ${completedFileName}`);
      }
    }
  };

  handleDataChannelMessageRef.current = handleDataChannelMessage;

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
      getIceConfig: () => iceConfigurationRef.current,
      isHost: () => isHostRef.current,
      webrtcImpl: {
        RTCPeerConnection,
        RTCIceCandidate,
        RTCSessionDescription,
      },
    });
    webrtcRef.current = webrtc;

    signaling.on('log', ({ message, category }) => addDevLog(message, category));
    signaling.on('connected', (isOpen) => {
      setSocketConnected(isOpen);
      if (isOpen) {
        signaling.fetchIceServers().then(({ iceServers, fromFallback }) => {
          if (!fromFallback) {
            iceConfigurationRef.current = { iceServers };
            addDevLog('Fetched dynamic ICE servers');
          } else {
            addDevLog('Using fallback STUN servers', 'warn');
          }
        });
      }
    });

    signaling.on(WS_EVENTS.REGISTERED, () => addDevLog('Registered on server'));
    signaling.on(WS_EVENTS.ROOM_CREATED, (data) => {
      setRoomCode(data.roomCode);
      setIsHost(true);
      isHostRef.current = true;
      addDevLog(`Room created: ${data.roomCode}`);
    });
    signaling.on(WS_EVENTS.PEER_JOINED, (data) => {
      setPeerId(data.peerId);
      peerIdRef.current = data.peerId;
      addDevLog(`Peer joined room: ${data.peerId}`);
      if (isHostRef.current) {
        webrtc.initiateAsHost(data.peerId);
      }
    });
    signaling.on(WS_EVENTS.PEER_LEFT, () => {
      addDevLog('Peer left the room');
      cleanupWebRTC();
    });
    signaling.on(WS_EVENTS.RECEIVE_OFFER, (data) => {
      setPeerId(data.fromUserId);
      peerIdRef.current = data.fromUserId;
      webrtc.handleOffer(data.offer, data.fromUserId);
    });
    signaling.on(WS_EVENTS.RECEIVE_ANSWER, (data) => {
      webrtc.handleAnswer(data.answer);
    });
    signaling.on(WS_EVENTS.RECEIVE_ICE_CANDIDATE, (data) => {
      webrtc.handleIceCandidate(data.candidate);
    });
    signaling.on(WS_EVENTS.ERROR_MESSAGE, (data) => {
      addDevLog(`Server Error: ${data.message}`, 'error');
      Alert.alert('Server Error', data.message);
    });

    webrtc.on('log', ({ message, category }) => addDevLog(message, category));
    webrtc.on('stats', (stats) => setWebrtcStats(stats));
    webrtc.on('peer_connected', (connected) => setPeerConnected(connected));
    webrtc.on('datachannel_open', (dc) => {
      dataChannelRef.current = dc;
      addDevLog('DataChannel open');
    });
    webrtc.on('datachannel_close', () => {
      addDevLog('DataChannel closed');
      dataChannelRef.current = null;
    });
    webrtc.on('datachannel_message', ({ event }) => {
      handleDataChannelMessageRef.current?.(event);
    });

    signaling.connect();

    return () => {
      signaling.disconnect();
      webrtc.cleanup();
    };
  }, [userId, addDevLog, cleanupWebRTC]);

  useEffect(() => {
    const subscription = AppState.addEventListener('change', (nextAppState) => {
      if (appStateRef.current.match(/inactive|background/) && nextAppState === 'active') {
        addDevLog('App foregrounded, verifying WebSocket...');
        signalingRef.current?.ensureConnected();
      }
      appStateRef.current = nextAppState;
    });
    return () => subscription.remove();
  }, [addDevLog]);

  const createRoom = useCallback(() => {
    signalingRef.current?.createRoom();
  }, []);

  const joinRoom = useCallback((code) => {
    if (!code) return;
    setIsHost(false);
    isHostRef.current = false;
    const res = signalingRef.current?.joinRoom(code, { hexOnly: false });
    if (res?.roomCode) {
      setRoomCode(res.roomCode);
    }
  }, []);

  const leaveRoom = useCallback(() => {
    if (roomCode) {
      signalingRef.current?.leaveRoom(roomCode);
      setRoomCode(null);
      cleanupWebRTC();
    }
  }, [roomCode, cleanupWebRTC]);

  // ── Multi-File Pickers & Selection Controls ──
  const pickFiles = async () => {
    try {
      const res = await DocumentPicker.getDocumentAsync({
        multiple: true,
        copyToCacheDirectory: true,
      });
      if (res.canceled || !res.assets || res.assets.length === 0) return;

      const newFiles = res.assets.map((asset) => ({
        id: Math.random().toString(36).substring(2, 9) + Date.now().toString(36),
        uri: asset.uri,
        name: asset.name,
        size: asset.size || 0,
        mimeType: asset.mimeType,
      }));

      setSelectedFiles((prev) => {
        const existingUris = new Set(prev.map((f) => f.uri));
        const filtered = newFiles.filter((f) => !existingUris.has(f.uri));
        const updated = [...prev, ...filtered];
        addDevLog(`Selected ${newFiles.length} file(s) (Total: ${updated.length} files)`);
        return updated;
      });
    } catch (err) {
      Alert.alert('Error', 'Failed to pick files: ' + err.message);
    }
  };

  const removeSelectedFile = (id) => {
    setSelectedFiles((prev) => prev.filter((f) => f.id !== id));
  };

  const clearSelectedFiles = () => {
    setSelectedFiles([]);
  };

  // ── Multi-File Send Offer ──
  const sendFileOffer = () => {
    const files = selectedFilesRef.current;
    if (!files || files.length === 0 || !dataChannelRef.current) {
      Alert.alert('Not ready', 'Please select file(s) and ensure peer is connected.');
      return;
    }

    uploadQueueRef.current = [...files];
    currentUploadIndexRef.current = 0;
    totalUploadBytesRef.current = files.reduce((acc, f) => acc + (f.size || 0), 0);
    sentUploadBytesRef.current = 0;

    const firstFile = files[0];
    const totalFiles = files.length;
    const batchTotalSize = totalUploadBytesRef.current;
    const batchFiles = files.map((f) => ({ name: f.name, size: f.size }));

    dataChannelRef.current.send(
      buildFileOfferPacket({
        name: firstFile.name,
        size: firstFile.size,
        fileIndex: 0,
        totalFiles,
        batchTotalSize,
        batchFiles,
      })
    );

    addDevLog(
      `Sent file offer for ${totalFiles > 1 ? `${totalFiles} files (${formatBytes(batchTotalSize)})` : firstFile.name}`
    );
  };

  // ── Multi-File Accept / Reject ──
  const acceptFileOffer = () => {
    if (!incomingFileOffer || !dataChannelRef.current) return;
    const offer = incomingFileOffer;

    if (offer.totalFiles > 1) {
      isBatchAcceptActiveRef.current = true;
      receiverBatchTotalBytesRef.current = offer.batchTotalSize || offer.size;
      receiverBatchReceivedBytesRef.current = 0;
      setReceiverBatchProgress(0);
    } else {
      isBatchAcceptActiveRef.current = false;
      receiverBatchTotalBytesRef.current = offer.size;
      receiverBatchReceivedBytesRef.current = 0;
    }

    const cleanName = sanitizeFileName(offer.name);
    const targetUri = FileSystem.documentDirectory + cleanName;
    downloadedFileUriRef.current = targetUri;

    setReceiverFileMeta({
      fileName: offer.name,
      sizeBytes: offer.size,
      fileIndex: offer.fileIndex || 0,
      totalFiles: offer.totalFiles || 1,
    });
    setReceiverProgress(0);
    setIsDownloading(true);
    receiverBytesRef.current = 0;
    receiverMeterRef.current.reset();
    receiverWriteQueueRef.current = Promise.resolve();

    FileSystem.writeAsStringAsync(targetUri, '', { encoding: 'utf8' })
      .then(() => {
        dataChannelRef.current?.send(buildFileAcceptPacket());
        setIncomingFileOffer(null);
        addDevLog(`Accepted file offer (${(offer.fileIndex || 0) + 1}/${offer.totalFiles || 1}): ${offer.name}`);
      })
      .catch(() => {
        Alert.alert('Error', 'Could not initialize download file.');
        setIsDownloading(false);
      });
  };

  const rejectFileOffer = () => {
    if (!incomingFileOffer || !dataChannelRef.current) return;
    dataChannelRef.current.send(buildFileRejectPacket());
    setIncomingFileOffer(null);
    isBatchAcceptActiveRef.current = false;
    addDevLog('Rejected file offer');
  };

  const sendChatMessage = (text) => {
    if (!text.trim() || !dataChannelRef.current) return;
    dataChannelRef.current.send(buildChatPacket(text));
    setChatMessages((prev) => [
      ...prev,
      {
        id: Math.random().toString(),
        sender: 'self',
        text,
        time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      },
    ]);
  };

  const shareFile = async (uri) => {
    if (!uri) return;
    try {
      const canShare = await Sharing.isAvailableAsync();
      if (canShare) {
        await Sharing.shareAsync(uri);
      } else {
        Alert.alert('Sharing not available', 'Cannot share files on this device.');
      }
    } catch (err) {
      Alert.alert('Error', 'Failed to share file: ' + err.message);
    }
  };

  const shareDownloadedFile = async () => {
    const uri = downloadedFileUriRef.current || (receivedFiles.length > 0 ? receivedFiles[0].uri : null);
    if (!uri) return;
    await shareFile(uri);
  };

  return {
    userId,
    serverAddress: SERVER_ADDRESS,
    socketConnected,
    devLogs,
    roomCode,
    isHost,
    peerConnected,
    peerId,
    chatMessages,

    // Multi-file selection & sender
    selectedFiles,
    selectedFile: selectedFiles[0] || null,
    senderProgress,
    senderBatchProgress,
    senderCurrentFile,
    senderTransferSpeed,
    isUploading,

    // Multi-file receiver
    incomingFileOffer,
    receiverFileMeta,
    receiverProgress,
    receiverBatchProgress,
    receiverTransferSpeed,
    isDownloading,
    receivedFiles,

    webrtcStats,
    createRoom,
    joinRoom,
    leaveRoom,

    pickFiles,
    pickFile: pickFiles,
    removeSelectedFile,
    clearSelectedFiles,
    sendFileOffer,
    acceptFileOffer,
    rejectFileOffer,
    sendChatMessage,
    shareDownloadedFile,
    shareFile,
  };
};
