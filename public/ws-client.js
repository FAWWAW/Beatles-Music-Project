/**
 * Guest-only WebSocket client for Beatles Listen Together protocol.
 * Intentionally excludes room creation and host moderation actions.
 */

const PING_INTERVAL_MS = 25_000;
const MAX_RECONNECT_ATTEMPTS = 12;
const INITIAL_RECONNECT_MS = 1_000;
const MAX_RECONNECT_MS = 30_000;
const SESSION_GRACE_MS = 10 * 60 * 1000;
const SESSION_STORAGE_KEY = "beatles_lt_guest_session";

function normalizeTrack(t) {
  if (!t) return null;
  return {
    id: String(t.id || ""),
    title: String(t.title || "Judul Tidak Diketahui"),
    artist: String(t.artist || "Artis Tidak Diketahui"),
    album: t.album || null,
    duration: Number(t.duration) > 0 ? Number(t.duration) : 180_000,
    thumbnail: t.thumbnail || null,
    suggestedBy: t.suggested_by || t.suggestedBy || null,
  };
}

function normalizeUser(u) {
  return {
    userId: String(u.user_id || u.userId || ""),
    username: String(u.username || "Pendengar"),
    isHost: Boolean(u.is_host ?? u.isHost),
    isConnected: u.is_connected !== undefined ? Boolean(u.is_connected) : true,
  };
}

function normalizeRoomState(raw) {
  if (!raw) return null;
  return {
    roomCode: String(raw.room_code || raw.roomCode || ""),
    hostId: String(raw.host_id || raw.hostId || ""),
    users: Array.isArray(raw.users) ? raw.users.map(normalizeUser) : [],
    currentTrack: normalizeTrack(raw.current_track || raw.currentTrack),
    isPlaying: Boolean(raw.is_playing ?? raw.isPlaying),
    position: Number(raw.position) || 0,
    lastUpdate: Number(raw.last_update || raw.lastUpdate) || Date.now(),
    volume: typeof raw.volume === "number" ? raw.volume : 1,
    queue: Array.isArray(raw.queue) ? raw.queue.map(normalizeTrack).filter(Boolean) : [],
  };
}

export class ListenTogetherGuestClient extends EventTarget {
  constructor(wsUrl = "wss://api.auramusic.site/ws") {
    super();
    this.wsUrl = wsUrl;
    this.ws = null;
    this.connectionState = "disconnected";
    this.joiningState = "idle"; // idle | waiting_approval
    this.roomState = null;
    this.userId = null;
    this.username = "";
    this.roomCode = "";
    this.sessionToken = null;
    this.bufferingUsers = [];
    this.pendingAction = null;
    this.pingTimer = null;
    this.reconnectTimer = null;
    this.reconnectAttempts = 0;
    this.explicitDisconnect = false;

    this.#loadSession();
  }

  setWsUrl(url) {
    if (url) this.wsUrl = url;
  }

  get isInRoom() {
    return this.roomState !== null;
  }

  getPersistedSession() {
    return this.#readStoredSession();
  }

  #readStoredSession() {
    try {
      const raw = sessionStorage.getItem(SESSION_STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (
        !parsed?.sessionToken ||
        !parsed?.roomCode ||
        Date.now() - (parsed.savedAt || 0) >= SESSION_GRACE_MS
      ) {
        sessionStorage.removeItem(SESSION_STORAGE_KEY);
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  }

  #loadSession() {
    const saved = this.#readStoredSession();
    if (saved) {
      this.sessionToken = saved.sessionToken;
      this.roomCode = saved.roomCode;
      this.userId = saved.userId || null;
      this.username = saved.username || "";
    }
  }

  #saveSession() {
    if (!this.sessionToken || !this.roomCode) return;
    try {
      sessionStorage.setItem(
        SESSION_STORAGE_KEY,
        JSON.stringify({
          sessionToken: this.sessionToken,
          roomCode: this.roomCode,
          userId: this.userId,
          username: this.username,
          savedAt: Date.now(),
        })
      );
    } catch {
      // Ignore storage errors
    }
  }

