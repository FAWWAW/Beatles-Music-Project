import { ListenTogetherGuestClient } from "/ws-client.js";
import { AudioSyncEngine } from "/audio-sync.js";

const USERNAME_KEY = "beatles_lt_web_username";
const DEFAULT_ACCENT = "138, 180, 248";
const DEFAULT_ACCENT_2 = "196, 152, 255";

const $ = (id) => document.getElementById(id);

const els = {
  connectionPill: $("connection-pill"),
  connectionLabel: $("connection-label"),
  btnHeaderSync: $("btn-header-sync"),
  btnLeaveRoom: $("btn-leave-room"),

  lobbyView: $("lobby-view"),
  roomView: $("room-view"),
  joinForm: $("join-form"),
  inputUsername: $("input-username"),
  inputRoomCode: $("input-room-code"),
  btnClearCode: $("btn-clear-code"),
  waitingBanner: $("waiting-banner"),
  joinErrorBanner: $("join-error-banner"),
  joinErrorText: $("join-error-text"),
  btnJoinRoom: $("btn-join-room"),

  activeRoomCode: $("active-room-code"),
  activeHostName: $("active-host-name"),
  bufferingBanner: $("buffering-banner"),
  bufferingText: $("buffering-text"),
  btnUnlockAudio: $("btn-unlock-audio"),

  trackArtwork: $("track-artwork"),
  artworkPlaceholder: $("artwork-placeholder"),
  playingEq: $("playing-eq"),
  playbackStatusPill: $("playback-status-pill"),
  suggestedByPill: $("suggested-by-pill"),
  trackTitle: $("track-title"),
  trackArtist: $("track-artist"),
  trackAlbum: $("track-album"),
  audioErrorText: $("audio-error-text"),
  progressFill: $("progress-fill"),
  timeCurrent: $("time-current"),
  timeTotal: $("time-total"),

  btnMute: $("btn-mute"),
  iconVolOn: $("icon-vol-on"),
  iconVolOff: $("icon-vol-off"),
  volumeSlider: $("volume-slider"),
  volumePercent: $("volume-percent"),
  toggleFollowHostVol: $("toggle-follow-host-vol"),
  btnResyncCard: $("btn-resync-card"),

  tabButtons: [...document.querySelectorAll(".tab-btn")],
  tabPanels: {
    request: $("tab-request"),
    queue: $("tab-queue"),
    users: $("tab-users"),
  },
  badgeRequests: $("badge-requests"),
  badgeQueue: $("badge-queue"),
  badgeUsers: $("badge-users"),

  searchForm: $("search-form"),
  inputSongSearch: $("input-song-search"),
  btnSearch: $("btn-search"),
  filterPills: [...document.querySelectorAll(".filter-pill")],
  searchSuggestions: $("search-suggestions"),
  searchResultsContainer: $("search-results-container"),
  myRequestsSection: $("my-requests-section"),
  myRequestsList: $("my-requests-list"),

  queueList: $("queue-list"),
  usersList: $("users-list"),
  toastContainer: $("toast-container"),
  audioPlayer: $("audio-player"),
};

const client = new ListenTogetherGuestClient();
const audioEngine = new AudioSyncEngine(els.audioPlayer);

audioEngine.onBufferReady = (trackId) => client.sendBufferReady(trackId);
audioEngine.onRequestSync = () => client.requestSync();

const uiState = {
  searchFilter: "songs",
  searchResults: [],
  isSearching: false,
  myRequests: [], // { id, title, artist, status: 'pending'|'approved'|'rejected', reason }
  lastArtworkTrackId: null,
  lastJoinSyncTrackId: null,
};

function formatTime(ms) {
  const totalSec = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  const pad = (n) => String(n).padStart(2, "0");
  return hrs > 0 ? `${hrs}:${pad(mins)}:${pad(secs)}` : `${mins}:${pad(secs)}`;
}

