import mqtt from 'mqtt';

/**
 * DOLCE Jam Service (Spotify Jam-style Real-Time Co-Listening Engine)
 * Synchronizes playback, queue, and seeking across multiple devices in real-time over WebSocket MQTT.
 * Uses per-session instanceIds to avoid stale sequence drops across reloads/rejoins or multi-tab testing,
 * QoS 1 for control commands, and lightweight self-healing heartbeats.
 */

const PRIMARY_BROKER = 'wss://broker.emqx.io:8084/mqtt';
const CRITICAL_TYPES = new Set([
  'JOIN',
  'LEAVE',
  'SYNC_FULL_STATE',
  'PARTICIPANTS_UPDATE',
  'PLAY',
  'PAUSE',
  'SEEK',
  'TRACK_CHANGE',
  'QUEUE_UPDATE',
  'CONTROL_SETTING',
  'USER_UPDATE',
]);

function randomTag(len = 6) {
  return Math.random().toString(36).substring(2, 2 + len);
}

function compactTrack(track) {
  if (!track || !track.id) return null;
  return {
    id: track.id,
    title: track.title || '',
    artistName: track.artistName || '',
    artworkUrl: track.artworkUrl || '',
    duration: track.duration || '3:30',
    ...(track.durationMs ? { durationMs: track.durationMs } : {}),
  };
}

function compactQueue(queue) {
  if (!Array.isArray(queue)) return [];
  return queue.slice(0, 50).map(compactTrack).filter(Boolean);
}

class JamService {
  constructor() {
    this.client = null;
    this.roomCode = null;
    this.role = null; // 'host' | 'guest'
    this.deviceId = this.getOrCreateDeviceId();
    // Unique per page load / session so reloading or testing in 2 tabs never collides or drops seq=1
    this.instanceId = `${this.deviceId}_${randomTag(6)}`;
    this.userName = this.getOrCreateUserName();
    this.participants = [];
    this.allowGuestControl = true;
    this.heartbeatTimer = null;
    this.heartbeatStateGetter = null;
    this.lastHeartbeatSample = null;
    this.isConnecting = false;
    this.isConnected = false;
    this.messageSeq = 0;
    this.lastProcessedSeqBySender = new Map();
    this.lastStateChangeAt = 0;

    // Callbacks
    this.onStateChangeCallback = null;
    this.onSyncCommandCallback = null;

    this.bindNetworkWakeListeners();
  }

