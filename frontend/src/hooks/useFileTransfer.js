import { useState, useEffect, useRef, useCallback } from 'react';
import {
  DC_MESSAGE_TYPES,
  TRANSFER_CONFIG,
  sanitizeFileName,
  formatBytes,
  createTransferMeter,
  parseDataChannelPayload,
  streamChunksWithBackpressure,
  buildFileOfferPacket,
  buildFileAcceptPacket,
  buildFileRejectPacket,
  buildFileCompletePacket,
} from '@oxidrop/core';
import {
  isOpfsSupported,
  createOpfsTempWriter,
  saveOpfsFileToDownloads,
  cleanupOpfsTempFile,
  cleanStaleOpfsTempFiles,
} from '../utils/opfsStorage';
import { FEATURE_FLAGS } from '../config/features';

/**
 * useFileTransfer — Web/Desktop React adapter over @oxidrop/core's TransferProtocol.
 * Preserves the 3-tier browser storage cascade (File System Access -> OPFS -> In-Memory)
 * and Tauri native Iroh QUIC bridge while delegating framing, chunking, and flow control to @oxidrop/core.
 */
const isTauri = typeof window !== 'undefined' && !!window.__TAURI_INTERNALS__;
let invoke = () => Promise.reject('Not running inside Tauri context');
if (isTauri) {
  import('@tauri-apps/api/core')
    .then((m) => {
      invoke = m.invoke;
    })
    .catch((err) => {
      console.error('Failed to load Tauri core invoke client:', err);
    });
}