function showToast(message, variant = "info") {
  const toast = document.createElement("div");
  toast.className = `toast ${variant === "success" ? "toast-success" : variant === "error" ? "toast-error" : ""}`;
  toast.textContent = message;
  els.toastContainer.appendChild(toast);
  setTimeout(() => {
    toast.remove();
  }, 4200);
}

function setAccentPalette(rgb1 = DEFAULT_ACCENT, rgb2 = DEFAULT_ACCENT_2) {
  document.documentElement.style.setProperty("--accent-rgb", rgb1);
  document.documentElement.style.setProperty("--accent-secondary-rgb", rgb2);
}

function resolveSafeArtworkSrc(rawUrl) {
  if (!rawUrl) return "/favicon.png";
  try {
    const parsed = new URL(rawUrl);
    const proxiedHosts = [
      "yt3.googleusercontent.com",
      "lh3.googleusercontent.com",
      "i.ytimg.com",
      "i.scdn.co",
      "i1.sndcdn.com",
    ];
    if (parsed.protocol === "https:" && proxiedHosts.includes(parsed.hostname)) {
      return `/api/artwork?url=${encodeURIComponent(rawUrl)}`;
    }
    return rawUrl;
  } catch {
    return "/favicon.png";
  }
}

function extractPaletteFromArtwork(artworkUrl) {
  if (!artworkUrl) {
    setAccentPalette();
    return;
  }
  const proxied = resolveSafeArtworkSrc(artworkUrl);
  const img = new Image();
  img.crossOrigin = "anonymous";
  img.onload = () => {
    try {
      const canvas = document.createElement("canvas");
      canvas.width = 16;
      canvas.height = 16;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.drawImage(img, 0, 0, 16, 16);
      const { data } = ctx.getImageData(0, 0, 16, 16);
      let rSum = 0;
      let gSum = 0;
      let bSum = 0;
      let count = 0;

      for (let i = 0; i < data.length; i += 4) {
        const r = data[i];
        const g = data[i + 1];
        const b = data[i + 2];
        const max = Math.max(r, g, b);
        const min = Math.min(r, g, b);
        const brightness = (r + g + b) / 3;
        if (brightness > 28 && brightness < 238 && max - min > 12) {
          rSum += r;
          gSum += g;
          bSum += b;
          count += 1;
        }
      }

      if (count === 0) {
        setAccentPalette();
        return;
      }

      // Boost lightness slightly so glass accents remain luminous on dark canvas
      const boost = (v) => Math.min(245, Math.max(95, Math.round(v * 1.15)));
      const r1 = boost(rSum / count);
      const g1 = boost(gSum / count);
      const b1 = boost(bSum / count);
      const r2 = Math.min(245, Math.round((r1 + 190) / 2));
      const g2 = Math.min(245, Math.round((g1 + 140) / 2));
      const b2 = Math.min(245, Math.round((b1 + 245) / 2));
      setAccentPalette(`${r1}, ${g1}, ${b1}`, `${r2}, ${g2}, ${b2}`);
    } catch {
      setAccentPalette();
    }
  };
  img.onerror = () => setAccentPalette();
  img.src = proxied;
}

function updateConnectionPill(connectionState, isInRoom) {
  els.connectionPill.className = `status-pill status-${connectionState}`;
  const labels = {
    disconnected: "Belum terhubung",
    connecting: "Menghubungkan...",
    connected: isInRoom ? "Terhubung di ruangan" : "Siap terhubung",
    reconnecting: "Menyambung ulang...",
    error: "Koneksi terputus",
  };
  els.connectionLabel.textContent = labels[connectionState] || "Tidak diketahui";
}