  #clearSession() {
    this.sessionToken = null;
    try {
      sessionStorage.removeItem(SESSION_STORAGE_KEY);
    } catch {
      // Ignore
    }
  }

  #emit(type, detail = {}) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }

  #emitState() {
    this.#emit("stateChange", {
      connectionState: this.connectionState,
      joiningState: this.joiningState,
      roomState: this.roomState,
      userId: this.userId,
      username: this.username,
      bufferingUsers: this.bufferingUsers,
    });
  }

  connect() {
    if (
      this.connectionState === "connected" ||
      this.connectionState === "connecting"
    ) {
      return;
    }

    this.explicitDisconnect = false;
    clearTimeout(this.reconnectTimer);
    this.connectionState = "connecting";
    this.#emitState();

    const ws = new WebSocket(this.wsUrl);
    this.ws = ws;

    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.connectionState = "connected";
      this.reconnectAttempts = 0;
      this.#startPing();
      this.#emitState();

      if (this.sessionToken && this.roomCode && !this.pendingAction) {
        this.#send("reconnect", { session_token: this.sessionToken });
      } else if (this.pendingAction) {
        const action = this.pendingAction;
        this.pendingAction = null;
        if (action.type === "join_room") {
          this.#send("join_room", {
            room_code: action.roomCode,
            username: action.username,
          });
        }
      }
    };

    ws.onmessage = async (event) => {
      if (this.ws !== ws) return;
      try {
        const text =
          event.data instanceof Blob
            ? await event.data.text()
            : typeof event.data === "string"
            ? event.data
            : new TextDecoder().decode(event.data);
        const parsed = JSON.parse(text);
        if (parsed?.type) {
          this.#handleServerMessage(parsed.type, parsed.payload ?? null);
        }
      } catch {
        // Ignore malformed packets
      }
    };

    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.#stopPing();

      if (this.explicitDisconnect) {
        this.connectionState = "disconnected";
        this.#emitState();
        this.#emit("disconnected");
        return;
      }

      const shouldReconnect =
        Boolean(this.sessionToken) ||
        Boolean(this.roomState) ||
        Boolean(this.pendingAction);

      if (shouldReconnect && this.reconnectAttempts < MAX_RECONNECT_ATTEMPTS) {
        this.reconnectAttempts += 1;
        this.connectionState = "reconnecting";
        this.#emitState();

        const base = Math.min(
          INITIAL_RECONNECT_MS * 2 ** Math.min(this.reconnectAttempts - 1, 5),
          MAX_RECONNECT_MS
        );
        const delay = base + Math.floor(base * 0.2 * Math.random());
        this.reconnectTimer = setTimeout(() => this.connect(), delay);
      } else {
        this.connectionState = "error";
        this.joiningState = "idle";
        this.#emitState();
        this.#emit("connectionError", {
          message: "Koneksi ke server terputus.",
        });
      }
    };

    ws.onerror = () => {
      // onclose handles cleanup and backoff
    };
  }

  /**
   * Join an existing room strictly as a guest.
   */
  joinRoom(roomCode, username) {
    const cleanCode = String(roomCode || "").trim().toUpperCase();
    const cleanName = String(username || "").trim();
    if (!cleanCode || !cleanName) return;

    this.#clearSession();
    this.roomState = null;
    this.userId = null;
    this.roomCode = cleanCode;
    this.username = cleanName;
    this.joiningState = "waiting_approval";
    this.bufferingUsers = [];
    this.#emitState();

    if (this.connectionState === "connected" && this.ws?.readyState === WebSocket.OPEN) {
      this.#send("join_room", { room_code: cleanCode, username: cleanName });
    } else {
      this.pendingAction = {
        type: "join_room",
        roomCode: cleanCode,
        username: cleanName,
      };
      if (
        this.connectionState === "disconnected" ||
        this.connectionState === "error"
      ) {
        this.connect();
      }
    }
  }

  leaveRoom() {
    this.explicitDisconnect = true;
    clearTimeout(this.reconnectTimer);
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.#send("leave_room");
      this.ws.close(1000, "User left room");
    }
    this.ws = null;
    this.#stopPing();
    this.#clearSession();
    this.roomState = null;
    this.userId = null;
    this.roomCode = "";
    this.joiningState = "idle";
    this.bufferingUsers = [];
    this.pendingAction = null;
    this.connectionState = "disconnected";
    this.#emitState();
    this.#emit("disconnected");
  }

  forceReconnect() {
    this.reconnectAttempts = 0;
    clearTimeout(this.reconnectTimer);
    if (this.ws) {
      const old = this.ws;
      this.ws = null;
      try {
        old.close(1000, "Manual reconnect");
      } catch {
        // Ignore
      }
    }
    this.#stopPing();
    this.connectionState = "disconnected";
    this.connect();
  }

  sendBufferReady(trackId) {
    if (!trackId || !this.isInRoom) return;
    this.#send("buffer_ready", { track_id: trackId });
  }

  requestSync() {
    if (!this.isInRoom) return;
    this.#send("request_sync");
  }

  /**
   * Request/suggest a song to the host.
   */
  suggestTrack(track) {
    if (!this.isInRoom || !track?.id) return false;
    return this.#send("suggest_track", {
      track_info: {
        id: track.id,
        title: track.title,
        artist: track.artist,
        album: track.album || null,
        duration: Number(track.duration) > 0 ? Number(track.duration) : 180_000,
        thumbnail: track.thumbnail || null,
      },
    });
  }

  #send(type, payload = null) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    try {
      const msg = payload === null ? { type } : { type, payload };
      this.ws.send(JSON.stringify(msg));
      return true;
    } catch {
      return false;
    }
  }

  #startPing() {
    this.#stopPing();
    this.pingTimer = setInterval(() => {
      this.#send("ping");
    }, PING_INTERVAL_MS);
  }

  #stopPing() {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  #handleServerMessage(type, payload) {
    switch (type) {
      case "pong":
        break;

      case "join_approved": {
        this.joiningState = "idle";
        this.userId = payload?.user_id || null;
        this.sessionToken = payload?.session_token || null;
        this.roomCode = payload?.room_code || this.roomCode;
        this.roomState = normalizeRoomState(payload?.state);
        this.#saveSession();
        this.#emitState();
        this.#emit("joinApproved", {
          roomCode: this.roomCode,
          userId: this.userId,
          state: this.roomState,
        });
        break;
      }

      case "join_rejected": {
        this.joiningState = "idle";
        this.#clearSession();
        this.#emitState();
        this.#emit("joinRejected", {
          reason: payload?.reason || "Permintaan bergabung ditolak oleh host.",
        });
        break;
      }

      case "reconnected": {
        this.joiningState = "idle";
        this.userId = payload?.user_id || this.userId;
        this.roomCode = payload?.room_code || this.roomCode;
        this.roomState = normalizeRoomState(payload?.state);
        this.reconnectAttempts = 0;
        this.#saveSession();
        this.#emitState();
        this.#emit("reconnected", {
          roomCode: this.roomCode,
          userId: this.userId,
          state: this.roomState,
        });
        break;
      }

      case "user_joined": {
        if (this.roomState && payload?.user_id) {
          const exists = this.roomState.users.some(
            (u) => u.userId === payload.user_id
          );
          if (!exists) {
            this.roomState = {
              ...this.roomState,
              users: [
                ...this.roomState.users,
                {
                  userId: payload.user_id,
                  username: payload.username || "Pendengar",
                  isHost: false,
                  isConnected: true,
                },
              ],
            };
          }
          this.#emitState();
        }
        this.#emit("userJoined", {
          userId: payload?.user_id,
          username: payload?.username,
        });
        break;
      }

      case "user_left": {
        if (this.roomState && payload?.user_id) {
          this.roomState = {
            ...this.roomState,
            users: this.roomState.users.filter(
              (u) => u.userId !== payload.user_id
            ),
          };
          this.#emitState();
        }
        this.#emit("userLeft", {
          userId: payload?.user_id,
          username: payload?.username,
        });
        break;
      }

      case "user_reconnected": {
        if (this.roomState && payload?.user_id) {
          this.roomState = {
            ...this.roomState,
            users: this.roomState.users.map((u) =>
              u.userId === payload.user_id ? { ...u, isConnected: true } : u
            ),
          };
          this.#emitState();
        }
        this.#emit("userReconnected", {
          userId: payload?.user_id,
          username: payload?.username,
        });
        break;
      }

      case "user_disconnected": {
        if (this.roomState && payload?.user_id) {
          this.roomState = {
            ...this.roomState,
            users: this.roomState.users.map((u) =>
              u.userId === payload.user_id ? { ...u, isConnected: false } : u
            ),
          };
          this.#emitState();
        }
        this.#emit("userDisconnected", {
          userId: payload?.user_id,
          username: payload?.username,
        });
        break;
      }

      case "host_changed": {
        if (this.roomState && payload?.new_host_id) {
          this.roomState = {
            ...this.roomState,
            hostId: payload.new_host_id,
            users: this.roomState.users.map((u) => ({
              ...u,
              isHost: u.userId === payload.new_host_id,
            })),
          };
          this.#emitState();
        }
        this.#emit("hostChanged", {
          newHostId: payload?.new_host_id,
          newHostName: payload?.new_host_name,
        });
        break;
      }

      case "kicked": {
        this.explicitDisconnect = true;
        this.#clearSession();
        this.roomState = null;
        this.joiningState = "idle";
        this.bufferingUsers = [];
        try {
          this.ws?.close(1000, "Kicked");
        } catch {
          // Ignore
        }
        this.ws = null;
        this.connectionState = "disconnected";
        this.#emitState();
        this.#emit("kicked", {
          reason: payload?.reason || "Anda dikeluarkan dari ruangan oleh host.",
        });
        break;
      }

      case "sync_playback": {
        if (!payload) break;
        const action = payload.action;
        const trackInfo = normalizeTrack(payload.track_info);
        const queue = Array.isArray(payload.queue)
          ? payload.queue.map(normalizeTrack).filter(Boolean)
          : null;

        if (this.roomState) {
          const next = { ...this.roomState };
          if (action === "play") {
            next.isPlaying = true;
            if (typeof payload.position === "number") next.position = payload.position;
            next.lastUpdate = payload.server_time || Date.now();
          } else if (action === "pause") {
            next.isPlaying = false;
            if (typeof payload.position === "number") next.position = payload.position;
            next.lastUpdate = Date.now();
          } else if (action === "seek") {
            if (typeof payload.position === "number") next.position = payload.position;
            next.lastUpdate = Date.now();
          } else if (action === "change_track") {
            next.currentTrack = trackInfo;
            next.isPlaying = false;
            next.position = 0;
            next.lastUpdate = Date.now();
            if (queue && queue.length > 0) {
              next.queue = queue;
            }
          } else if (action === "queue_add" && trackInfo) {
            next.queue = payload.insert_next
              ? [trackInfo, ...next.queue]
              : [...next.queue, trackInfo];
          } else if (action === "queue_remove" && payload.track_id) {
            next.queue = next.queue.filter((t) => t.id !== payload.track_id);
          } else if (action === "queue_clear") {
            next.queue = [];
          } else if (action === "sync_queue" && queue) {
            next.queue = queue;
          } else if (action === "set_volume" && typeof payload.volume === "number") {
            next.volume = Math.max(0, Math.min(1, payload.volume));
          }
          this.roomState = next;
          this.#emitState();
        }

        this.#emit("syncPlayback", {
          action,
          trackId: payload.track_id || null,
          trackInfo,
          position: typeof payload.position === "number" ? payload.position : null,
          insertNext: Boolean(payload.insert_next),
          queue,
          queueTitle: payload.queue_title || null,
          volume:
            action === "set_volume" && typeof payload.volume === "number"
              ? Math.max(0, Math.min(1, payload.volume))
              : null,
          serverTime: payload.server_time || null,
        });
        break;
      }

      case "buffer_wait": {
        this.bufferingUsers = Array.isArray(payload?.waiting_for)
          ? payload.waiting_for
          : [];
        this.#emitState();
        this.#emit("bufferWait", {
          trackId: payload?.track_id || null,
          waitingFor: this.bufferingUsers,
        });
        break;
      }

      case "buffer_complete": {
        this.bufferingUsers = [];
        this.#emitState();
        this.#emit("bufferComplete", {
          trackId: payload?.track_id || null,
        });
        break;
      }

      case "sync_state": {
        const state = {
          currentTrack: normalizeTrack(payload?.current_track),
          isPlaying: Boolean(payload?.is_playing),
          position: Number(payload?.position) || 0,
          lastUpdate: Number(payload?.last_update) || Date.now(),
          queue: Array.isArray(payload?.queue)
            ? payload.queue.map(normalizeTrack).filter(Boolean)
            : null,
          volume: typeof payload?.volume === "number" ? payload.volume : null,
        };
        if (this.roomState) {
          this.roomState = {
            ...this.roomState,
            currentTrack: state.currentTrack ?? this.roomState.currentTrack,
            isPlaying: state.isPlaying,
            position: state.position,
            lastUpdate: state.lastUpdate,
            queue: state.queue ?? this.roomState.queue,
            volume: state.volume ?? this.roomState.volume,
          };
          this.#emitState();
        }
        this.#emit("syncState", state);
        break;
      }

      case "suggestion_approved": {
        this.#emit("suggestionApproved", {
          suggestionId: payload?.suggestion_id || null,
          trackInfo: normalizeTrack(payload?.track_info),
        });
        break;
      }

      case "suggestion_rejected": {
        this.#emit("suggestionRejected", {
          suggestionId: payload?.suggestion_id || null,
          reason: payload?.reason || "Permintaan lagu ditolak oleh host.",
        });
        break;
      }

      case "error": {
        const code = payload?.code || "unknown_error";
        const message = payload?.message || "Terjadi kesalahan pada server.";
        if (code === "session_not_found") {
          this.#clearSession();
          this.joiningState = "idle";
          this.roomState = null;
        } else if (
          code === "room_not_found" ||
          code === "room_full" ||
          code === "invalid_room_code" ||
          code === "username_taken"
        ) {
          this.joiningState = "idle";
          this.#clearSession();
        }
        this.#emitState();
        this.#emit("serverError", { code, message });
        break;
      }

      default:
        break;
    }
  }
}