export function useFileTransfer({ dataChannelRef, addDevLog, addNotification, cleanupWebRTC }) {
  // Sender state
  const [selectedFile, setSelectedFile] = useState(null);
  const [senderProgress, setSenderProgress] = useState(0);
  const [senderTransferSpeed, setSenderTransferSpeed] = useState(0);
  const [isUploading, setIsUploading] = useState(false);

  // Receiver state
  const [receiverFileMeta, setReceiverFileMeta] = useState(null);
  const [receiverProgress, setReceiverProgress] = useState(0);
  const [receiverTransferSpeed, setReceiverTransferSpeed] = useState(0);
  const [isDownloading, setIsDownloading] = useState(false);

  // Connection metadata prompts
  const [incomingFileOffer, setIncomingFileOffer] = useState(null);
  const [fileOfferPending, setFileOfferPending] = useState(false);

  // Iroh Native P2P states (Tauri-only)
  const [irohTicket, setIrohTicket] = useState('');
  const [isIrohSharing, setIsIrohSharing] = useState(false);
  const [irohSharedFilePath, setIrohSharedFilePath] = useState('');
  const [irohSharedFileName, setIrohSharedFileName] = useState('');

  const [irohDownloadTicket, setIrohDownloadTicket] = useState('');
  const [isIrohDownloading, setIsIrohDownloading] = useState(false);
  const [irohDownloadProgress, setIrohDownloadProgress] = useState(0);
  const [irohSpeed, setIrohSpeed] = useState(0);
  const [irohTransferredBytes, setIrohTransferredBytes] = useState(0);
  const [irohTotalBytes, setIrohTotalBytes] = useState(0);
  const [irohTargetFileName, setIrohTargetFileName] = useState('');
  const [irohTelemetry, setIrohTelemetry] = useState({
    active: false,
    state: 'idle',
    nodeId: '',
    relayUrl: null,
    transport: 'None',
    latencyMs: null,
  });

  // Listen for real-time Iroh progress, log, and telemetry events from Tauri Rust backend
  useEffect(() => {
    if (!isTauri) return;
    let unlistenProgress = null;
    let unlistenLog = null;
    let unlistenTelemetry = null;
    import('@tauri-apps/api/event')
      .then((m) => {
        m.listen('iroh-progress', (event) => {
          const { bytes_transferred, total_bytes, speed_bytes_per_sec, percent } = event.payload || {};
          if (typeof percent === 'number') {
            setIrohDownloadProgress(Math.min(100, Math.max(0, Math.round(percent))));
          }
          if (typeof bytes_transferred === 'number') {
            setIrohTransferredBytes(bytes_transferred);
          }
          if (typeof total_bytes === 'number' && total_bytes > 0) {
            setIrohTotalBytes(total_bytes);
          }
          if (typeof speed_bytes_per_sec === 'number') {
            setIrohSpeed(speed_bytes_per_sec);
          }
        }).then((unlisten) => {
          unlistenProgress = unlisten;
        });

        m.listen('iroh-log', (event) => {
          const logMsg = typeof event.payload === 'string' ? event.payload : JSON.stringify(event.payload);
          if (logMsg && addDevLog) {
            addDevLog(`[Iroh] ${logMsg}`, 'stream');
          }
        }).then((unlisten) => {
          unlistenLog = unlisten;
        });

        m.listen('iroh-telemetry', (event) => {
          const payload = event.payload || {};
          const isActive = payload.state !== 'idle' && payload.state !== 'completed' && payload.state !== 'failed';
          setIrohTelemetry({
            active: isActive,
            state: payload.state || 'active',
            nodeId: payload.node_id || '',
            relayUrl: payload.relay_url || null,
            transport: payload.transport || 'QUIC',
            latencyMs: payload.latency_ms || null,
          });
          if (payload.log && addDevLog) {
            addDevLog(`[Iroh Telemetry] ${payload.state.toUpperCase()}: ${payload.log}`, 'stream');
          }
        }).then((unlisten) => {
          unlistenTelemetry = unlisten;
        });
      })
      .catch((err) => console.error('Failed to setup Tauri event listener:', err));

    return () => {
      if (unlistenProgress) unlistenProgress();
      if (unlistenLog) unlistenLog();
      if (unlistenTelemetry) unlistenTelemetry();
    };
  }, [addDevLog]);

  const handleSetIrohDownloadTicket = (val) => {
    setIrohDownloadTicket(val);
    if (val && val.includes('#')) {
      const parts = val.split('#');
      if (parts[1]) setIrohTargetFileName(parts[1].trim());
      if (parts[2]) {
        const size = parseInt(parts[2].trim(), 10);
        if (!isNaN(size) && size > 0) setIrohTotalBytes(size);
      }
    } else {
      setIrohTargetFileName('');
    }
  };

  const pickTauriFile = async () => {
    try {
      addDevLog('Opening native file dialog...', 'system');
      const path = await invoke('pick_file_dialog');
      if (path) {
        setIrohSharedFilePath(path);
        const filename = path.split(/[\\/]/).pop();
        setIrohSharedFileName(filename);
        setIrohTicket('');
        setIsIrohSharing(false);
        addDevLog(`Selected file for Iroh sharing: ${path}`, 'system');
      }
    } catch (err) {
      addDevLog('File dialog error: ' + err, 'error');
    }
  };

  const resetIrohShare = () => {
    setIrohSharedFilePath('');
    setIrohSharedFileName('');
    setIrohTicket('');
    setIsIrohSharing(false);
    addDevLog('Reset Iroh share state', 'system');
  };

  const resetIrohDownload = () => {
    setIrohDownloadTicket('');
    setIrohTargetFileName('');
    setIrohTotalBytes(0);
    setIrohDownloadProgress(0);
    setIrohSpeed(0);
    setIrohTransferredBytes(0);
    setIsIrohDownloading(false);
    addDevLog('Reset Iroh download state', 'system');
  };

  const startIrohShare = async () => {
    if (!irohSharedFilePath) {
      addNotification('Please select a file first.', 'error');
      return;
    }
    setIsIrohSharing(true);
    addDevLog(`Starting Iroh share for file: ${irohSharedFilePath}`, 'stream');
    try {
      const ticket = await invoke('start_iroh_share', { filePath: irohSharedFilePath });
      setIrohTicket(ticket);
      addDevLog('Iroh sharing active. Share Ticket generated with filename metadata!', 'stream');
      addNotification('Iroh transfer ticket generated successfully!', 'success');
    } catch (err) {
      addDevLog('Iroh share failed: ' + err, 'error');
      addNotification('Failed to generate Iroh ticket.', 'error');
    } finally {
      setIsIrohSharing(false);
    }
  };

  const downloadFromIroh = async () => {
    if (!irohDownloadTicket) {
      addNotification('Please paste an Iroh ticket.', 'error');
      return;
    }
    setIsIrohDownloading(true);
    setIrohDownloadProgress(0);
    setIrohSpeed(0);
    setIrohTransferredBytes(0);
    addDevLog('Pasting ticket and initiating Iroh download...', 'stream');
    try {
      addDevLog('Opening native save directory dialog...', 'system');
      const outputDir = await invoke('pick_folder_dialog');
      if (!outputDir) {
        addDevLog('Download cancelled: No save directory selected.', 'system');
        setIsIrohDownloading(false);
        return;
      }

      addDevLog(`Starting download. Storing in: ${outputDir}`, 'stream');
      const destFile = await invoke('download_from_iroh', {
        ticketStr: irohDownloadTicket.trim(),
        outputDir,
      });
      setIrohDownloadProgress(100);
      addDevLog(`Iroh download finished! File saved with original extension to: ${destFile}`, 'stream');
      addNotification('File downloaded successfully via Iroh!', 'success');
    } catch (err) {
      addDevLog('Iroh download failed: ' + err, 'error');
      addNotification('Failed to download from Iroh: ' + err, 'error');
    } finally {
      setIsIrohDownloading(false);
    }
  };

  // Refs for tracking mutable data across asynchronous stream events
  const selectedFileRef = useRef(null);
  const receiverFileMetaRef = useRef(null);
  const fileWritableRef = useRef(null);
  const opfsContextRef = useRef(null);

  useEffect(() => {
    selectedFileRef.current = selectedFile;
  }, [selectedFile]);
  useEffect(() => {
    receiverFileMetaRef.current = receiverFileMeta;
  }, [receiverFileMeta]);

  // Receiver chunk buffering
  const receiverBufRef = useRef([]);
  const receiverBytesRef = useRef(0);
  const receiverLastLoggedPctRef = useRef(-1);
  const receiverWriteQueueRef = useRef(Promise.resolve());
  const receiverWriteBufferRef = useRef([]);
  const receiverWriteBufferSizeRef = useRef(0);

  const receiverMeterRef = useRef(null);
  if (!receiverMeterRef.current) {
    receiverMeterRef.current = createTransferMeter({
      onSpeed: (_bps, mbps) => setReceiverTransferSpeed(mbps),
      onProgress: (progressPct, totalReceived) => {
        setReceiverProgress(progressPct);
        const meta = receiverFileMetaRef.current;
        if (meta && progressPct % 10 === 0 && progressPct !== receiverLastLoggedPctRef.current) {
          addDevLog(
            `Received chunk: ${formatBytes(totalReceived)} / ${formatBytes(meta.sizeBytes)} (${progressPct}%)`,
            'stream'
          );
          receiverLastLoggedPctRef.current = progressPct;
        }
      },
    });
  }

  // On mount, sweep any stale OPFS temporary transfer files from prior sessions
  useEffect(() => {
    cleanStaleOpfsTempFiles()
      .then((cleaned) => {
        if (cleaned > 0 && addDevLog) {
          addDevLog(`Swept ${cleaned} orphaned OPFS temporary file(s) from previous session.`, 'system');
        }
      })
      .catch(() => {});
  }, [addDevLog]);

  // Clean up any lingering OPFS or disk write handles on unmount
  useEffect(() => {
    return () => {
      if (fileWritableRef.current) {
        try {
          fileWritableRef.current.abort().catch(() => {});
        } catch {
          // ignore abort error on unmount
        }
      }
      if (opfsContextRef.current) {
        cleanupOpfsTempFile(opfsContextRef.current).catch(() => {});
      }
    };
  }, []);

  const clearSelectedFile = useCallback(() => {
    setSelectedFile(null);
    setSenderProgress(0);
    setSenderTransferSpeed(0);
    setIsUploading(false);
    setFileOfferPending(false);
    if (addDevLog) addDevLog('Selected file cleared.', 'system');
  }, [addDevLog]);

  const resetTransferState = useCallback((options = {}) => {
    const shouldKeepFile = options.keepSelectedFile ?? FEATURE_FLAGS.PERSIST_SELECTED_FILE_ON_DISCONNECT;
    if (!shouldKeepFile) {
      setSelectedFile(null);
    }
    setSenderProgress(0);
    setSenderTransferSpeed(0);
    setIsUploading(false);

    setReceiverFileMeta(null);
    setReceiverProgress(0);
    setReceiverTransferSpeed(0);
    setIsDownloading(false);

    setIncomingFileOffer(null);
    setFileOfferPending(false);

    if (fileWritableRef.current) {
      try {
        fileWritableRef.current.abort().catch(() => {});
      } catch {
        // Stream may already be closed
      }
      fileWritableRef.current = null;
    }

    if (opfsContextRef.current) {
      const opfsCtx = opfsContextRef.current;
      opfsContextRef.current = null;
      cleanupOpfsTempFile(opfsCtx).catch(() => {});
    }

    receiverBufRef.current = [];
    receiverBytesRef.current = 0;
    receiverLastLoggedPctRef.current = -1;
    receiverMeterRef.current?.reset();
    receiverWriteBufferRef.current = [];
    receiverWriteBufferSizeRef.current = 0;
    receiverWriteQueueRef.current = Promise.resolve();
  }, []);

  // ── Receiver: Chunk Accumulator & disk writer ──
  const handleReceiveChunk = (bytes) => {
    receiverBytesRef.current += bytes.byteLength;
    const meta = receiverFileMetaRef.current;
    if (meta) {
      receiverMeterRef.current.record(bytes.byteLength, receiverBytesRef.current, meta.sizeBytes);
    }

    if (fileWritableRef.current) {
      // Buffer chunks up to 2MB before flushing to disk stream to minimize disk IPC
      receiverWriteBufferRef.current.push(bytes);
      receiverWriteBufferSizeRef.current += bytes.byteLength;

      if (receiverWriteBufferSizeRef.current >= TRANSFER_CONFIG.WEB.DISK_FLUSH_BATCH_SIZE) {
        const chunksToWrite = receiverWriteBufferRef.current;
        receiverWriteBufferRef.current = [];
        receiverWriteBufferSizeRef.current = 0;

        const blob = new Blob(chunksToWrite);
        receiverWriteQueueRef.current = receiverWriteQueueRef.current.then(async () => {
          try {
            await fileWritableRef.current.write(blob);
          } catch (err) {
            addDevLog('Failed direct disk write chunk: ' + err.message, 'error');
            console.error('Failed streaming chunk directly to disk path:', err);
          }
        });
      }
    } else {
      receiverBufRef.current.push(bytes);
    }
  };

  const setupReceiverStorage = async (fileName) => {
    // Tier 1: Native File System Access API (Desktop Chromium)
    if ('showSaveFilePicker' in window) {
      try {
        const handle = await window.showSaveFilePicker({
          suggestedName: fileName,
        });
        fileWritableRef.current = await handle.createWritable();
        opfsContextRef.current = null;
        addDevLog('Direct disk file stream initialized via showSaveFilePicker.', 'stream');
        return;
      } catch (err) {
        if (err.name === 'AbortError') {
          addDevLog('Save picker cancelled by user. Falling back to OPFS disk storage.', 'stream');
        } else {
          console.warn('showSaveFilePicker failed. Falling back to OPFS.', err);
        }
      }
    }

    // Tier 2: Origin Private File System (OPFS for Safari, Firefox, Mobile Chrome)
    if (isOpfsSupported()) {
      try {
        const opfsContext = await createOpfsTempWriter(fileName);
        fileWritableRef.current = opfsContext.writable;
        opfsContextRef.current = opfsContext;

        let quotaInfo = '';
        if (navigator.storage && typeof navigator.storage.estimate === 'function') {
          try {
            const estimate = await navigator.storage.estimate();
            if (estimate.quota) {
              const available = Math.max(0, estimate.quota - (estimate.usage || 0));
              quotaInfo = ` (Quota free: ${formatBytes(available)})`;
            }
          } catch {
            // Storage estimate not available
          }
        }

        addDevLog(
          `OPFS sandboxed stream initialized (${opfsContext.tempFileName})${quotaInfo}. Zero-RAM streaming active.`,
          'stream'
        );
        return;
      } catch (err) {
        console.warn('OPFS initialization failed. Falling back to in-memory buffering.', err);
        addDevLog('OPFS unavailable: ' + err.message + '. Falling back to in-memory buffer.', 'system');
      }
    }

    // Tier 3: In-Memory ArrayBuffer fallback
    fileWritableRef.current = null;
    opfsContextRef.current = null;
    receiverBufRef.current = [];
    addDevLog('Using in-memory buffer fallback for incoming file.', 'system');
  };

  const finalizeReceivedFile = async () => {
    const meta = receiverFileMetaRef.current;
    if (!meta) return;
    receiverFileMetaRef.current = null;

    setIsDownloading(false);
    setReceiverProgress(100);
    setReceiverTransferSpeed(0);
    addDevLog('All file bytes received successfully. Saving file...', 'stream');

    if (fileWritableRef.current) {
      if (receiverWriteBufferRef.current.length > 0) {
        const remainingBlob = new Blob(receiverWriteBufferRef.current);
        receiverWriteBufferRef.current = [];
        receiverWriteBufferSizeRef.current = 0;
        receiverWriteQueueRef.current = receiverWriteQueueRef.current.then(async () => {
          try {
            await fileWritableRef.current.write(remainingBlob);
          } catch (err) {
            console.error('Error writing final chunk:', err);
          }
        });
      }

      receiverWriteQueueRef.current = receiverWriteQueueRef.current.then(async () => {
        try {
          const currentWritable = fileWritableRef.current;
          if (currentWritable) {
            await currentWritable.close();
            fileWritableRef.current = null;
          }

          if (opfsContextRef.current) {
            const opfsCtx = opfsContextRef.current;
            opfsContextRef.current = null;
            addDevLog('Exporting OPFS sandboxed file to browser downloads...', 'stream');
            await saveOpfsFileToDownloads(opfsCtx, meta.fileName);
            addDevLog('Triggered browser download from OPFS disk-backed file and reclaimed sandboxed space.', 'stream');
          } else {
            addDevLog('Direct disk file writer closed successfully.', 'stream');
          }

          addNotification('File downloaded successfully!', 'success');
        } catch (err) {
          addDevLog('Error finalizing file download: ' + err.message, 'error');
          console.error('Failed to finalize file download:', err);
          addNotification('Failed to save file: ' + err.message, 'error');
        }
      });
    } else {
      const url = URL.createObjectURL(new Blob(receiverBufRef.current));
      const a = document.createElement('a');
      a.href = url;
      a.download = sanitizeFileName(meta.fileName);
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      addDevLog('Triggered standard browser blob download.', 'stream');
      addNotification('File downloaded successfully!', 'success');
    }

    receiverBufRef.current = [];
    receiverBytesRef.current = 0;
    receiverLastLoggedPctRef.current = -1;
    receiverMeterRef.current?.reset();
  };

  // ── Sender: Pipeline Stream Loops via @oxidrop/core ──
  const startFileStreaming = async (dc) => {
    const file = selectedFileRef.current;
    if (!file) return;

    let lastLoggedPct = -1;
    addDevLog(`Starting high-speed file stream: ${file.name} (${formatBytes(file.size)})`, 'stream');

    const senderMeter = createTransferMeter({
      onSpeed: (_bps, mbps) => setSenderTransferSpeed(mbps),
      onProgress: (progressPct, currentOffset) => {
        setSenderProgress(progressPct);
        if (progressPct % 10 === 0 && progressPct !== lastLoggedPct) {
          addDevLog(`Sent chunk: ${formatBytes(currentOffset)} / ${formatBytes(file.size)} (${progressPct}%)`, 'stream');
          lastLoggedPct = progressPct;
        }
      },
    });

    await streamChunksWithBackpressure({
      dataChannel: dc,
      totalSize: file.size,
      chunkSize: TRANSFER_CONFIG.WEB.CHUNK_SIZE,
      readBatchSize: TRANSFER_CONFIG.WEB.READ_BATCH_SIZE,
      highWaterMark: TRANSFER_CONFIG.WEB.HIGH_WATER_MARK,
      lowWaterMark: TRANSFER_CONFIG.WEB.LOW_WATER_MARK,
      readSlice: async (start, end) => {
        const buffer = await file.slice(start, end).arrayBuffer();
        return new Uint8Array(buffer);
      },
      onChunkSent: (sentBytes, currentOffset) => {
        senderMeter.record(sentBytes, currentOffset, file.size);
      },
      onComplete: () => {
        setSenderProgress(100);
        addDevLog('All file chunks pushed. Sending file_complete signal.', 'stream');
        try {
          dc.send(buildFileCompletePacket());
        } catch {
          // Ignore send errors if channel closed immediately after drain
        }
        setIsUploading(false);
        setSenderTransferSpeed(0);
        addNotification('File sent successfully!', 'success');
      },
      onError: (err) => {
        addDevLog('Failed to send chunk via WebRTC: ' + err.message, 'error');
        console.error('Failed to send chunk via WebRTC:', err);
        cleanupWebRTC();
        setIsUploading(false);
        setSenderTransferSpeed(0);
      },
    });
  };

  // ── Sender: File Selection & Offer triggers ──
  const handleFileChange = (e) => {
    if (e.target.files.length > 0) {
      const file = e.target.files[0];
      if (file.size > TRANSFER_CONFIG.MAX_FILE_SIZE_BYTES) {
        addNotification('File exceeds the 10TB safety limit.', 'error');
        return;
      }
      setSelectedFile(file);
      setSenderProgress(0);
      setIsUploading(false);
    }
  };

  const sendFile = () => {
    const dc = dataChannelRef.current;
    const file = selectedFileRef.current;
    if (!dc || dc.readyState !== 'open' || !file) {
      addNotification('No peer connection or file selected.', 'error');
      return;
    }
    addDevLog(`Offering file to peer: ${file.name} (${formatBytes(file.size)})`, 'stream');
    dc.send(buildFileOfferPacket({ name: file.name, size: file.size }));
    setFileOfferPending(true);
    setSenderProgress(0);
  };

  const acceptIncomingFile = async () => {
    const dc = dataChannelRef.current;
    const offer = incomingFileOffer;
    if (!dc || dc.readyState !== 'open' || !offer) {
      addNotification('No peer connection or active file offer found.', 'error');
      return;
    }
    addDevLog(`Accepting file offer: ${offer.name} (${formatBytes(offer.size)})`, 'stream');
    setIncomingFileOffer(null);
    setReceiverFileMeta({ fileName: offer.name, sizeBytes: offer.size });
    receiverBytesRef.current = 0;
    receiverLastLoggedPctRef.current = -1;
    receiverMeterRef.current.reset();
    setIsDownloading(true);
    setReceiverProgress(0);

    await setupReceiverStorage(offer.name);

    addDevLog('Sending file_accept response to peer.', 'stream');
    dc.send(buildFileAcceptPacket());
  };

  const rejectIncomingFile = () => {
    const dc = dataChannelRef.current;
    if (!dc || dc.readyState !== 'open' || !incomingFileOffer) return;
    addDevLog('Rejecting incoming file offer.', 'stream');
    dc.send(buildFileRejectPacket());
    setIncomingFileOffer(null);
    resetTransferState();
  };

  // ── DataChannel Router ──
  const handleDataChannelMessage = (e, dc) => {
    const parsed = parseDataChannelPayload(e.data);
    if (parsed.kind === 'binary') {
      handleReceiveChunk(parsed.bytes);
      return;
    }

    if (parsed.kind !== 'message') return;
    const msg = parsed.payload;

    switch (parsed.type) {
      case DC_MESSAGE_TYPES.FILE_OFFER:
        addDevLog(`Received file offer from peer: ${msg.name} (${formatBytes(msg.size)})`, 'stream');
        setIncomingFileOffer({ name: msg.name, size: msg.size });
        break;
      case DC_MESSAGE_TYPES.FILE_ACCEPT:
        addDevLog('Peer accepted file offer. Starting file stream...', 'stream');
        setFileOfferPending(false);
        setIsUploading(true);
        startFileStreaming(dc);
        break;
      case DC_MESSAGE_TYPES.FILE_REJECT:
        addDevLog('Peer declined file offer.', 'stream');
        setFileOfferPending(false);
        setSelectedFile(null);
        addNotification('File transfer request was declined by the receiver.', 'error');
        break;
      case DC_MESSAGE_TYPES.FILE_COMPLETE:
        addDevLog('Received file_complete signal from sender.', 'stream');
        finalizeReceivedFile();
        break;
      default:
        break;
    }
  };

  return {
    selectedFile,
    senderProgress,
    senderTransferSpeed,
    isUploading,
    receiverFileMeta,
    receiverProgress,
    receiverTransferSpeed,
    isDownloading,
    incomingFileOffer,
    fileOfferPending,
    resetTransferState,
    clearSelectedFile,
    handleFileChange,
    sendFile,
    acceptIncomingFile,
    rejectIncomingFile,
    handleDataChannelMessage,

    // Iroh states
    irohTicket,
    isIrohSharing,
    irohSharedFilePath,
    irohSharedFileName,
    irohDownloadTicket,
    isIrohDownloading,
    irohDownloadProgress,
    irohSpeed,
    irohTransferredBytes,
    irohTotalBytes,
    irohTargetFileName,
    irohTelemetry,

    // Iroh triggers
    setIrohDownloadTicket: handleSetIrohDownloadTicket,
    pickTauriFile,
    startIrohShare,
    downloadFromIroh,
    resetIrohShare,
    resetIrohDownload,
  };
}