function renderRoomState(state) {
  const { connectionState, joiningState, roomState, userId, bufferingUsers } = state;
  const inRoom = Boolean(roomState);

  updateConnectionPill(connectionState, inRoom);

  els.lobbyView.classList.toggle("hidden", inRoom);
  els.roomView.classList.toggle("hidden", !inRoom);
  els.btnHeaderSync.classList.toggle("hidden", !inRoom);
  els.btnLeaveRoom.classList.toggle("hidden", !inRoom);

  const waiting = joiningState === "waiting_approval";
  els.waitingBanner.classList.toggle("hidden", !waiting);
  els.btnJoinRoom.disabled = waiting;

  if (!roomState) {
    setAccentPalette();
    return;
  }

  els.activeRoomCode.textContent = roomState.roomCode || "--------";
  const hostUser = roomState.users.find(
    (u) => u.isHost || u.userId === roomState.hostId
  );
  els.activeHostName.textContent = hostUser?.username || "Host";

  // Buffering banner
  if (bufferingUsers && bufferingUsers.length > 0) {
    els.bufferingBanner.classList.remove("hidden");
    els.bufferingText.textContent = `Menunggu ${bufferingUsers.length} pendengar memuat lagu...`;
  } else {
    els.bufferingBanner.classList.add("hidden");
  }

  renderNowPlaying(roomState);
  renderQueue(roomState);
  renderUsers(roomState, userId);
}

function renderNowPlaying(roomState) {
  const track = roomState.currentTrack;
  const snap = audioEngine.getPlaybackSnapshot();

  if (!track) {
    els.trackTitle.textContent = "Belum ada lagu diputar";
    els.trackArtist.textContent = "Host belum memulai pemutaran musik";
    els.trackAlbum.classList.add("hidden");
    els.suggestedByPill.classList.add("hidden");
    els.artworkPlaceholder.classList.remove("hidden");
    els.trackArtwork.src = "/favicon.png";
    els.playbackStatusPill.textContent = "Menunggu lagu dari host";
    els.playbackStatusPill.classList.remove("is-playing");
    els.playingEq.classList.add("hidden");
    els.progressFill.style.width = "0%";
    els.timeCurrent.textContent = "0:00";
    els.timeTotal.textContent = "0:00";
    if (uiState.lastArtworkTrackId !== null) {
      uiState.lastArtworkTrackId = null;
      setAccentPalette();
    }
    return;
  }

  els.trackTitle.textContent = track.title;
  els.trackArtist.textContent = track.artist;

  if (track.album) {
    els.trackAlbum.textContent = track.album;
    els.trackAlbum.classList.remove("hidden");
  } else {
    els.trackAlbum.classList.add("hidden");
  }

  if (track.suggestedBy) {
    els.suggestedByPill.textContent = `Request dari ${track.suggestedBy}`;
    els.suggestedByPill.classList.remove("hidden");
  } else {
    els.suggestedByPill.classList.add("hidden");
  }

  if (uiState.lastArtworkTrackId !== track.id) {
    uiState.lastArtworkTrackId = track.id;
    if (track.thumbnail) {
      els.trackArtwork.src = resolveSafeArtworkSrc(track.thumbnail);
      els.artworkPlaceholder.classList.add("hidden");
      extractPaletteFromArtwork(track.thumbnail);
    } else {
      els.trackArtwork.src = "/favicon.png";
      els.artworkPlaceholder.classList.remove("hidden");
      setAccentPalette();
    }
  }

  els.audioErrorText.classList.toggle("hidden", !snap.audioError);
  if (snap.audioError) {
    els.audioErrorText.textContent = snap.audioError;
  }

  const isPlayingNow = snap.isPlaying || (roomState.isPlaying && !snap.autoplayBlocked);
  if (snap.isLoading && roomState.isPlaying) {
    els.playbackStatusPill.textContent = "Memuat audio...";
    els.playbackStatusPill.classList.remove("is-playing");
    els.playingEq.classList.add("hidden");
  } else if (roomState.isPlaying) {
    els.playbackStatusPill.textContent = "Sedang Diputar";
    els.playbackStatusPill.classList.add("is-playing");
    els.playingEq.classList.toggle("hidden", !snap.isPlaying);
  } else {
    els.playbackStatusPill.textContent = "Dijeda oleh Host";
    els.playbackStatusPill.classList.remove("is-playing");
    els.playingEq.classList.add("hidden");
  }
}