  bindNetworkWakeListeners() {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    const ensureConnected = () => {
      if (!this.roomCode || this.isConnected || !this.client) return;
      try {
        console.log('🔄 [JamService] Network/tab resumed — reconnecting Jam socket');
        this.client.reconnect();
      } catch (_) {}
    };
    window.addEventListener('online', ensureConnected);
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) ensureConnected();
    });
  }

  saveSession(code, role) {
    if (typeof localStorage === 'undefined') return;
    try {
      localStorage.setItem('DOLCE_JAM_PERSISTED_SESSION', JSON.stringify({
        code,
        role,
        userName: this.userName,
        isHost: role === 'host',
        savedAt: Date.now(),
      }));
    } catch (_) {}
  }

  clearSession() {
    if (typeof localStorage === 'undefined') return;
    try {
      localStorage.removeItem('DOLCE_JAM_PERSISTED_SESSION');
    } catch (_) {}
  }

  getSavedSession() {
    if (typeof localStorage === 'undefined') return null;
    try {
      const raw = localStorage.getItem('DOLCE_JAM_PERSISTED_SESSION');
      return raw ? JSON.parse(raw) : null;
    } catch (_) {
      return null;
    }
  }

  autoRestoreSession(getStateCallback) {
    const saved = this.getSavedSession();
    if (!saved || !saved.code) return;

    console.log(`🛸 [JamService] Auto-restoring persistent Jam session: ${saved.code} (${saved.role})`);
    this.roomCode = saved.code;
    this.role = saved.role;
    this.instanceId = `${this.deviceId}_${randomTag(6)}`;
    this.messageSeq = 0;
    this.lastProcessedSeqBySender.clear();
    this.heartbeatStateGetter = typeof getStateCallback === 'function' ? getStateCallback : null;
    this.participants = [{
      deviceId: this.deviceId,
      name: saved.isHost ? `${this.userName} (Host)` : this.userName,
      role: saved.role,
      isHost: saved.isHost,
      isMe: true,
      joinedAt: saved.savedAt || Date.now(),
    }];

    this.connectClient(saved.code, () => {
      if (saved.role === 'host') {
        this.startHostHeartbeat(getStateCallback);
      }
      // Note: connectClient's on('connect') already announces JOIN for guests and SYNC_FULL_STATE for hosts
    });
  }

  getOrCreateDeviceId() {
    if (typeof localStorage === 'undefined') {
      return `dev_${randomTag(7)}`;
    }
    let id = localStorage.getItem('DOLCE_JAM_DEVICE_ID');
    if (!id) {
      id = `dev_${randomTag(7)}`;
      localStorage.setItem('DOLCE_JAM_DEVICE_ID', id);
    }
    return id;
  }

  getOrCreateUserName() {
    if (typeof localStorage === 'undefined') {
      return 'Listener';
    }
    let name = localStorage.getItem('DOLCE_JAM_USER_NAME');
    if (!name) {
      const adjectives = ['Cool', 'Swift', 'Chill', 'Vibe', 'Sonic', 'Audio', 'Cosmic'];
      const nouns = ['Rider', 'Buddy', 'Friend', 'Racer', 'Beats', 'Traveler'];
      name = `${adjectives[Math.floor(Math.random() * adjectives.length)]} ${nouns[Math.floor(Math.random() * nouns.length)]}`;
      localStorage.setItem('DOLCE_JAM_USER_NAME', name);
    }
    return name;
  }

  setUserName(newName) {
    if (!newName || !newName.trim()) return;
    this.userName = newName.trim();
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem('DOLCE_JAM_USER_NAME', this.userName);
    }
    this.participants = this.participants.map((p) =>
      p.deviceId === this.deviceId
        ? { ...p, name: this.role === 'host' ? `${this.userName} (Host)` : this.userName }
        : p
    );
    if (this.isConnected && this.roomCode) {
      this.publishMessage({
        type: 'USER_UPDATE',
        deviceId: this.deviceId,
        name: this.userName,
        role: this.role,
      });
    }
    this.notifyState();
  }

  getTopic(code) {
    return `dolce/jam/v1/${code.toUpperCase()}`;
  }

  normalizeParticipants(list) {
    if (!Array.isArray(list)) return this.participants;
    const byKey = new Map();
    for (const p of list) {
      if (!p) continue;
      // Key by instanceId if present (supports 2 tabs on same browser), else deviceId
      const key = p.instanceId || p.deviceId;
      if (!key) continue;
      byKey.set(key, {
        ...p,
        isHost: Boolean(p.isHost || p.role === 'host'),
        isMe: p.instanceId ? p.instanceId === this.instanceId : p.deviceId === this.deviceId,
      });
    }
    // Always keep ourselves present
    if (!byKey.has(this.instanceId) && !byKey.has(this.deviceId)) {
      byKey.set(this.instanceId, {
        deviceId: this.deviceId,
        instanceId: this.instanceId,
        name: this.role === 'host' ? `${this.userName} (Host)` : this.userName,
        role: this.role,
        isHost: this.role === 'host',
        isMe: true,
        joinedAt: Date.now(),
      });
    }
    return Array.from(byKey.values());
  }

  getLivePlaybackSnapshot() {
    const state = (typeof this.heartbeatStateGetter === 'function' ? this.heartbeatStateGetter() : null)
      || (this.onSyncCommandCallback ? this.onSyncCommandCallback('GET_CURRENT_STATE') : null)
      || {};

    let currentPos = 0;
    let engineIsPlaying = Boolean(state.isPlaying);
    if (typeof window !== 'undefined' && window.audioEngine) {
      if (typeof window.audioEngine.getCurrentTime === 'function') {
        const enginePos = window.audioEngine.getCurrentTime();
        if (typeof enginePos === 'number' && enginePos > 0) {
          currentPos = enginePos;
        }
      }
      if (typeof window.audioEngine.getIsPlaying === 'function') {
        engineIsPlaying = Boolean(window.audioEngine.getIsPlaying());
      }
    }
    if (!currentPos && state.currentTime) {
      currentPos = state.currentTime;
    }

    return {
      currentTrack: compactTrack(state.currentTrack),
      isPlaying: engineIsPlaying,
      currentTime: currentPos || 0,
      queue: compactQueue(state.queue),
    };
  }

  /**
   * Connect to MQTT Broker
   * All devices connect to the unified global broker to prevent split-brain partition
   */
  connectClient(roomCode, onConnectSuccess, onError) {
    if (this.client) {
      try { this.client.end(true); } catch (_) {}
      this.client = null;
    }

    console.log(`🛸 [JamService] Connecting to unified broker: ${PRIMARY_BROKER} for room ${roomCode} (instance=${this.instanceId})`);

    this.isConnecting = true;
    this.notifyState();

    let settled = false;

    try {
      this.client = mqtt.connect(PRIMARY_BROKER, {
        clientId: `dolce_${this.instanceId}`,
        clean: true,
        connectTimeout: 10000,
        reconnectPeriod: 2000,
        keepalive: 25,
      });

      this.client.on('connect', () => {
        console.log(`✅ [JamService] Connected/Reconnected to room ${roomCode}`);
        this.isConnected = true;
        this.isConnecting = false;

        const topic = this.getTopic(roomCode);
        this.client.subscribe(topic, { qos: 1 }, (err) => {
          if (err) {
            console.error('Failed to subscribe:', err);
            if (!settled && onError) {
              settled = true;
              onError(err);
            }
            return;
          }

          if (!settled && onConnectSuccess) {
            settled = true;
            onConnectSuccess();
          }

          // Reconnection/join state synchronization
          if (this.role === 'guest') {
            this.publishMessage({
              type: 'JOIN',
              deviceId: this.deviceId,
              instanceId: this.instanceId,
              name: this.userName,
              timestamp: Date.now(),
            });
          } else if (this.role === 'host') {
            const snap = this.getLivePlaybackSnapshot();
            this.publishMessage({
              type: 'SYNC_FULL_STATE',
              currentTrack: snap.currentTrack,
              isPlaying: snap.isPlaying,
              currentTime: snap.currentTime,
              queue: snap.queue,
              allowGuestControl: this.allowGuestControl,
              participants: this.participants,
              stateVersion: this.lastStateChangeAt || Date.now(),
            });
          }
        });
        this.notifyState();
      });

      this.client.on('message', (topic, rawMessage) => {
        try {
          const msg = JSON.parse(rawMessage.toString());
          this.handleIncomingMessage(msg);
        } catch (e) {
          console.warn('Jam invalid message:', e);
        }
      });

      this.client.on('error', (err) => {
        console.warn('Jam MQTT Error:', err);
        this.isConnecting = false;
        this.notifyState();
        if (!settled && onError) {
          settled = true;
          onError(err);
        }
      });

      this.client.on('offline', () => {
        this.isConnected = false;
        this.notifyState();
      });

      this.client.on('close', () => {
        this.isConnected = false;
        this.notifyState();
      });
    } catch (err) {
      this.isConnecting = false;
      this.notifyState();
      if (!settled && onError) {
        settled = true;
        onError(err);
      }
    }
  }

  /**
   * Start a new Jam Session as Host
   */
  createSession(getStateCallback) {
    return new Promise((resolve, reject) => {
      const chars = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
      let code = '';
      for (let i = 0; i < 4; i++) {
        code += chars.charAt(Math.floor(Math.random() * chars.length));
      }

      this.roomCode = code;
      this.role = 'host';
      this.instanceId = `${this.deviceId}_${randomTag(6)}`;
      this.messageSeq = 0;
      this.lastProcessedSeqBySender.clear();
      this.lastStateChangeAt = Date.now();
      this.heartbeatStateGetter = typeof getStateCallback === 'function' ? getStateCallback : null;
      this.participants = [{
        deviceId: this.deviceId,
        instanceId: this.instanceId,
        name: `${this.userName} (Host)`,
        role: 'host',
        isHost: true,
        isMe: true,
        joinedAt: Date.now(),
      }];

      this.saveSession(code, 'host');

      this.connectClient(
        code,
        () => {
          this.startHostHeartbeat(getStateCallback);
          resolve({ code, role: 'host' });
        },
        (err) => {
          reject(err);
        }
      );
    });
  }

  /**
   * Join an existing Jam Session as Guest
   */
  joinSession(code) {
    return new Promise((resolve, reject) => {
      if (!code || !code.trim()) {
        reject(new Error('Invalid Jam Code'));
        return;
      }

      const normalizedCode = code.trim().toUpperCase();
      this.roomCode = normalizedCode;
      this.role = 'guest';
      this.instanceId = `${this.deviceId}_${randomTag(6)}`;
      this.messageSeq = 0;
      this.lastProcessedSeqBySender.clear();
      this.heartbeatStateGetter = null;
      this.stopHostHeartbeat();
      this.participants = [{
        deviceId: this.deviceId,
        instanceId: this.instanceId,
        name: this.userName,
        role: 'guest',
        isHost: false,
        isMe: true,
        joinedAt: Date.now(),
      }];

      this.saveSession(normalizedCode, 'guest');

      this.connectClient(
        normalizedCode,
        () => {
          // JOIN is sent automatically inside connectClient's subscribe callback
          resolve({ code: normalizedCode, role: 'guest' });
        },
        (err) => {
          reject(err);
        }
      );
    });
  }

  /**
   * Leave Jam Session
   */
  leaveSession() {
    this.clearSession();
    this.stopHostHeartbeat();

    const clientToClose = this.client;
    const topicToLeave = this.roomCode ? this.getTopic(this.roomCode) : null;
    const shouldAnnounceLeave = Boolean(clientToClose && this.isConnected && topicToLeave);
    const leavePayload = shouldAnnounceLeave
      ? JSON.stringify({
          type: 'LEAVE',
          deviceId: this.deviceId,
          instanceId: this.instanceId,
          isHost: this.role === 'host',
          name: this.userName,
          seq: ++this.messageSeq,
          senderId: this.instanceId,
          senderName: this.userName,
          sentAt: Date.now(),
        })
      : null;

    this.client = null;
    this.roomCode = null;
    this.role = null;
    this.participants = [];
    this.heartbeatStateGetter = null;
    this.lastHeartbeatSample = null;
    this.isConnected = false;
    this.isConnecting = false;
    this.messageSeq = 0;
    this.lastProcessedSeqBySender.clear();
    this.lastStateChangeAt = 0;
    this.notifyState();

    if (clientToClose) {
      if (shouldAnnounceLeave && leavePayload) {
        let closed = false;
        const closeClient = () => {
          if (closed) return;
          closed = true;
          try { clientToClose.end(true); } catch (_) {}
        };
        const safetyTimer = setTimeout(closeClient, 400);
        try {
          clientToClose.publish(topicToLeave, leavePayload, { qos: 1 }, () => {
            clearTimeout(safetyTimer);
            setTimeout(closeClient, 50);
          });
        } catch (_) {
          clearTimeout(safetyTimer);
          closeClient();
        }
      } else {
        try { clientToClose.end(true); } catch (_) {}
      }
    }
  }

  publishMessage(msg) {
    if (!this.client || !this.isConnected || !this.roomCode) return;
    const topic = this.getTopic(this.roomCode);
    this.messageSeq++;
    const enriched = {
      ...msg,
      seq: this.messageSeq,
      senderId: this.instanceId,
      deviceId: msg.deviceId || this.deviceId,
      senderName: this.userName,
      sentAt: Date.now(),
    };
    const qos = CRITICAL_TYPES.has(msg.type) ? 1 : 0;
    try {
      this.client.publish(topic, JSON.stringify(enriched), { qos });
    } catch (e) {
      console.warn('Jam publish error:', e);
    }
  }

  startHostHeartbeat(getStateCallback) {
    if (typeof getStateCallback === 'function') {
      this.heartbeatStateGetter = getStateCallback;
    }
    this.lastHeartbeatSample = null;
    this.stopHostHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      if (this.role !== 'host' || !this.isConnected) return;
      // Don't spam heartbeats when alone in the room
      if (this.participants.length <= 1) return;

      const snap = this.getLivePlaybackSnapshot();
      const now = Date.now();
      const trackId = snap.currentTrack?.id || null;

      // Detect if host's clock is stalled/buffering while reporting isPlaying=true
      let isTimeStalled = false;
      if (snap.isPlaying && trackId && this.lastHeartbeatSample && this.lastHeartbeatSample.trackId === trackId && this.lastHeartbeatSample.isPlaying) {
        const elapsed = (now - this.lastHeartbeatSample.at) / 1000;
        const advanced = snap.currentTime - this.lastHeartbeatSample.time;
        if (elapsed >= 2.0 && advanced < 0.5) {
          isTimeStalled = true;
        }
      }
      this.lastHeartbeatSample = {
        trackId,
        isPlaying: snap.isPlaying,
        time: snap.currentTime,
        at: now,
      };

      this.publishMessage({
        type: 'HEARTBEAT',
        role: 'host',
        trackId,
        currentTrack: snap.currentTrack,
        isPlaying: snap.isPlaying,
        currentTime: snap.currentTime,
        isTimeStalled,
        stateVersion: this.lastStateChangeAt,
        participants: this.participants,
      });
    }, 3500);
  }

  stopHostHeartbeat() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  /**
   * Process incoming Jam messages
   */
  handleIncomingMessage(msg) {
    if (!msg || !msg.type) return;

    // Discard ONLY messages from THIS exact loaded instance (allows 2 browser tabs to sync cleanly!)
    if (msg.senderId === this.instanceId) return;

    // Per-instance monotonic sequencing: safe across reloads, restarts, and rejoins
    if (msg.senderId && msg.seq) {
      const lastSeq = this.lastProcessedSeqBySender.get(msg.senderId) || 0;
      if (msg.seq <= lastSeq) {
        return;
      }
      this.lastProcessedSeqBySender.set(msg.senderId, msg.seq);
    }

    switch (msg.type) {
      case 'JOIN': {
        const joinInstance = msg.instanceId || msg.senderId;
        const existingIdx = this.participants.findIndex(
          (p) => (p.instanceId || p.deviceId) === joinInstance
        );
        const entry = {
          deviceId: msg.deviceId,
          instanceId: joinInstance,
          name: msg.name || 'Friend',
          role: 'guest',
          isHost: false,
          isMe: false,
          joinedAt: Date.now(),
        };
        if (existingIdx >= 0) {
          this.participants = this.participants.map((p, i) => (i === existingIdx ? { ...p, ...entry } : p));
        } else {
          this.participants = [...this.participants, entry];
        }
        this.notifyState();

        // Host replies with full state targeted to this joining instance + updated roster to everyone
        if (this.role === 'host' && this.onSyncCommandCallback) {
          const snap = this.getLivePlaybackSnapshot();
          this.publishMessage({
            type: 'SYNC_FULL_STATE',
            targetInstanceId: joinInstance,
            targetDeviceId: msg.deviceId,
            currentTrack: snap.currentTrack,
            isPlaying: snap.isPlaying,
            currentTime: snap.currentTime,
            queue: snap.queue,
            allowGuestControl: this.allowGuestControl,
            participants: this.participants,
            stateVersion: this.lastStateChangeAt || Date.now(),
          });

          this.publishMessage({
            type: 'PARTICIPANTS_UPDATE',
            participants: this.participants,
          });
        }
        break;
      }

      case 'PARTICIPANTS_UPDATE': {
        if (msg.participants && Array.isArray(msg.participants)) {
          this.participants = this.normalizeParticipants(msg.participants);
          this.notifyState();
        }
        break;
      }

      case 'SYNC_FULL_STATE': {
        if (msg.allowGuestControl !== undefined) {
          this.allowGuestControl = msg.allowGuestControl;
        }

        if (msg.participants && Array.isArray(msg.participants)) {
          this.participants = this.normalizeParticipants(msg.participants);
          this.notifyState();
        }

        // Ignore full state snapshots targeted strictly to another newly joining instance
        if (msg.targetInstanceId && msg.targetInstanceId !== this.instanceId) {
          return;
        }
        if (!msg.targetInstanceId && msg.targetDeviceId && msg.targetDeviceId !== this.deviceId) {
          return;
        }

        if (msg.stateVersion) {
          this.lastStateChangeAt = Math.max(this.lastStateChangeAt, msg.stateVersion);
        }

        if (this.onSyncCommandCallback) {
          this.onSyncCommandCallback('APPLY_SYNC_STATE', msg);
        }
        this.notifyState();
        break;
      }

      case 'HEARTBEAT': {
        // Ignore stray heartbeats from non-host clients (prevents split-brain seek loops)
        if (msg.role && msg.role !== 'host') return;

        if (msg.participants && Array.isArray(msg.participants)) {
          const normalized = this.normalizeParticipants(msg.participants);
          if (normalized.length !== this.participants.length) {
            this.participants = normalized;
            this.notifyState();
          }
        }

        if (this.role === 'guest' && this.onSyncCommandCallback) {
          this.onSyncCommandCallback('APPLY_HEARTBEAT', msg);
        }
        break;
      }

      case 'PLAY': {
        if (msg.sentAt) this.lastStateChangeAt = Math.max(this.lastStateChangeAt, msg.sentAt);
        if (this.onSyncCommandCallback) {
          this.onSyncCommandCallback('REMOTE_PLAY', msg);
        }
        break;
      }

      case 'PAUSE': {
        if (msg.sentAt) this.lastStateChangeAt = Math.max(this.lastStateChangeAt, msg.sentAt);
        if (this.onSyncCommandCallback) {
          this.onSyncCommandCallback('REMOTE_PAUSE', msg);
        }
        break;
      }

      case 'SEEK': {
        if (msg.sentAt) this.lastStateChangeAt = Math.max(this.lastStateChangeAt, msg.sentAt);
        if (this.onSyncCommandCallback) {
          this.onSyncCommandCallback('REMOTE_SEEK', msg);
        }
        break;
      }

      case 'TRACK_CHANGE': {
        if (msg.sentAt) this.lastStateChangeAt = Math.max(this.lastStateChangeAt, msg.sentAt);
        if (this.onSyncCommandCallback) {
          this.onSyncCommandCallback('REMOTE_TRACK_CHANGE', msg);
        }
        break;
      }

      case 'QUEUE_UPDATE': {
        if (this.onSyncCommandCallback) {
          this.onSyncCommandCallback('REMOTE_QUEUE_UPDATE', msg);
        }
        break;
      }

      case 'LEAVE': {
        const leaveKey = msg.instanceId || msg.senderId || msg.deviceId;
        this.participants = this.participants.filter((p) => {
          if (msg.instanceId && p.instanceId) return p.instanceId !== msg.instanceId;
          return (p.instanceId || p.deviceId) !== leaveKey;
        });
        this.notifyState();
        if (this.role === 'host') {
          this.publishMessage({
            type: 'PARTICIPANTS_UPDATE',
            participants: this.participants,
          });
        }
        break;
      }

      case 'USER_UPDATE': {
        const targetKey = msg.senderId || msg.deviceId;
        this.participants = this.participants.map((p) => {
          if ((p.instanceId || p.deviceId) === targetKey || p.deviceId === msg.deviceId) {
            return { ...p, name: msg.name };
          }
          return p;
        });
        this.notifyState();
        break;
      }

      case 'CONTROL_SETTING': {
        if (msg.allowGuestControl !== undefined) {
          this.allowGuestControl = msg.allowGuestControl;
          this.notifyState();
        }
        break;
      }

      default:
        break;
    }
  }

  // Outbound action triggers (invoked by user actions in player store)
  broadcastPlay(currentTime, track) {
    this.lastStateChangeAt = Date.now();
    const trackObj = typeof track === 'object' ? compactTrack(track) : null;
    const trackId = trackObj ? trackObj.id : (typeof track === 'string' ? track : null);
    this.publishMessage({
      type: 'PLAY',
      trackId: trackId || null,
      track: trackObj,
      currentTime: currentTime || 0,
      stateVersion: this.lastStateChangeAt,
    });
  }

  broadcastPause(currentTime, track) {
    this.lastStateChangeAt = Date.now();
    const trackObj = typeof track === 'object' ? compactTrack(track) : null;
    const trackId = trackObj ? trackObj.id : (typeof track === 'string' ? track : null);
    this.publishMessage({
      type: 'PAUSE',
      trackId: trackId || null,
      track: trackObj,
      currentTime: currentTime || 0,
      stateVersion: this.lastStateChangeAt,
    });
  }

  broadcastSeek(seconds) {
    this.lastStateChangeAt = Date.now();
    this.publishMessage({
      type: 'SEEK',
      currentTime: seconds,
      stateVersion: this.lastStateChangeAt,
    });
  }

  broadcastTrackChange(track, queue, startSeconds = 0) {
    this.lastStateChangeAt = Date.now();
    this.publishMessage({
      type: 'TRACK_CHANGE',
      track: compactTrack(track),
      queue: compactQueue(queue),
      startSeconds,
      stateVersion: this.lastStateChangeAt,
    });
  }

  broadcastQueueUpdate(queue) {
    this.publishMessage({
      type: 'QUEUE_UPDATE',
      queue: compactQueue(queue),
    });
  }

  setAllowGuestControl(allowed) {
    this.allowGuestControl = allowed;
    this.publishMessage({
      type: 'CONTROL_SETTING',
      allowGuestControl: allowed,
    });
    this.notifyState();
  }

  notifyState() {
    if (this.onStateChangeCallback) {
      this.onStateChangeCallback({
        isInJam: !!this.roomCode,
        roomCode: this.roomCode,
        role: this.role,
        isHost: this.role === 'host',
        isConnected: this.isConnected,
        isConnecting: this.isConnecting,
        participants: this.participants,
        allowGuestControl: this.allowGuestControl,
        userName: this.userName,
        deviceId: this.deviceId,
      });
    }
  }
}

export const jamService = new JamService();
