# 💧 OxiDrop: Comprehensive Product Review, Architecture & System Design Documentation

---

## Table of Contents
1. [Executive Product Review & System Overview](#1-executive-product-review--system-overview)
   - 1.1 Product Vision & Core Problem Space
   - 1.2 Key Differentiators & Value Propositions
   - 1.3 Platform Deployment Matrix (Web, Tauri Desktop, Mobile, CLI)
2. [Data Flow Diagrams (DFDs) & Interaction Models](#2-data-flow-diagrams-dfds--interaction-models)
   - 2.1 Level 0: Context Data Flow Diagram
   - 2.2 Level 1: System-Level Subsystem Breakdown DFD
   - 2.3 Level 2: File Streaming, Flow Control & Storage I/O DFD
   - 2.4 End-to-End Sequence Flow: Room Lifecycle & WebRTC Handshake
   - 2.5 Secondary Flow: Native QUIC P2P via Iroh (Desktop & Mobile)
3. [Architectural Decision Records (ADRs) & Decision Choices](#3-architectural-decision-records-adrs--decision-choices)
   - ADR-01: Connection-First Room Pairing vs. Ephemeral File-Centric URLs
   - ADR-02: WebRTC DataChannels (SCTP/DTLS/UDP) over Relay Infrastructure
   - ADR-03: Dual-Stack IPv6 Carrier-Grade NAT (CGNAT) Bypass Strategy
   - ADR-04: 3-Tier Receiver Storage Engine (FileSystemAccess API, OPFS, In-Memory)
   - ADR-05: Pipelined Streaming with Backpressure Flow Control (64KB Chunks, 2MB/8MB Throttles)
   - ADR-06: Dual-Engine Strategy: WebRTC for Browsers vs. Iroh QUIC for Native Runtimes
   - ADR-07: Ephemeral Metadata Persistence (MongoDB TTL vs. Redis In-Memory Store)
   - ADR-08: Application-Layer 25-Second Heartbeat vs. Transport TCP Ping
   - ADR-09: Defense-in-Depth Security & Zero-Knowledge Transport Model
4. [In-Depth Code Review by Component](#4-in-depth-code-review-by-component)
   - 4.1 Signaling Server (`signaling-server`)
   - 4.2 Frontend WebRTC Engine & Storage Controller (`frontend/src/hooks`)
   - 4.3 Native Desktop Engine: Tauri v2 & Iroh (`frontend/src-tauri`)
   - 4.4 React Native Mobile Client (`mobile`)
   - 4.5 Rust CLI Daemon (`daemon`)
5. [Code Reading Tips & Guided Onboarding for Developers](#5-code-reading-tips--guided-onboarding-for-developers)
   - 5.1 Step-by-Step Code Navigation Roadmap
   - 5.2 Mental Models for Understanding WebRTC, Trickle ICE & SCTP
   - 5.3 Step-by-Step Anatomy of a Single Transfer Lifecycle (23 Micro-Steps)
   - 5.4 Developer Debugging Toolkit & Telemetry Monitoring
6. [Production Readiness, Trade-offs & Strategic Roadmap](#6-production-readiness-trade-offs--strategic-roadmap)
   - 6.1 Architectural Trade-off Summary
   - 6.2 Gap Analysis & Bottlenecks
   - 6.3 Recommended Next Steps

---

## 1. Executive Product Review & System Overview

### 1.1 Product Vision & Core Problem Space
Traditional file-sharing solutions (e.g., Google Drive, Dropbox, WeTransfer, SendAnywhere) rely on a **centralized intermediary storage model**:
1. The sender uploads the file payload to cloud object storage (e.g., AWS S3, Google Cloud Storage).
2. The cloud provider processes, encrypts, and retains the file.
3. The receiver queries the cloud provider and streams the file down.

While functional, this model introduces four fundamental pain points:
* **Cost & Artificial Limits:** Cloud storage providers incur high egress and ingress bandwidth bills. Consequently, free tiers impose strict payload barriers (typically 2GB to 5GB caps).
* **Privacy & Compliance Exposure:** Files reside on third-party servers, creating data-at-rest exposure risks, government subpoena vectors, and regulatory compliance complexities (GDPR, HIPAA).
* **Double-Hop Latency:** Sending a 10GB file requires uploading it completely at sender upload speed, and then downloading it at receiver download speed. Total elapsed time is `T_upload + T_download`.
* **Mobile Cellular CGNAT Traversal:** On modern mobile LTE/5G networks, Carrier-Grade NAT (CGNAT) prevents devices from possessing publicly routable IPv4 addresses, causing standard P2P protocols to fail without expensive TURN relay servers.

**OxiDrop** solves these problems by delivering a **zero-cloud, connection-first, peer-to-peer file transfer ecosystem**. Peers negotiate direct network routes through a lightweight signaling layer, establish an encrypted SCTP/DTLS tunnel or a direct QUIC stream, and pump binary chunks directly from the sender's disk to the receiver's disk.

```
Traditional Cloud Storage (Double-Hop):
[Sender] ────── Upload (100 Mbps) ──────► [Cloud S3] ────── Download (100 Mbps) ──────► [Receiver]
Total Data Stored: 100% in Cloud | Total Time: T_upload + T_download | Privacy: Low

OxiDrop P2P (Direct Single-Hop):
[Sender] <══════════════ Encrypted Direct SCTP / QUIC Pipe ══════════════> [Receiver]
                                    │
                        [Signaling Node (Metadata Only)]
Total Data Stored: 0% in Cloud | Total Time: max(T_upload, T_download) | Privacy: End-to-End DTLS
```

---

### 1.2 Key Differentiators & Value Propositions

| Feature | OxiDrop | AirDrop / Quick Share | WeTransfer / Cloud Drive |
| :--- | :--- | :--- | :--- |
| **Transport Model** | Direct P2P (WebRTC SCTP / Iroh QUIC) | P2P (Wi-Fi Direct / BLE) | Centralized HTTP Cloud Storage |
| **Cross-OS Support** | Universal (Web, Windows, macOS, Linux, Android, iOS) | Closed ecosystem (Apple or Android/Windows) | Universal (Web-based) |
| **File Size Barrier** | Unlimited (Tested multi-gigabyte files; constrained only by local storage) | Limited by device buffer | Strict caps (2GB free, paid upgrades) |
| **Network Boundary** | Both LAN and WAN (Internet-wide traversal via STUN/IPv6/TURN) | Same physical proximity / local LAN only | Internet-wide (Central server) |
| **Cloud Storage Cost** | Zero (Signaling server handles only small JSON messages) | Zero | High infrastructure bandwidth costs |
| **Zero-RAM Disk I/O** | Yes (File System Access API & Origin Private File System) | Yes (OS native write) | Browser downloads RAM-buffered blob |
| **Privacy Guarantee** | Zero file data touches signaling server; DTLS encrypted | Local radio encryption | Third-party holds decryption keys at rest |

---

### 1.3 Platform Deployment Matrix

OxiDrop is architected across multiple frontend and backend runtimes to ensure maximum device accessibility:

```
                               ┌──────────────────────────────────────────────┐
                               │           OxiDrop Ecosystem                  │
                               └──────────────────────┬───────────────────────┘
                                                      │
         ┌─────────────────────┬──────────────────────┴───────────────┬─────────────────────┐
         ▼                     ▼                                      ▼                     ▼
┌──────────────────┐  ┌──────────────────┐                  ┌──────────────────┐  ┌──────────────────┐
│  Web Application │  │  Desktop Native  │                  │  Mobile Native   │  │   Rust Daemon    │
│  (React 19+Vite) │  │  (Tauri v2 + Rust)│                 │ (Expo RN+Kotlin) │  │ (Tokio CLI Tool) │
├──────────────────┤  ├──────────────────┤                  ├──────────────────┤  ├──────────────────┤
│ Browser Sandbox  │  │ Native QUIC/Iroh │                  │ Native WebRTC    │  │ Raw Async Tokio  │
│ WebRTC DataChan  │  │ WebRTC Fallback  │                  │ Native Iroh QUIC │  │ webrtc-rs stack  │
│ OPFS Storage     │  │ OS Direct FileIO │                  │ expo-file-system │  │ Headless CLI     │
└──────────────────┘  └──────────────────┘                  └──────────────────┘  └──────────────────┘
```

* **Web Client (`frontend/src`)**: Zero-install client targeting modern web browsers (Chrome, Edge, Safari, Firefox). Uses WebRTC DataChannels, `showSaveFilePicker`, and OPFS.
* **Desktop App (`frontend/src-tauri`)**: Tauri v2 hybrid application. Pairs a sandboxed React webview with a native Rust backend running the **Iroh 1.0 QUIC engine**, bypassing browser connection caps and automatically managing Windows Defender UDP firewall allowances.
* **Mobile App (`mobile/src`)**: React Native (Expo) client targeting iOS and Android devices. Features custom Kotlin bridge bindings for Iroh QUIC, `react-native-webrtc`, and chunked base64 disk streams.
* **CLI Daemon (`daemon/src`)**: Standalone, headless Rust binary powered by Tokio for scripted server-to-server or developer workstation transfers.

---

## 2. Data Flow Diagrams (DFDs) & Interaction Models

### 2.1 Level 0: Context Data Flow Diagram
The Level 0 Context DFD defines the boundary of the OxiDrop system, illustrating how external human actors and infrastructure entities interact with the platform.

```mermaid
graph TD
    UserA([Host / Sender Device])
    UserB([Guest / Receiver Device])
    
    subgraph OxiDropSystem [OxiDrop P2P Platform Boundary]
        SignalingCore["Signaling & Coordination Service\n(Node.js / Express / ws)"]
        MongoStorage[("MongoDB Atlas\n(Room & User State)")]
    end
    
    InfrastructureSTUN["STUN / TURN Infrastructure\n(Google STUN + Metered.ca TURN)"]
    IrohRelayNode["Iroh Relay Network (n0 DNS & Derp)"]

    %% User A Interactions
    UserA -- "1. Create Room Request (POST /api/rooms or ws:create_room)" --> SignalingCore
    SignalingCore -- "2. Room Code & QR Payload" --> UserA
    UserA -- "3. WebRTC SDP Offer & Local ICE Candidates" --> SignalingCore
    UserA <-->|"4. STUN Binding Requests (Discover Public IP/Port)"| InfrastructureSTUN
    
    %% User B Interactions
    UserB -- "5. Join Room Request (ws:join_room { code })" --> SignalingCore
    SignalingCore -- "6. Peer Joined Event" --> UserB
    UserB -- "7. WebRTC SDP Answer & Local ICE Candidates" --> SignalingCore
    UserB <-->|"8. STUN Binding Requests (Discover Public IP/Port)"| InfrastructureSTUN

    %% Signaling State Storage
    SignalingCore <-->|"Read/Write Ephemeral Room State & TTL"| MongoStorage

    %% Direct Peer Data Transfer Plane
    UserA ===|"DIRECT P2P DATA PLANE (Encrypted 64KB SCTP Chunks via DTLS over UDP)"| UserB
    UserA <-.->|"Fallback Relay Data Path (TURN when symmetric NAT prevents direct P2P)"| InfrastructureSTUN
    InfrastructureSTUN <-.->|"Fallback Relay Data Path"| UserB
    UserA ===|"NATIVE DESKTOP/MOBILE QUIC P2P (Iroh ALPN: oxidrop/file/1.0)"| UserB
```

---

### 2.2 Level 1: System-Level Subsystem Breakdown DFD
The Level 1 DFD deconstructs the internal processes, datastores, and message brokers within OxiDrop.

```mermaid
graph TB
    subgraph ClientHost [Sender Subsystem]
        H_UI["React UI State Manager\n(useOxiDrop / useFileTransfer)"]
        H_Disk["Local File Reader\n(File.slice() & 1MB Batcher)"]
        H_RTC["RTCPeerConnection\n(SCTP DataChannel Engine)"]
        H_Queue["ICE Candidate Queue\n& Priority Resolver"]
    end

    subgraph SignalingNode [Signaling Server Subsystem]
        S_HTTP["REST Controller\n(routes.js)"]
        S_WS["WebSocket Dispatcher\n(socket.js)"]
        S_Auth["Rate Limiter & Validator\n(express-rate-limit)"]
        S_TURN["TURN Credential Provider\n(Metered.ca API Fetcher)"]
    end

    subgraph DatabaseLayer [Data Store Layer]
        DB_Rooms[("Rooms Collection\n{roomCode, hostId, guestId, createdAt}")]
        DB_Users[("Users Collection\n{userId, isOnline, lastSeen}")]
    end

    subgraph ClientGuest [Receiver Subsystem]
        G_UI["React UI State Manager\n(useOxiDrop / useFileTransfer)"]
        G_RTC["RTCPeerConnection\n(DataChannel Receiver)"]
        G_Buffer["Write Buffer Queue\n(2MB Accumulator)"]
        G_Storage["3-Tier Storage Engine\n(FileSystemAccess / OPFS / Blob)"]
    end

    %% Flow connections
    H_UI -- "HTTP POST /api/rooms" --> S_HTTP
    S_HTTP -- "Enforce Limit" --> S_Auth
    S_HTTP -- "Insert Record" --> DB_Rooms
    
    H_UI <-->|"WebSocket Events (register, offer, ice)"| S_WS
    G_UI <-->|"WebSocket Events (register, join, answer, ice)"| S_WS
    
    S_WS <-->|"Update Room Guest Pairing"| DB_Rooms
    S_WS <-->|"Update User Online State"| DB_Users
    S_HTTP <-->|"Fetch Dynamic Credentials"| S_TURN

    H_RTC <-->|"Trickle ICE Candidate Routing via WS"| S_WS
    G_RTC <-->|"Trickle ICE Candidate Routing via WS"| S_WS
    
    %% File streaming pipe
    H_Disk -- "1MB Buffer Slices" --> H_RTC
    H_RTC ===|"64KB Binary Packets\n(DTLS Encrypted)"| G_RTC
    G_RTC -- "Ordered ArrayBuffers" --> G_Buffer
    G_Buffer -- "Flush Batches" --> G_Storage
```

---

### 2.3 Level 2: File Streaming, Flow Control & Storage I/O DFD
This diagram details the core engine of OxiDrop: the pipelined chunking loop, SCTP backpressure control, and asynchronous disk write queuing.

```mermaid
graph TD
    subgraph SenderPipeline [Sender Streaming Engine]
        FileRef["Original File Handle (Blob/File)"]
        BatchReader["1MB Async Disk Batch Slicer\n(File.slice(offset, offset + 1MB))"]
        ChunkSlicer["64KB Chunk Partitioner\n(ArrayBuffer Slices)"]
        RTCChannel["RTCDataChannel ('file-transfer')"]
        BufferWatcher{"dc.bufferedAmount > 8MB?\n(High Ceiling Trigger)"}
        YieldDrain["Pause Slicing\nAwait 'onbufferedamountlow' (<= 2MB)"]
    end

    subgraph NetworkPipe [Network Transport Layer]
        UDP["UDP Datagrams / DTLS Layer\n(SCTP Congestion Control)"]
    end

    subgraph ReceiverPipeline [Receiver Storage Engine]
        DataArrival["dc.onmessage (ArrayBuffer chunk)"]
        SpeedCalc["Speed & Progress Throttler\n(500ms / 100ms Interval Update)"]
        StorageRouter{"Storage Tier Check"}
        
        subgraph Tier1 [Tier 1: Direct File System Access]
            FSA_Buf["Memory Buffer (2MB Flush Cap)"]
            FSA_Write["fileWritable.write(Blob)"]
            FSA_Disk[("User Selected File on Disk")]
        end

        subgraph Tier2 [Tier 2: Origin Private File System OPFS]
            OPFS_Buf["Memory Buffer (2MB Flush Cap)"]
            OPFS_Stream["OPFS handle.createWritable()"]
            OPFS_Disk[("Sandboxed Browser Storage Area")]
            OPFS_Export["Export to User Downloads upon file_complete"]
        end

        subgraph Tier3 [Tier 3: In-Memory Buffer Fallback]
            RAM_Array["ArrayBuffer[] Accumulator Array"]
            Blob_Gen["new Blob(chunks) -> URL.createObjectURL()"]
        end
    end

    %% Sender Execution Logic
    FileRef --> BatchReader
    BatchReader --> ChunkSlicer
    ChunkSlicer --> RTCChannel
    RTCChannel --> BufferWatcher
    BufferWatcher -- "Yes (Backpressure)" --> YieldDrain
    YieldDrain -- "Buffer Drained <= 2MB" --> BatchReader
    BufferWatcher -- "No" --> RTCChannel
    RTCChannel ==> UDP

    %% Receiver Execution Logic
    UDP ==> DataArrival
    DataArrival --> SpeedCalc
    DataArrival --> StorageRouter

    StorageRouter -- "showSaveFilePicker Supported" --> FSA_Buf
    FSA_Buf -- ">= 2MB" --> FSA_Write --> FSA_Disk

    StorageRouter -- "OPFS Supported (Safari/Mobile Chrome)" --> OPFS_Buf
    OPFS_Buf -- ">= 2MB" --> OPFS_Stream --> OPFS_Disk
    OPFS_Disk -.-> OPFS_Export

    StorageRouter -- "Fallback (Firefox/Legacy)" --> RAM_Array
    RAM_Array -.-> Blob_Gen
```

---

### 2.4 End-to-End Sequence Flow: Room Lifecycle & WebRTC Handshake

The following sequence details how two devices discover each other, negotiate an SCTP data channel through symmetric firewalls without race conditions, and stream data.

```mermaid
sequenceDiagram
    autonumber
    actor Host as Host (Sender)
    participant Signaling as Signaling Server (Node.js)
    participant DB as MongoDB Atlas
    actor Guest as Guest (Receiver)

    %% PHASE 1: REGISTRATION & ROOM CREATION
    Note over Host,Signaling: Phase 1: Room Creation
    Host->>Signaling: WebSocket Connect & ws:register_user { userId: "web-abc123" }
    Signaling->>DB: Upsert User status (online: true)
    Host->>Signaling: ws:create_room { userId }
    Signaling->>DB: Insert Room { roomCode: "d8de8b", hostId: "web-abc123", guestId: null }
    Signaling-->>Host: ws:room_created { roomCode: "d8de8b" }
    Note over Host: UI renders 6-char Code & QR containing roomCode

    %% PHASE 2: PAIRING
    Note over Guest,Signaling: Phase 2: Guest Pairing
    Guest->>Signaling: WebSocket Connect & ws:register_user { userId: "web-xyz789" }
    Guest->>Signaling: ws:join_room { roomCode: "d8de8b", userId }
    Signaling->>DB: Atomically findOneAndUpdate({ roomCode, guestId: null }, { guestId })
    Signaling-->>Guest: ws:peer_joined { peerId: "web-abc123", roomCode }
    Signaling-->>Host: ws:peer_joined { peerId: "web-xyz789", roomCode }

    %% PHASE 3: WEBRTC NEGOTIATION
    Note over Host,Guest: Phase 3: WebRTC Handshake & Trickle ICE
    Host->>Host: Create RTCPeerConnection & DataChannel("file-transfer")
    Host->>Host: Create SDP Offer & setLocalDescription(offer)
    Host->>Signaling: ws:send_offer { toUserId: "web-xyz789", offer }
    Signaling->>Guest: ws:receive_offer { fromUserId: "web-abc123", offer }

    par Trickle ICE Candidate Gathering
        Host->>Signaling: ws:send_ice_candidate { candidate }
        Signaling->>Guest: ws:receive_ice_candidate { candidate }
        Note over Guest: If remoteDescription not ready -> Queue Candidate
    and
        Guest->>Guest: setRemoteDescription(offer) & Process Queued ICE
        Guest->>Guest: Create SDP Answer & setLocalDescription(answer)
        Guest->>Signaling: ws:send_answer { toUserId: "web-abc123", answer }
        Signaling->>Host: ws:receive_answer { answer }
        Host->>Host: setRemoteDescription(answer) & Process Queued ICE
    end

    %% PHASE 4: DATA CHANNEL ESTABLISHED
    Note over Host,Guest: Phase 4: SCTP Direct Tunnel Active
    Host<<-->>Guest: SCTP DataChannel 'open' event triggered!
    Note over Host,Signaling: 25-second ping/pong keeps signaling WebSocket alive in background

    %% PHASE 5: FILE TRANSFER PROTOCOL
    Note over Host,Guest: Phase 5: File Streaming Protocol
    Host->>Guest: dc:send(JSON { type: "file_offer", name: "archive.iso", size: 4294967296 })
    Guest->>Guest: Prompt User / Initialize FileSystemWritableFileStream or OPFS
    Guest-->>Host: dc:send(JSON { type: "file_accept" })

    loop Pipelined Streaming with Backpressure
        Host->>Host: Read 1MB from disk, slice 64KB chunks
        Host->>Guest: dc:send(ArrayBuffer chunk)
        Guest->>Guest: Accumulate in 2MB buffer, stream-write to disk
        alt dc.bufferedAmount > 8MB
            Host->>Host: Pause slicing, await dc.onbufferedamountlow (<= 2MB)
        end
    end

    Host->>Guest: dc:send(JSON { type: "file_complete" })
    Guest->>Guest: Flush final 2MB buffer, close disk writable, trigger success toast
```

---

### 2.5 Secondary Flow: Native QUIC P2P via Iroh (Desktop & Mobile)

When running inside Tauri or native Android/iOS, OxiDrop provides an alternate **QUIC-native transport engine** powered by [Iroh](https://iroh.computer/):

```mermaid
sequenceDiagram
    autonumber
    actor Sender as Desktop Sender (Tauri / Rust)
    participant n0Relay as Iroh n0 Discovery & DERP Relay
    actor Receiver as Desktop/Mobile Receiver

    Sender->>Sender: User selects file via native file dialog
    Sender->>Sender: iroh::Endpoint::builder().alpns("oxidrop/file/1.0").bind()
    Sender->>Sender: Generate Iroh Share Ticket: "iroh1...#fileName#size"
    Note over Sender: Ticket contains NodeId, DERP Home URL & File Metadata
    Sender->>Receiver: Share ticket via chat, QR code, or clipboard

    Receiver->>Receiver: Paste ticket into Iroh Download input
    Receiver->>Receiver: Parse NodeId, Relays, Filename & Size
    Receiver->>n0Relay: Lookup Sender NodeId & Establish QUIC Connection
    
    par Direct UDP Hole Punch
        Receiver<<-->>Sender: Attempt direct UDP hole punch
    and Relay Fallback
        Receiver-->>n0Relay: Fallback via encrypted DERP relay if UDP blocked
    end

    Receiver->>Sender: Open bidirectional QUIC stream, send 1-byte handshake
    Sender->>Receiver: Stream raw bytes in 64KB blocks over QUIC
    Receiver->>Receiver: Stream bytes directly to selected output directory
    Sender->>Sender: Emit real-time telemetry: speed, RTT, and bytes transferred
```

---

## 3. Architectural Decision Records (ADRs) & Decision Choices

This section documents the engineering rationale, trade-offs, and design alternatives evaluated across the OxiDrop architecture.

### ADR-01: Connection-First Room Pairing vs. Ephemeral File-Centric URLs

* **Context:** The initial prototype (`P2P_FileSharing_SystemDesign.md`) used an asynchronous file link model (`POST /api/files` generating `oxidrop.com/share/:fileId`). When receivers opened the link while the sender was offline, the request was queued in a database mailbox (`Requests` collection).
* **The Problem:** In WebRTC browser environments, an asynchronous mailbox model creates extreme user friction:
  1. The sender must keep their browser tab open indefinitely while waiting for an unknown receiver to click the link.
  2. If the sender's laptop sleeps or switches networks, the pending access request stalls.
  3. Managing approval states (`PENDING`, `APPROVED`, `REJECTED`) required complex synchronization on ephemeral mobile webs.
* **Decision:** Pivot the web architecture to **Connection-First Room Pairing**:
  - The host initiates an ephemeral room, generating a short 6-character hexadecimal code and QR code.
  - The guest enters the code or scans the QR code.
  - The two devices immediately establish the WebRTC SCTP tunnel.
  - Once connected, both peers can send multiple files, chat, and view network telemetry bidirectionally without renegotiating the WebRTC handshake.
* **Trade-offs & Rationale:**
  - *Positive:* Instant pairing, zero database bloat, no sender approval lag, bidirectional multi-file support.
  - *Negative:* Both peers must be online at the same time to establish the tunnel. (Addressed for desktop/server workloads via the standalone Rust daemon).

---

### ADR-02: WebRTC DataChannels (SCTP/DTLS/UDP) over Relay Infrastructure

* **Context:** A file transfer platform requires reliable, in-order packet delivery with high throughput.
* **Alternatives Evaluated:**
  1. *WebSocket Relay via Central Server:* Both clients send binary chunks over WebSockets to the Node.js server, which relays them.
  2. *HTTP Chunked Upload to S3 / Object Storage:* Cloud upload followed by download.
  3. *WebRTC DataChannels with SCTP over DTLS:* Direct browser-to-browser UDP communication.
* **Decision:** Choose **WebRTC DataChannels (`ordered: true`)**.
* **Rationale:**
  - **Bandwidth Zero-Cost:** The signaling server only handles lightweight JSON control messages (<1KB). The server CPU and network remain near zero even when transferring 50GB files.
  - **Zero Knowledge Privacy:** Data flowing across DataChannels is secured with DTLS (Datagram Transport Layer Security). Neither the signaling server, ISPs, nor intermediate cloud proxies can inspect or alter the file bytes.
  - **Latency:** Transfers occur over the shortest possible network path (LAN peer-to-peer speeds can exceed 500 Mbps).

---

### ADR-03: Dual-Stack IPv6 Carrier-Grade NAT (CGNAT) Bypass Strategy

* **Context:** On mobile networks (e.g., Jio, Airtel, T-Mobile), cellular operators route millions of subscribers through Carrier-Grade NAT (CGNAT / NAT444).
  - Devices do not get public IPv4 addresses.
  - Two mobile phones on cellular data can almost never establish a direct P2P IPv4 connection using STUN.
  - Historically, this forced 100% of mobile transfers through paid TURN relay servers, creating prohibitive bandwidth costs.
* **Technical Innovation in OxiDrop:** Modern 5G and 4G/LTE mobile networks assign a **globally routable public IPv6 address** directly to each cellular interface.
  - IPv6 has no NAT translation layer.
  - By configuring dual-stack STUN servers (`stun:stun.l.google.com:19302`), OxiDrop causes the browser to gather both IPv4 (`srflx`) and IPv6 (`host`/`srflx`) ICE candidates.
  - When two mobile devices connect, the ICE agent pairs their public IPv6 addresses directly, establishing direct UDP connectivity over cellular without touching a TURN server.
* **Fallback Mitigation:** For IPv4-only networks, corporate firewalls, and symmetric NAT routers, OxiDrop dynamically fetches short-lived TURN credentials from Metered.ca listening on ports `80` and `443` (TCP/TLS) to penetrate restrictive corporate firewalls.

---

### ADR-04: 3-Tier Receiver Storage Engine (FileSystemAccess API, OPFS, In-Memory)

* **Context:** In standard web browsers, receiving a 10GB file by pushing chunks into an in-memory array (`chunks.push(chunk)`) and calling `new Blob(chunks)` will crash the browser tab with an `Out of Memory (OOM)` exception on files larger than ~1.5GB (especially on mobile devices with limited RAM).
* **Decision:** Implement a **3-Tier Graceful Degradation Storage Architecture** in [`useFileTransfer.js`](file:///d:/proj/OxiDrop/frontend/src/hooks/useFileTransfer.js):

```
┌─────────────────────────────────────────────────────────────────────────────┐
│                       3-Tier Storage Fallback Engine                         │
├───────────────────────┬─────────────────────────────┬───────────────────────┤
│ Tier                  │ Target Environments         │ Memory Footprint      │
├───────────────────────┼─────────────────────────────┼───────────────────────┤
│ 1. File System Access │ Desktop Chrome, Edge, Opera │ Near Zero (<50MB RAM) │
│    (showSaveFilePicker)│ Direct streaming to disk   │ Handles 100GB+ files  │
├───────────────────────┼─────────────────────────────┼───────────────────────┤
│ 2. Origin Private FS  │ Safari, Mobile Chrome,      │ Near Zero (<50MB RAM) │
│    (OPFS Storage)     │ Firefox Modern Web          │ Disk-backed sandbox   │
├───────────────────────┼─────────────────────────────┼───────────────────────┤
│ 3. In-Memory Array    │ Legacy Browsers, Fallback   │ High (OOM on >1.5GB)  │
│    (Blob Assembly)    │ Restrictive environments    │ Kept as last resort   │
└───────────────────────┴─────────────────────────────┴───────────────────────┘
```

* **Implementation Nuance:** Even with direct disk writing, issuing a disk IPC call for every single 64KB chunk degrades write performance. OxiDrop buffers incoming chunks into a **2MB accumulator queue** before writing to disk, minimizing disk context switches while maintaining near-zero RAM usage.

---

### ADR-05: Pipelined Streaming with Backpressure Flow Control

* **Context:** Network speeds between sender and receiver are frequently asymmetrical (e.g., Sender on 300 Mbps fiber, Receiver on 15 Mbps cellular). If the sender pushes data faster than the receiver or network can consume it, WebRTC's underlying SCTP buffer will overflow, crashing the browser tab. Conversely, if the sender sends one chunk and waits for an acknowledgment, round-trip latency will starve throughput.
* **Decision:** Implement **Pipelined High-Throughput Backpressure Control** with asymmetric watermarks:
  - **Chunk Size:** Exactly `65,536` bytes (64KB), the standard maximum payload for WebRTC SCTP packets.
  - **Disk Batch Size:** `1,048,576` bytes (1MB) read from disk in a single async operation.
  - **High Watermark Ceiling:** `8 * 1024 * 1024` bytes (8MB). If `dc.bufferedAmount > 8MB`, the sender immediately yields and halts the reading loop.
  - **Low Watermark Threshold:** `2 * 1024 * 1024` bytes (2MB). When the buffer drains to 2MB, the browser triggers `dc.onbufferedamountlow`, instantly resuming the read loop.
* **Outcome:** Keeps the network pipe saturated at maximum physical bandwidth without risk of buffer bloat or OOM crashes.

---

### ADR-06: Dual-Engine Strategy: WebRTC for Browsers vs. Iroh QUIC for Native Runtimes

* **Context:** While WebRTC is the only P2P protocol available inside standard web browsers, it has inherent drawbacks for desktop and native mobile apps:
  - Complex SDP negotiation state machine with race conditions (glare).
  - High protocol overhead (ICE + DTLS + SCTP stack).
  - Web browsers cannot bind raw UDP sockets or customize congestion control.
* **Decision:** Architect a **Dual-Engine System**:
  - **Browser Web:** WebRTC DataChannels (universal zero-install compatibility).
  - **Desktop (Tauri) & Mobile Native:** Native **Iroh 1.0 QUIC Engine** with ALPN `oxidrop/file/1.0`:
    - Direct QUIC streams over UDP with built-in ALPN negotiation.
    - Automatic NAT hole punching via n0 DERP relays.
    - Self-contained transfer tickets (`iroh1...#fileName#size`) that can be shared across any messaging channel.

---

### ADR-07: Ephemeral Metadata Persistence (MongoDB TTL vs. Redis In-Memory Store)

* **Context:** The signaling server requires storage to hold active rooms, user mappings, and pairing states.
* **Decision:** Deploy **MongoDB Atlas with TTL Indexes** for the current architecture, with a planned Redis migration path:
  - `Room.js` specifies `createdAt: { type: Date, default: Date.now, expires: 3600 }` (1-hour TTL).
  - `File.js` specifies `expires: 14400` (4-hour TTL).
* **Rationale:**
  - MongoDB Atlas provides a zero-cost, persistent tier with built-in TTL cleanup threads.
  - For high-volume production deployments (>10,000 concurrent rooms), migrating to Redis or Keyv is recommended for sub-millisecond in-memory lookups.

---

### ADR-08: Application-Layer 25-Second Heartbeat vs. Transport TCP Ping

* **Context:** Cloud reverse proxies and hosting providers (Render, Heroku, Cloudflare, AWS ALB) automatically kill idle WebSocket connections after 30 to 60 seconds of inactivity.
* **The Problem:** When peers establish a direct WebRTC tunnel, all file traffic moves to the direct P2P data channel. The signaling WebSocket drops to zero traffic, causing cloud proxies to terminate the signaling socket midway through a transfer.
* **Decision:** Implement an **Application-Layer Heartbeat**:
  - Client sends `{ type: "ping" }` every 25,000ms in [`useOxiDrop.js`](file:///d:/proj/OxiDrop/frontend/src/hooks/useOxiDrop.js).
  - Server replies with `{ type: "pong" }` in [`socket.js`](file:///d:/proj/OxiDrop/signaling-server/src/socket.js).
  - Distinct from low-level protocol ping frames (which cloud edge proxies frequently swallow). Ensures connections survive indefinite multi-hour transfers.

---

### ADR-09: Defense-in-Depth Security & Zero-Knowledge Transport Model

* **Threat Modeling & Mitigation Table:**

| Threat Vector | Potential Impact | OxiDrop Mitigation |
| :--- | :--- | :--- |
| **Eavesdropping / Man-in-the-Middle** | Interception of confidential files | Mandatory DTLS 1.2/1.3 transport encryption. Signaling server never receives binary chunks. |
| **Room Code Brute-Forcing** | Unauthorized peer joining a private room | 6-hex-character entropy (~16.7M keyspace) + 50 room creations/15min rate limit + single-guest atomic occupancy lock + 1-hour TTL. |
| **Path Traversal / Filename Injection** | Malicious filename overwriting host OS files (`../../evil.sh`) | Strict sanitization via `sanitizeFileName()`: regex strips `<>:"/\|?*` and control characters `\x00-\x1F`. |
| **Denial of Service (Signaling Flood)** | Server resource exhaustion | Dual-tier rate limiting: 200 req/15min global API limiter + 50 req/15min room creator limiter + 64KB WebSocket max payload. |
| **Webview Sandboxing** | Desktop remote code execution | Tauri v2 desktop app runs without filesystem or shell plugins. File access is handled entirely inside the sandboxed webview. |

---

## 4. In-Depth Code Review by Component

### 4.1 Signaling Server (`signaling-server`)

The signaling server coordinates discovery, room lifecycle, and WebRTC candidate exchange.

#### Key Modules
* [`index.js`](file:///d:/proj/OxiDrop/signaling-server/src/index.js): HTTP server, Helmet security headers, CORS origin whitelisting, graceful shutdown (`SIGTERM`/`SIGINT`), and uncaught exception catching.
* [`routes.js`](file:///d:/proj/OxiDrop/signaling-server/src/routes.js): REST endpoints:
  - `GET /api/health`: Liveness and MongoDB connectivity check.
  - `GET /api/webrtc/ice-servers`: Dynamic TURN credential provider interfacing Metered.ca.
  - `POST /api/rooms`: Room generation with rate limiting.
  - `GET /api/rooms/:code`: Room status query.
* [`socket.js`](file:///d:/proj/OxiDrop/signaling-server/src/socket.js): Core WebSocket event broker managing user registries, room state, atomic pairing, and SDP/ICE candidate relaying.
* [`models/Room.js`](file:///d:/proj/OxiDrop/signaling-server/src/models/Room.js): Mongoose schema with TTL index on `createdAt`.

#### Architectural Strengths
1. **Atomic Room Pairing:**
   In [`socket.js:183-187`](file:///d:/proj/OxiDrop/signaling-server/src/socket.js#L183-L187), guest joining uses an atomic conditional update:
   ```javascript
   const room = await Room.findOneAndUpdate(
     { roomCode: cleanRoomCode, guestId: null },
     { guestId: cleanUserId },
     { new: true }
   );
   ```
   This prevents race conditions where two guests try to join the same 6-character room simultaneously.
2. **Self-Healing Reconnection Synchronization:**
   In [`socket.js:106-124`](file:///d:/proj/OxiDrop/signaling-server/src/socket.js#L106-L124), when a mobile user reconnects after a screen lock or network switch, the server inspects existing room state in MongoDB and re-emits `peer_joined` to both devices, automatically triggering a clean renegotiation without user intervention.
3. **Fail-Fast Error Handling & Graceful Teardowns:**
   [`index.js:61-84`](file:///d:/proj/OxiDrop/signaling-server/src/index.js#L61-L84) implements a 10-second bounded graceful shutdown that halts new HTTP requests, terminates active WebSockets, and disconnects MongoDB cleanly.

#### Code Smells & Scalability Bottlenecks
1. **Single-Node In-Memory Map (`clients = new Map()`):**
   Active WebSocket sockets are stored in an in-memory Map in [`socket.js:8`](file:///d:/proj/OxiDrop/signaling-server/src/socket.js#L8). If the signaling server is horizontally scaled across multiple instances behind a load balancer, clients connected to Instance A cannot route SDP offers to peers connected to Instance B.
   * *Recommendation:* Introduce a Redis Pub/Sub adapter to broadcast signaling packets across multiple server nodes.
2. **Dual Architecture Artifacts:**
   The codebase contains residual models from the earlier asynchronous file-centric architecture (`File.js` and `Request.js`). While harmless, removing unused routes clarifies the active room-based architecture.

---

### 4.2 Frontend WebRTC Engine & Storage Controller (`frontend/src/hooks`)

The web frontend encapsulates WebRTC lifecycle management and streaming file I/O into two custom React hooks.

#### Key Modules
* [`useOxiDrop.js`](file:///d:/proj/OxiDrop/frontend/src/hooks/useOxiDrop.js): WebRTC connection controller:
  - Dynamic host resolution (local dev vs. production Render signaling server).
  - ICE server fetching and configuration.
  - Connection timeout monitoring (25s watchdog).
  - Asynchronous ICE candidate queueing.
  - Real-time diagnostic stats polling (RTT, candidate types, byte counters).
* [`useFileTransfer.js`](file:///d:/proj/OxiDrop/frontend/src/hooks/useFileTransfer.js): File streaming and storage orchestration:
  - 1MB disk batching with 64KB chunk slicing.
  - Backpressure flow control with 2MB/8MB watermarks.
  - 3-tier storage fallback (FSA API -> OPFS -> In-memory).
  - Progress and transfer speed throttling.
* [`opfsStorage.js`](file:///d:/proj/OxiDrop/frontend/src/utils/opfsStorage.js): Dedicated helper managing temporary files in the Origin Private File System, including startup sweeping of stale files from previous interrupted sessions.

#### Architectural Strengths
1. **ICE Candidate Queueing Pattern:**
   In [`useOxiDrop.js:680-698`](file:///d:/proj/OxiDrop/frontend/src/hooks/useOxiDrop.js#L680-L698), remote ICE candidates received before `peerConn.setRemoteDescription()` completes are held in `remoteIceCandidatesQueueRef`. Once the remote description is applied, [`processQueuedIceCandidates`](file:///d:/proj/OxiDrop/frontend/src/hooks/useOxiDrop.js#L555-L575) flushes the queue sequentially. This prevents candidate drop failures common on high-latency mobile handshakes.
2. **Asymmetric Backpressure Throttling:**
   [`useFileTransfer.js:511-534`](file:///d:/proj/OxiDrop/frontend/src/hooks/useFileTransfer.js#L511-L534) enforces a 2MB low threshold and 8MB high ceiling. This keeps the SCTP pipe full without overfilling the buffer.
3. **OPFS Sweep on Initialization:**
   [`useFileTransfer.js:252-258`](file:///d:/proj/OxiDrop/frontend/src/hooks/useFileTransfer.js#L252-L258) sweeps any abandoned temporary files from crashed or closed tabs on startup, preventing hidden disk space leaks in browser sandbox storage.

#### Code Smells & Potential Pitfalls
1. **Race Condition on Single Shared DataChannel:**
   Currently, a single DataChannel (`'file-transfer'`) handles chat messages, file offers, JSON control signals, and raw binary chunks. Binary chunks are distinguished from control packets via `if (e.data instanceof ArrayBuffer)`. While functional, separating control signaling and binary data onto dedicated DataChannels (`control-channel` and `data-stream`) prevents deserialization overhead and edge-case collisions.
2. **Lack of Chunk Checksums:**
   While SCTP guarantees packet integrity over the wire, corrupted disk writes or silent browser storage errors are not verified via SHA-256 or BLAKE3 hashing. Adding an end-of-transfer hash comparison would provide end-to-end data integrity verification.

---

### 4.3 Native Desktop Engine: Tauri v2 & Iroh (`frontend/src-tauri`)

The desktop application uses Tauri v2 to pair the React UI with a native Rust backend running the Iroh QUIC engine.

#### Key Modules
* [`lib.rs`](file:///d:/proj/OxiDrop/frontend/src-tauri/src/lib.rs):
  - Defines `IrohState` managed inside Tauri state.
  - Configures the Iroh 1.0 endpoint with preset `n0` discovery and custom ALPN `b"oxidrop/file/1.0"`.
  - Spawns background connection acceptors and bidirectional QUIC streams.
  - Emits real-time Tauri events (`iroh-progress`, `iroh-log`, `iroh-telemetry`) to the webview frontend.
  - Native folder and file picker dialog invocations (`pick_file_dialog`, `pick_folder_dialog`).

#### Architectural Strengths
1. **Direct Memory Efficiency:**
   In [`lib.rs:120-132`](file:///d:/proj/OxiDrop/frontend/src-tauri/src/lib.rs#L120-L132), file streaming reads 64KB blocks directly from the native filesystem into the QUIC stream (`send_stream.write_all`), completely bypassing JavaScript webview serialization overhead.
2. **Rich Telemetry Bridge:**
   The backend continuously measures round-trip time, active transport mode (QUIC direct vs. DERP relay), and transfer rate, piping structured payloads to the React UI via `window.emit("iroh-telemetry", ...)`.

---

### 4.4 React Native Mobile Client (`mobile`)

The mobile client brings OxiDrop to iOS and Android devices using Expo and React Native WebRTC.

#### Key Modules
* [`useOxiDropMobile.js`](file:///d:/proj/OxiDrop/mobile/src/hooks/useOxiDropMobile.js): WebRTC implementation customized for mobile runtimes:
  - 48KB chunk sizing (`CHUNK_SIZE = 48 * 1024`), optimized as a multiple of 3 for clean Base64 encoding across the React Native JavaScript-to-Native bridge.
  - `AppState` listener for handling backgrounding and screen locks.
  - Direct file writing via `expo-file-system/legacy`.
  - Batch file transfer support.
* [`useIrohMobile.js`](file:///d:/proj/OxiDrop/mobile/src/hooks/useIrohMobile.js): Interface to the native Kotlin Android Iroh module, supporting mobile QUIC transfers.

#### Mobile-Specific Optimizations
* **Bridge Preservation:** React Native bridges can experience serialization lag when passing massive binary payloads. The 48KB chunking strategy combined with conservative backpressure watermarks (1MB low, 4MB high) prevents the mobile UI thread from dropping frames during active transfers.

---

### 4.5 Rust CLI Daemon (`daemon`)

A headless, high-performance CLI client designed for server-to-server transfers and developer workflows.

#### Key Modules
* [`main.rs`](file:///d:/proj/OxiDrop/daemon/src/main.rs): CLI entry point supporting `daemon send <FILE_PATH>` and `daemon receive <FILE_ID> <OUT_PATH>`.
* [`transfer.rs`](file:///d:/proj/OxiDrop/daemon/src/transfer.rs): Stream-based chunking engine with resumability support.
* [`webrtc_utils.rs`](file:///d:/proj/OxiDrop/daemon/src/webrtc_utils.rs): Headless WebRTC API and peer connection setup using `webrtc-rs`.

---

## 5. Code Reading Tips & Guided Onboarding for Developers

### 5.1 Step-by-Step Code Navigation Roadmap

For an engineer or architect new to the OxiDrop repository, follow this structured reading sequence:

```
Step 1: Protocol Foundations
  └─ Read README.md & P2P_FileSharing_SystemDesign.md
       (Grasp the dual-plane separation: Signaling vs. Data Plane)

Step 2: The Signaling Server (Control Plane)
  ├─ signaling-server/src/models/Room.js      (Understand the 6-char room model & TTL)
  ├─ signaling-server/src/routes.js           (Inspect /api/rooms & /api/webrtc/ice-servers)
  └─ signaling-server/src/socket.js           (Trace create_room, join_room, offer, answer, ice)

Step 3: Web Frontend & WebRTC Engine (Data Plane)
  ├─ frontend/src/hooks/useOxiDrop.js         (Trace initiateWebRTC, ICE queueing, DataChannel setup)
  ├─ frontend/src/utils/opfsStorage.js        (Inspect OPFS temp file writer & sweeping)
  └─ frontend/src/hooks/useFileTransfer.js    (Trace 1MB batch read, 64KB chunks, backpressure loop)

Step 4: Native Runtimes (Desktop & Mobile)
  ├─ frontend/src-tauri/src/lib.rs            (Trace Iroh QUIC endpoint binding & streaming)
  └─ mobile/src/hooks/useOxiDropMobile.js     (Review mobile WebRTC bridge adaptation)
```

---

### 5.2 Mental Models for Understanding WebRTC, Trickle ICE & SCTP

To comfortably navigate the codebase, keep these three mental models in mind:

1. **The WebRTC Handshake is an Offer/Answer Contract:**
   - Think of an SDP (Session Description Protocol) string as a hardware and capability contract listing codecs, encryption ciphers, and network options.
   - The **Host** initiates by creating an Offer. The **Guest** replies with an Answer.
   - Neither side can send file data until both `localDescription` and `remoteDescription` are set.

2. **Trickle ICE is Asynchronous Route Discovery:**
   - Rather than waiting for STUN servers to discover all possible IP addresses before sending the Offer, **Trickle ICE** streams candidate IP addresses one by one as they are discovered.
   - *Crucial Rule:* If candidate packets arrive before the SDP offer is processed, they **must be queued**; otherwise, the WebRTC engine will drop them. (See [`useOxiDrop.js:680-687`](file:///d:/proj/OxiDrop/frontend/src/hooks/useOxiDrop.js#L680-L687)).

3. **SCTP DataChannels are In-Flight Memory Buffers:**
   - When calling `dc.send(chunk)`, data is not immediately on the wire; it enters an internal SCTP queue.
   - You must observe `dc.bufferedAmount` to prevent buffer overflows. Think of it like a funnel: pour data in until it reaches the 8MB line, wait for it to drain to 2MB, then pour again.

---

### 5.3 Step-by-Step Anatomy of a Single Transfer Lifecycle (23 Micro-Steps)

Follow this step-by-step trace to see how a complete transfer executes across the system:

```
[Phase A: Room Setup]
 1. Host loads UI -> useOxiDrop creates unique ephemeral userId: "web-xxxxxx".
 2. Host clicks "Create Room" -> sends WS packet { type: "create_room", data: { userId } }.
 3. Server generates 6-char hex roomCode (crypto.randomBytes(3)), inserts into MongoDB.
 4. Server emits { type: "room_created", data: { roomCode } } to Host.
 5. Host renders QR Code containing the roomCode.

[Phase B: Device Pairing]
 6. Guest enters roomCode or scans QR -> sends WS packet { type: "join_room", data: { roomCode, userId } }.
 7. Server atomically updates MongoDB Room: { roomCode, guestId: null } -> { guestId: cleanUserId }.
 8. Server notifies both peers: emits { type: "peer_joined" } to Host and Guest.

[Phase C: WebRTC Negotiation]
 9. Host detects peer_joined as Host -> calls initiateWebRTC().
10. Host creates RTCPeerConnection, creates DataChannel("file-transfer"), generates SDP Offer.
11. Host sends SDP Offer via WS -> Server relays to Guest.
12. Guest receives offer -> sets remoteDescription, generates SDP Answer.
13. Guest sends SDP Answer via WS -> Server relays to Host -> Host sets remoteDescription.
14. Both peers gather and trickle ICE candidates over WS, resolving queued candidates.
15. NAT traversal completes (IPv6 direct UDP or STUN/TURN fallback) -> DataChannel triggers onopen.

[Phase D: File Handshake]
16. Host selects file -> sends JSON { type: "file_offer", name, size } over DataChannel.
17. Guest receives offer -> triggers setupReceiverStorage(name).
    - Checks showSaveFilePicker -> if available, opens native save handle.
    - If unavailable, opens sandboxed OPFS writable stream.
    - If unavailable, initializes in-memory buffer array.
18. Guest sends JSON { type: "file_accept" } over DataChannel.

[Phase E: Pipelined Streaming]
19. Host receives file_accept -> launches startFileStreaming(dc).
20. Host reads 1MB slice from disk, partitions into 64KB chunks, and pushes to DataChannel.
21. If dc.bufferedAmount > 8MB -> Host yields execution until dc.onbufferedamountlow (<= 2MB).
22. Guest receives chunks -> buffers into 2MB chunks -> writes to disk stream in ordered Promise queue.

[Phase F: Finalization]
23. Host transmits all bytes -> sends JSON { type: "file_complete" }.
    - Guest flushes remaining buffer, closes file handle, and triggers download completion notification.
    - Both peers reset file transfer state; DataChannel remains open for subsequent transfers.
```

---

### 5.4 Developer Debugging Toolkit & Telemetry Monitoring

OxiDrop provides built-in debugging panels and tools for monitoring and diagnosing connection health:

```
┌─────────────────────────────────────────────────────────────────────────────┐
│                      OxiDrop Built-in Debugging Suite                       │
├───────────────────────┬─────────────────────────────────────────────────────┤
│ Tool                  │ Purpose & Diagnostic Capability                     │
├───────────────────────┼─────────────────────────────────────────────────────┤
│ Developer Console     │ Embedded real-time log drawer (DeveloperConsole.jsx)│
│                       │ Filters logs by system, signaling, webrtc, and ice.  │
├───────────────────────┼─────────────────────────────────────────────────────┤
│ Telemetry Panel       │ Real-time network statistics (TelemetryPanel.jsx)   │
│                       │ Displays RTT (latency), local/remote candidate types│
│                       │ (host/srflx/relay), connection type, bytes in/out.  │
├───────────────────────┼─────────────────────────────────────────────────────┤
│ P2P Simulator         │ Visual interactive demonstration (P2PSimulator.jsx) │
│                       │ Demonstrates packet chunking, STUN routing, and     │
│                       │ backpressure flow control visually.                 │
├───────────────────────┼─────────────────────────────────────────────────────┤
│ Chrome Internals      │ Navigate to chrome://webrtc-internals to inspect    │
│                       │ raw SDP offers, ICE candidate pairs, and graphs.    │
└───────────────────────┴─────────────────────────────────────────────────────┘
```

---

## 6. Production Readiness, Trade-offs & Strategic Roadmap

### 6.1 Architectural Trade-off Summary

| Design Choice | Benefit Realized | Cost / Trade-off Incurred |
| :--- | :--- | :--- |
| **Room-Based Pairing** | Instant setup, zero sender approval lag, multi-file support | Requires both peers to be online simultaneously |
| **Direct P2P DataChannels** | Zero cloud storage cost, high transfer speed, DTLS privacy | Subject to symmetric NAT firewalls (requires TURN fallback) |
| **Dual-Stack IPv6 STUN** | Bypasses mobile CGNAT without paid relay bandwidth | Only functions on IPv6-enabled cellular connections |
| **3-Tier Storage (FSA/OPFS)** | Streams 100GB+ files without memory exhaustion | OPFS requires browser export step on mobile browsers |
| **Dual-Engine (WebRTC+Iroh)** | Combines web reach with native QUIC performance | Requires maintaining two transport engines across codebases |

---

### 6.2 Gap Analysis & Bottlenecks

1. **Signaling Server Horizontal Scaling:**
   The signaling server's active WebSocket registry is currently stored in local process memory (`clients = new Map()`). Deploying across multiple server instances requires a **Redis Pub/Sub** layer to relay SDP and ICE packets between nodes.
2. **Transfer Resumability across Browser Restarts:**
   While the standalone Rust daemon supports resuming interrupted transfers from byte offsets, the browser client currently restarts from 0% if the tab closes or connection fails permanently.
3. **End-to-End Cryptographic Checksum:**
   Adding an end-to-end file hash (e.g., BLAKE3 computed via WebAssembly) validated upon `file_complete` would provide cryptographic data integrity verification.

---

### 6.3 Recommended Next Steps

```
Phase 1: Resilience & Integrity
 ├── Implement Wasm-based BLAKE3 chunk hashing for automatic end-of-transfer validation.
 └── Split single DataChannel into dedicated control-channel and binary-data-channel.

Phase 2: Scale & Production Infrastructure
 ├── Migrate signaling server client map to Redis Pub/Sub to support horizontal clustering.
 └── Add multi-region TURN server fallback with health-checking and automatic failover.

Phase 3: Resumability & Folder Transfers
 ├── Implement chunk bitmap tracking in IndexedDB to support transfer resumption.
 └── Add tar/zip streaming to support multi-file directory and folder bundle transfers.
```

---

*Documentation compiled for the OxiDrop Open-Source Project.*