function renderProgressTicker() {
  if (!client.isInRoom) return;
  const track = client.roomState?.currentTrack;
  if (!track) return;

  const snap = audioEngine.getPlaybackSnapshot();
  const totalMs = snap.durationMs || track.duration || 0;
  let currentMs = snap.currentMs;

  // If browser hasn't loaded audio yet or autoplay is blocked, show host estimate
  if (!snap.isAudioReady && client.roomState) {
    const base = client.roomState.position || 0;
    const elapsed = client.roomState.isPlaying
      ? Math.max(0, Date.now() - (client.roomState.lastUpdate || Date.now()))
      : 0;
    currentMs = Math.min(totalMs || Infinity, base + Math.min(elapsed, 10_000));
  }

  const pct = totalMs > 0 ? Math.min(100, Math.max(0, (currentMs / totalMs) * 100)) : 0;
  els.progressFill.style.width = `${pct.toFixed(2)}%`;
  els.timeCurrent.textContent = formatTime(currentMs);
  els.timeTotal.textContent = formatTime(totalMs);
}

function createTrackThumb(src) {
  const img = document.createElement("img");
  img.className = "track-row-thumb";
  img.alt = "";
  img.loading = "lazy";
  img.src = resolveSafeArtworkSrc(src);
  img.onerror = () => {
    img.src = "/favicon.png";
  };
  return img;
}

function renderQueue(roomState) {
  const queue = roomState.queue || [];
  els.badgeQueue.textContent = String(queue.length);
  els.queueList.replaceChildren();

  if (queue.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    const p = document.createElement("p");
    p.textContent = "Antrean lagu dari host masih kosong.";
    empty.appendChild(p);
    els.queueList.appendChild(empty);
    return;
  }

  const activeId = roomState.currentTrack?.id;
  for (const track of queue) {
    const row = document.createElement("div");
    row.className = `track-row${track.id === activeId ? " is-current" : ""}`;

    row.appendChild(createTrackThumb(track.thumbnail));

    const info = document.createElement("div");
    info.className = "track-row-info";

    const title = document.createElement("div");
    title.className = "track-row-title";
    title.textContent = track.title;

    const sub = document.createElement("div");
    sub.className = "track-row-sub";
    sub.textContent = `${track.artist} • ${formatTime(track.duration)}`;

    info.append(title, sub);

    if (track.id === activeId) {
      const tag = document.createElement("span");
      tag.className = "track-row-tag";
      tag.textContent = "Sedang Diputar";
      info.appendChild(tag);
    } else if (track.suggestedBy) {
      const tag = document.createElement("span");
      tag.className = "track-row-tag";
      tag.textContent = `Request: ${track.suggestedBy}`;
      info.appendChild(tag);
    }

    row.appendChild(info);
    els.queueList.appendChild(row);
  }
}

function renderUsers(roomState, myUserId) {
  const users = roomState.users || [];
  const connectedCount = users.filter((u) => u.isConnected).length;
  els.badgeUsers.textContent = String(connectedCount);
  els.usersList.replaceChildren();

  for (const user of users) {
    const isMe = user.userId === myUserId;
    const row = document.createElement("div");
    row.className = "user-row";

    const avatar = document.createElement("div");
    avatar.className = `user-avatar${user.isHost ? " is-host" : isMe ? " is-me" : ""}`;
    avatar.textContent = (user.username || "?").slice(0, 1).toUpperCase();

    const info = document.createElement("div");
    info.className = "user-info";

    const name = document.createElement("div");
    name.className = "user-name";
    name.textContent = user.username + (isMe ? " (Anda)" : "");

    const role = document.createElement("div");
    role.className = "user-role";
    role.textContent = user.isHost
      ? "Host Ruangan"
      : user.isConnected
      ? "Pendengar Aktif"
      : "Terputus sementara";

    info.append(name, role);

    const dot = document.createElement("span");
    dot.className = `user-conn-dot${user.isConnected ? "" : " offline"}`;
    dot.title = user.isConnected ? "Online" : "Menyambung ulang";

    row.append(avatar, info, dot);
    els.usersList.appendChild(row);
  }
}

function renderSearchResults() {
  const container = els.searchResultsContainer;
  container.replaceChildren();

  if (uiState.isSearching) {
    const loading = document.createElement("div");
    loading.className = "empty-state";
    const sp = document.createElement("span");
    sp.className = "spinner";
    const p = document.createElement("p");
    p.textContent = "Mencari lagu...";
    loading.append(sp, p);
    container.appendChild(loading);
    return;
  }

  if (uiState.searchResults.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    const p = document.createElement("p");
    p.textContent = els.inputSongSearch.value.trim()
      ? "Tidak ada lagu yang cocok. Coba kata kunci lain."
      : "Cari lagu favoritmu dan kirim request langsung ke host ruangan.";
    empty.appendChild(p);
    container.appendChild(empty);
    return;
  }

  const pendingIds = new Set(
    uiState.myRequests.filter((r) => r.status === "pending").map((r) => r.id)
  );

  for (const track of uiState.searchResults) {
    const row = document.createElement("div");
    row.className = "track-row";
    row.appendChild(createTrackThumb(track.thumbnail));

    const info = document.createElement("div");
    info.className = "track-row-info";

    const title = document.createElement("div");
    title.className = "track-row-title";
    title.textContent = track.title;

    const sub = document.createElement("div");
    sub.className = "track-row-sub";
    const parts = [track.artist];
    if (track.album) parts.push(track.album);
    parts.push(formatTime(track.duration));
    sub.textContent = parts.join(" • ");

    info.append(title, sub);

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn-request";
    const alreadyPending = pendingIds.has(track.id);
    btn.disabled = alreadyPending;
    btn.textContent = alreadyPending ? "Terkirim" : "Request";

    btn.addEventListener("click", () => {
      if (!client.isInRoom) return;
      const sent = client.suggestTrack(track);
      if (!sent) {
        showToast("Belum terhubung ke ruangan.", "error");
        return;
      }
      uiState.myRequests.unshift({
        id: track.id,
        title: track.title,
        artist: track.artist,
        status: "pending",
        reason: null,
      });
      if (uiState.myRequests.length > 20) uiState.myRequests.pop();
      btn.disabled = true;
      btn.textContent = "Terkirim";
      renderMyRequests();
      showToast(`Request "${track.title}" dikirim ke host!`, "success");
    });

    row.append(info, btn);
    container.appendChild(row);
  }
}

function renderMyRequests() {
  const list = uiState.myRequests;
  const pendingCount = list.filter((r) => r.status === "pending").length;
  els.badgeRequests.textContent = String(pendingCount);
  els.badgeRequests.classList.toggle("hidden", pendingCount === 0);
  els.myRequestsSection.classList.toggle("hidden", list.length === 0);
  els.myRequestsList.replaceChildren();

  for (const req of list) {
    const item = document.createElement("div");
    item.className = "req-status-item";

    const title = document.createElement("span");
    title.className = "req-status-title";
    title.textContent = `${req.title} — ${req.artist}`;

    const badge = document.createElement("span");
    if (req.status === "approved") {
      badge.className = "req-badge req-approved";
      badge.textContent = "Disetujui";
    } else if (req.status === "rejected") {
      badge.className = "req-badge req-rejected";
      badge.textContent = req.reason ? `Ditolak` : "Ditolak";
      if (req.reason) badge.title = req.reason;
    } else {
      badge.className = "req-badge req-pending";
      badge.textContent = "Menunggu Host";
    }

    item.append(title, badge);
    els.myRequestsList.appendChild(item);
  }
}

function updateVolumeUI() {
  const v = audioEngine.getVolumeState();
  const pct = Math.round(v.effectiveVolume * 100);
  els.volumeSlider.value = String(pct);
  els.volumePercent.textContent = `${pct}%`;
  els.toggleFollowHostVol.checked = v.followHostVolume;
  els.iconVolOn.classList.toggle("hidden", v.isMuted || pct === 0);
  els.iconVolOff.classList.toggle("hidden", !v.isMuted && pct > 0);
}

async function performSearch(query) {
  const clean = (query || "").trim();
  if (!clean) {
    uiState.searchResults = [];
    renderSearchResults();
    return;
  }

  els.searchSuggestions.classList.add("hidden");
  uiState.isSearching = true;
  renderSearchResults();

  try {
    const qs = new URLSearchParams({ q: clean, filter: uiState.searchFilter });
    const res = await fetch(`/api/search?${qs.toString()}`);
    if (!res.ok) throw new Error("Gagal mencari lagu");
    const data = await res.json();
    uiState.searchResults = Array.isArray(data.items) ? data.items : [];
  } catch {
    uiState.searchResults = [];
    showToast("Gagal mengambil hasil pencarian lagu.", "error");
  } finally {
    uiState.isSearching = false;
    renderSearchResults();
  }
}

let suggestDebounceTimer = null;
function scheduleSuggestions(query) {
  clearTimeout(suggestDebounceTimer);
  const clean = (query || "").trim();
  if (clean.length < 2) {
    els.searchSuggestions.classList.add("hidden");
    return;
  }
  suggestDebounceTimer = setTimeout(async () => {
    try {
      const res = await fetch(
        `/api/suggest?q=${encodeURIComponent(clean)}`
      );
      if (!res.ok) return;
      const data = await res.json();
      const suggestions = Array.isArray(data.suggestions) ? data.suggestions : [];
      els.searchSuggestions.replaceChildren();
      if (suggestions.length === 0) {
        els.searchSuggestions.classList.add("hidden");
        return;
      }
      for (const text of suggestions) {
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = "suggestion-chip";
        chip.textContent = text;
        chip.addEventListener("click", () => {
          els.inputSongSearch.value = text;
          performSearch(text);
        });
        els.searchSuggestions.appendChild(chip);
      }
      els.searchSuggestions.classList.remove("hidden");
    } catch {
      // Ignore suggestion errors
    }
  }, 260);
}

// Client WebSocket Events
client.addEventListener("stateChange", (e) => {
  renderRoomState(e.detail);
});

client.addEventListener("joinApproved", (e) => {
  const { roomCode, state } = e.detail;
  els.joinErrorBanner.classList.add("hidden");
  showToast(`Berhasil bergabung ke ruangan ${roomCode}!`, "success");
  audioEngine.applyHostVolume(state?.volume);
  if (state?.currentTrack) {
    uiState.lastJoinSyncTrackId = state.currentTrack.id;
    audioEngine.loadAndSyncTrack(state.currentTrack, {
      isPlaying: state.isPlaying,
      position: state.position,
      timestamp: state.lastUpdate,
      bypassBuffer: true,
    });
    if (state.isPlaying) {
      setTimeout(() => {
        if (client.isInRoom) client.requestSync();
      }, 900);
    }
  }
});

client.addEventListener("reconnected", (e) => {
  const { roomCode, state } = e.detail;
  showToast(`Tersambung kembali ke ruangan ${roomCode}`, "success");
  audioEngine.applyHostVolume(state?.volume);
  if (state?.currentTrack) {
    audioEngine.loadAndSyncTrack(state.currentTrack, {
      isPlaying: state.isPlaying,
      position: state.position,
      timestamp: state.lastUpdate,
      bypassBuffer: true,
    });
    setTimeout(() => {
      if (client.isInRoom) client.requestSync();
    }, 800);
  }
});

client.addEventListener("joinRejected", (e) => {
  els.joinErrorText.textContent = e.detail.reason;
  els.joinErrorBanner.classList.remove("hidden");
});

client.addEventListener("serverError", (e) => {
  const { code, message } = e.detail;
  const friendlyMap = {
    room_not_found: "Kode ruangan tidak ditemukan. Pastikan kode dari host sudah benar.",
    room_full: "Ruangan sudah penuh.",
    invalid_room_code: "Format kode ruangan tidak valid.",
    username_taken: "Nama pengguna sudah dipakai di ruangan ini. Coba nama lain.",
    session_not_found: "Sesi ruangan sebelumnya telah berakhir.",
  };
  const display = friendlyMap[code] || message;
  if (!client.isInRoom) {
    els.joinErrorText.textContent = display;
    els.joinErrorBanner.classList.remove("hidden");
  } else {
    showToast(display, "error");
  }
});

client.addEventListener("kicked", (e) => {
  audioEngine.reset();
  uiState.myRequests = [];
  renderMyRequests();
  els.joinErrorText.textContent = e.detail.reason;
  els.joinErrorBanner.classList.remove("hidden");
  showToast(e.detail.reason, "error");
});

client.addEventListener("disconnected", () => {
  audioEngine.reset();
});

client.addEventListener("syncPlayback", (e) => {
  audioEngine.handlePlaybackAction(e.detail);
  if (client.roomState) renderNowPlaying(client.roomState);
});

client.addEventListener("bufferComplete", (e) => {
  audioEngine.handleBufferComplete(e.detail.trackId);
});

client.addEventListener("syncState", (e) => {
  const st = e.detail;
  audioEngine.applyHostVolume(st.volume);
  if (st.currentTrack) {
    audioEngine.loadAndSyncTrack(st.currentTrack, {
      isPlaying: st.isPlaying,
      position: st.position,
      timestamp: st.lastUpdate,
      bypassBuffer: true,
    });
  }
  if (client.roomState) renderNowPlaying(client.roomState);
});

client.addEventListener("userJoined", (e) => {
  if (e.detail.userId !== client.userId) {
    showToast(`${e.detail.username} bergabung ke ruangan`);
  }
});

client.addEventListener("userLeft", (e) => {
  showToast(`${e.detail.username} keluar dari ruangan`);
});

client.addEventListener("hostChanged", (e) => {
  showToast(`Host berganti menjadi ${e.detail.newHostName}`);
});

client.addEventListener("suggestionApproved", (e) => {
  const { trackInfo } = e.detail;
  if (trackInfo) {
    const match = uiState.myRequests.find(
      (r) => r.id === trackInfo.id && r.status === "pending"
    );
    if (match) {
      match.status = "approved";
      renderMyRequests();
      renderSearchResults();
      showToast(`Request "${trackInfo.title}" disetujui host!`, "success");
    }
  }
});

client.addEventListener("suggestionRejected", (e) => {
  const { reason } = e.detail;
  const pending = [...uiState.myRequests]
    .reverse()
    .find((r) => r.status === "pending");
  if (pending) {
    pending.status = "rejected";
    pending.reason = reason;
    renderMyRequests();
    renderSearchResults();
  }
  showToast(reason || "Request lagu ditolak oleh host.", "error");
});

// Audio Engine Events
audioEngine.addEventListener("trackStateChange", () => {
  if (client.roomState) renderNowPlaying(client.roomState);
});

audioEngine.addEventListener("autoplayBlockedChange", (e) => {
  els.btnUnlockAudio.classList.toggle("hidden", !e.detail.blocked);
});

audioEngine.addEventListener("volumeChange", updateVolumeUI);

// DOM Event Wiring
els.inputRoomCode.addEventListener("input", () => {
  const clean = els.inputRoomCode.value.replace(/[^a-zA-Z0-9]/g, "").toUpperCase();
  els.inputRoomCode.value = clean;
  els.btnClearCode.classList.toggle("hidden", clean.length === 0);
});

els.btnClearCode.addEventListener("click", () => {
  els.inputRoomCode.value = "";
  els.btnClearCode.classList.add("hidden");
  els.inputRoomCode.focus();
});

els.joinForm.addEventListener("submit", (e) => {
  e.preventDefault();
  const username = els.inputUsername.value.trim();
  const roomCode = els.inputRoomCode.value.trim().toUpperCase();

  if (!username) {
    els.joinErrorText.textContent = "Masukkan nama pengguna terlebih dahulu.";
    els.joinErrorBanner.classList.remove("hidden");
    els.inputUsername.focus();
    return;
  }

  if (roomCode.length < 4) {
    els.joinErrorText.textContent = "Masukkan kode ruangan yang valid dari host.";
    els.joinErrorBanner.classList.remove("hidden");
    els.inputRoomCode.focus();
    return;
  }

  els.joinErrorBanner.classList.add("hidden");
  try {
    localStorage.setItem(USERNAME_KEY, username);
  } catch {
    // Ignore
  }

  // Unlock browser audio autoplay right on user submit gesture
  audioEngine.unlockFromGesture();
  client.joinRoom(roomCode, username);
});

els.btnLeaveRoom.addEventListener("click", () => {
  client.leaveRoom();
  uiState.myRequests = [];
  renderMyRequests();
  showToast("Anda telah keluar dari ruangan.");
});

els.btnHeaderSync.addEventListener("click", () => {
  audioEngine.resumeFromUserGesture();
  showToast("Menyinkronkan ulang ke host...");
});

els.btnResyncCard.addEventListener("click", () => {
  audioEngine.resumeFromUserGesture();
  showToast("Menyinkronkan ulang ke host...");
});

els.btnUnlockAudio.addEventListener("click", () => {
  audioEngine.resumeFromUserGesture();
});

els.btnMute.addEventListener("click", () => audioEngine.toggleMute());

els.volumeSlider.addEventListener("input", () => {
  audioEngine.setUserVolume(Number(els.volumeSlider.value) / 100);
});

els.toggleFollowHostVol.addEventListener("change", () => {
  audioEngine.setFollowHostVolume(els.toggleFollowHostVol.checked);
});

for (const btn of els.tabButtons) {
  btn.addEventListener("click", () => {
    const tab = btn.dataset.tab;
    for (const b of els.tabButtons) {
      const active = b === btn;
      b.classList.toggle("active", active);
      b.setAttribute("aria-selected", active ? "true" : "false");
    }
    for (const [key, panel] of Object.entries(els.tabPanels)) {
      panel.classList.toggle("hidden", key !== tab);
      panel.classList.toggle("active", key === tab);
    }
  });
}

for (const pill of els.filterPills) {
  pill.addEventListener("click", () => {
    uiState.searchFilter = pill.dataset.filter === "videos" ? "videos" : "songs";
    for (const p of els.filterPills) {
      p.classList.toggle("active", p === pill);
    }
    if (els.inputSongSearch.value.trim()) {
      performSearch(els.inputSongSearch.value);
    }
  });
}

els.inputSongSearch.addEventListener("input", () => {
  scheduleSuggestions(els.inputSongSearch.value);
});

els.searchForm.addEventListener("submit", (e) => {
  e.preventDefault();
  performSearch(els.inputSongSearch.value);
});

// Initialize
async function bootstrap() {
  updateVolumeUI();

  // Pre-fill saved username
  try {
    const savedName = localStorage.getItem(USERNAME_KEY);
    if (savedName) els.inputUsername.value = savedName;
  } catch {
    // Ignore
  }

  // Pre-fill ?code=XXXXXXXX from invite link (e.g. /listen?code=XXXXXXXX)
  const params = new URLSearchParams(window.location.search);
  const urlCode = params.get("code")?.replace(/[^a-zA-Z0-9]/g, "").toUpperCase().slice(0, 8);
  if (urlCode) {
    els.inputRoomCode.value = urlCode;
    els.btnClearCode.classList.remove("hidden");
  }

  try {
    const res = await fetch("/api/health");
    if (res.ok) {
      const info = await res.json();
      if (info?.wsDefault) client.setWsUrl(info.wsDefault);
    }
  } catch {
    // Use default ws URL
  }

  // Reconnect automatically if user reloaded page within grace period
  if (client.getPersistedSession()) {
    client.connect();
  }

  setInterval(renderProgressTicker, 250);
}

bootstrap();
