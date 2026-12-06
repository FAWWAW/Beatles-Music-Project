/**
 * Synchronized HTML5 Audio player + MediaSession integration for Listen Together Web Guest.
 */

const VOLUME_STORAGE_KEY = "beatles_lt_web_volume";
const FOLLOW_HOST_VOL_KEY = "beatles_lt_follow_host_volume";
// Tiny 100ms silent WAV used strictly to unlock mobile/Safari autoplay during user gesture
const SILENT_WAV_DATA_URI =
  "data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA";

export class AudioSyncEngine extends EventTarget {
  constructor(audioElement) {
    super();
    this.audio = audioElement;
    this.currentTrack = null;
    this.loadGen = 0;
    this.isAudioReady = false;
    this.isLoading = false;
    this.autoplayBlocked = false;
    this.audioError = null;

    this.bufferingTrackId = null;
    this.bufferCompleteForTrack = null;
    this.pendingSync = null;
    this.bufferFallbackTimer = null;
    this.sentBufferReadyFor = null;

    this.desiredPlaying = false;
    this.hostVolume = 1;
    this.userVolume = this.#loadSavedVolume();
    this.followHostVolume = this.#loadFollowHostVolume();
    this.isMuted = false;

    this.onBufferReady = null;
    this.onRequestSync = null;

    this.audio.preload = "auto";
    this.#applyEffectiveVolume();
    this.#bindAudioEvents();
  }

  #loadSavedVolume() {
    try {
      const v = Number.parseFloat(localStorage.getItem(VOLUME_STORAGE_KEY) || "");
      if (!Number.isNaN(v) && v >= 0 && v <= 1) return v;
    } catch {
      // Ignore
    }
    return 0.85;
  }

  #loadFollowHostVolume() {
    try {
      return localStorage.getItem(FOLLOW_HOST_VOL_KEY) === "1";
    } catch {
      return false;
    }
  }

  #emit(type, detail = {}) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }

  #applyEffectiveVolume() {
    if (this.isMuted) {
      this.audio.volume = 0;
      this.audio.muted = true;
      return;
    }
    this.audio.muted = false;
    const vol = this.followHostVolume ? this.hostVolume : this.userVolume;
    this.audio.volume = Math.max(0, Math.min(1, vol));
  }

  setUserVolume(vol) {
    const clamped = Math.max(0, Math.min(1, Number(vol) || 0));
    this.userVolume = clamped;
    this.isMuted = clamped === 0;
    if (this.followHostVolume) {
      this.followHostVolume = false;
      try {
        localStorage.setItem(FOLLOW_HOST_VOL_KEY, "0");
      } catch {
        // Ignore
      }
    }
    try {
      localStorage.setItem(VOLUME_STORAGE_KEY, String(clamped));
    } catch {
      // Ignore
    }
    this.#applyEffectiveVolume();
    this.#emit("volumeChange", this.getVolumeState());
  }

  setFollowHostVolume(enabled) {
    this.followHostVolume = Boolean(enabled);
    try {
      localStorage.setItem(FOLLOW_HOST_VOL_KEY, this.followHostVolume ? "1" : "0");
    } catch {
      // Ignore
    }
    this.#applyEffectiveVolume();
    this.#emit("volumeChange", this.getVolumeState());
  }

  toggleMute() {
    this.isMuted = !this.isMuted;
    this.#applyEffectiveVolume();
    this.#emit("volumeChange", this.getVolumeState());
  }

  applyHostVolume(vol) {
    if (typeof vol !== "number" || Number.isNaN(vol)) return;
    this.hostVolume = Math.max(0, Math.min(1, vol));
    if (this.followHostVolume) {
      this.#applyEffectiveVolume();
      this.#emit("volumeChange", this.getVolumeState());
    }
  }

  getVolumeState() {
    return {
      userVolume: this.userVolume,
      hostVolume: this.hostVolume,
      followHostVolume: this.followHostVolume,
      isMuted: this.isMuted,
      effectiveVolume: this.isMuted
        ? 0
        : this.followHostVolume
        ? this.hostVolume
        : this.userVolume,
    };
  }

  /**
   * Call inside a user click handler ("Gabung Ruangan") to unlock browser autoplay.
   */
  unlockFromGesture() {
    if (this.currentTrack && this.audio.src && !this.audio.src.startsWith("data:")) {
      return;
    }
    try {
      const prevSrc = this.audio.src;
      if (!prevSrc) {
        this.audio.src = SILENT_WAV_DATA_URI;
        const p = this.audio.play();
        if (p && typeof p.then === "function") {
          p.then(() => {
            if (!this.currentTrack) {
              this.audio.pause();
              this.audio.removeAttribute("src");
              this.audio.load();
            }
          }).catch(() => {});
        }
      }
    } catch {
      // Ignore unlock errors
    }
  }

  async resumeFromUserGesture() {
    this.autoplayBlocked = false;
    this.#emit("autoplayBlockedChange", { blocked: false });
    if (this.desiredPlaying && this.currentTrack) {
      await this.#safePlay();
    }
    if (typeof this.onRequestSync === "function") {
      this.onRequestSync();
    }
  }

  reset() {
    this.loadGen += 1;
    clearTimeout(this.bufferFallbackTimer);
    this.currentTrack = null;
    this.isAudioReady = false;
    this.isLoading = false;
    this.autoplayBlocked = false;
    this.audioError = null;
    this.bufferingTrackId = null;
    this.bufferCompleteForTrack = null;
    this.pendingSync = null;
    this.sentBufferReadyFor = null;
    this.desiredPlaying = false;

    this.audio.pause();
    this.audio.removeAttribute("src");
    this.audio.load();
    this.#updateMediaSession(null, false);
    this.#emit("trackStateChange", this.getPlaybackSnapshot());
  }

  getPlaybackSnapshot() {
    const durationMs =
      this.audio.duration && Number.isFinite(this.audio.duration)
        ? Math.round(this.audio.duration * 1000)
        : this.currentTrack?.duration || 0;
    const currentMs = Math.round((this.audio.currentTime || 0) * 1000);

    return {
      track: this.currentTrack,
      isPlaying: !this.audio.paused && !this.audio.ended,
      desiredPlaying: this.desiredPlaying,
      isLoading: this.isLoading,
      isAudioReady: this.isAudioReady,
      autoplayBlocked: this.autoplayBlocked,
      audioError: this.audioError,
      currentMs,
      durationMs,
    };
  }

  #bindAudioEvents() {
    const markReady = () => {
      if (!this.currentTrack) return;
      const trackId = this.currentTrack.id;
      const wasReady = this.isAudioReady;
      this.isAudioReady = true;
      this.isLoading = false;
      this.audioError = null;

      if (!wasReady && this.sentBufferReadyFor !== trackId) {
        this.sentBufferReadyFor = trackId;
        if (typeof this.onBufferReady === "function") {
          this.onBufferReady(trackId);
        }
      }

      if (this.pendingSync && this.pendingSync.trackId === trackId) {
        if (
          this.pendingSync.bypassBuffer ||
          this.bufferCompleteForTrack === trackId
        ) {
          this.#applyPendingSync();
        }
      }

      this.#emit("trackStateChange", this.getPlaybackSnapshot());
    };

    this.audio.addEventListener("canplay", markReady);
    this.audio.addEventListener("loadeddata", () => {
      if (this.audio.readyState >= 2) markReady();
    });

    this.audio.addEventListener("waiting", () => {
      if (!this.currentTrack) return;
      this.isLoading = true;
      this.#emit("trackStateChange", this.getPlaybackSnapshot());
    });

    this.audio.addEventListener("playing", () => {
      this.isLoading = false;
      this.autoplayBlocked = false;
      this.audioError = null;
      this.#updateMediaSession(this.currentTrack, true);
      this.#emit("autoplayBlockedChange", { blocked: false });
      this.#emit("trackStateChange", this.getPlaybackSnapshot());
    });

    this.audio.addEventListener("pause", () => {
      this.#updateMediaSession(this.currentTrack, false);
      this.#emit("trackStateChange", this.getPlaybackSnapshot());
    });

    this.audio.addEventListener("ended", () => {
      this.#updateMediaSession(this.currentTrack, false);
      this.#emit("trackStateChange", this.getPlaybackSnapshot());
    });

    this.audio.addEventListener("error", () => {
      if (!this.currentTrack || !this.audio.getAttribute("src")) return;
      if (this.audio.getAttribute("src")?.startsWith("data:")) return;
      this.isLoading = false;
      this.audioError = `Gagal memuat audio "${this.currentTrack.title}".`;
      this.#emit("trackStateChange", this.getPlaybackSnapshot());
    });
  }

  #buildStreamUrl(track) {
    const qs = new URLSearchParams({
      id: track.id,
      title: track.title || "",
      artist: track.artist || "",
      duration: String(track.duration || 0),
    });
    return `/api/stream?${qs.toString()}`;
  }

  #computeAdjustedPositionMs(basePosMs, timestampMs, isPlaying, maxSkewMs = 8000) {
    const base = Math.max(0, Number(basePosMs) || 0);
    if (!isPlaying || !timestampMs) return base;
    const rawDelta = Date.now() - Number(timestampMs);
    if (rawDelta > 0 && rawDelta <= maxSkewMs) {
      return base + rawDelta;
    }
    return base;
  }

  #seekMs(targetMs, thresholdMs = 350) {
    if (!this.currentTrack) return;
    const targetSec = Math.max(0, targetMs / 1000);
    const currentSec = this.audio.currentTime || 0;
    if (Math.abs(currentSec - targetSec) * 1000 > thresholdMs) {
      try {
        if (
          this.audio.duration &&
          Number.isFinite(this.audio.duration) &&
          targetSec >= this.audio.duration
        ) {
          this.audio.currentTime = Math.max(0, this.audio.duration - 0.5);
        } else {
          this.audio.currentTime = targetSec;
        }
      } catch {
        // Ignore if not seekable yet
      }
    }
  }

  async #safePlay() {
    try {
      await this.audio.play();
      this.autoplayBlocked = false;
      this.#emit("autoplayBlockedChange", { blocked: false });
    } catch (err) {
      if (err?.name === "NotAllowedError") {
        this.autoplayBlocked = true;
        this.#emit("autoplayBlockedChange", { blocked: true });
      }
    }
  }

  async #applyPendingSync() {
    const pending = this.pendingSync;
    if (!pending || pending.trackId !== this.currentTrack?.id) return;
    clearTimeout(this.bufferFallbackTimer);
    this.pendingSync = null;
    this.bufferingTrackId = null;
    this.bufferCompleteForTrack = null;

    this.desiredPlaying = Boolean(pending.isPlaying);
    const targetMs = this.#computeAdjustedPositionMs(
      pending.position,
      pending.serverTime,
      pending.isPlaying,
      10_000
    );

    this.#seekMs(targetMs, 300);
    if (pending.isPlaying) {
      await this.#safePlay();
    } else {
      this.audio.pause();
    }
    this.#emit("trackStateChange", this.getPlaybackSnapshot());
  }

  loadAndSyncTrack(track, { isPlaying = false, position = 0, timestamp = null, bypassBuffer = false } = {}) {
    clearTimeout(this.bufferFallbackTimer);

    if (!track || !track.id) {
      this.reset();
      return;
    }

    const sameTrack =
      this.currentTrack?.id === track.id &&
      Boolean(this.audio.getAttribute("src")) &&
      !this.audio.getAttribute("src")?.startsWith("data:");

    this.currentTrack = track;
    this.desiredPlaying = Boolean(isPlaying);
    this.audioError = null;
    this.#updateMediaSession(track, isPlaying);

    if (sameTrack) {
      const targetMs = this.#computeAdjustedPositionMs(
        position,
        timestamp,
        isPlaying,
        10_000
      );
      if (this.isAudioReady) {
        this.#seekMs(targetMs, 1000);
        if (isPlaying) {
          this.#safePlay();
        } else {
          this.audio.pause();
        }
      } else {
        this.pendingSync = {
          trackId: track.id,
          isPlaying,
          position,
          serverTime: timestamp,
          bypassBuffer: true,
        };
      }
      this.#emit("trackStateChange", this.getPlaybackSnapshot());
      return;
    }

    this.loadGen += 1;
    const activeGen = this.loadGen;
    this.isAudioReady = false;
    this.isLoading = true;
    this.sentBufferReadyFor = null;
    this.bufferingTrackId = bypassBuffer ? null : track.id;
    this.bufferCompleteForTrack = null;
    this.pendingSync = {
      trackId: track.id,
      isPlaying,
      position,
      serverTime: timestamp,
      bypassBuffer,
    };

    this.audio.pause();
    this.audio.src = this.#buildStreamUrl(track);
    this.audio.load();

    // Safety fallback if server never emits buffer_complete (e.g., joined mid-session)
    if (!bypassBuffer) {
      this.bufferFallbackTimer = setTimeout(() => {
        if (this.loadGen !== activeGen) return;
        if (this.isAudioReady && this.pendingSync?.trackId === track.id) {
          this.pendingSync.bypassBuffer = true;
          this.#applyPendingSync();
          if (typeof this.onRequestSync === "function") {
            this.onRequestSync();
          }
        }
      }, 3_500);
    }

    this.#emit("trackStateChange", this.getPlaybackSnapshot());
  }

  handleBufferComplete(trackId) {
    if (!trackId || this.currentTrack?.id !== trackId) return;
    this.bufferCompleteForTrack = trackId;
    if (this.isAudioReady && this.pendingSync?.trackId === trackId) {
      this.#applyPendingSync();
    }
  }

  async handlePlaybackAction(payload) {
    if (!payload) return;
    const { action, trackInfo, position, serverTime, queue } = payload;

    switch (action) {
      case "change_track": {
        if (trackInfo) {
          this.loadAndSyncTrack(trackInfo, {
            isPlaying: false,
            position: 0,
            timestamp: Date.now(),
            bypassBuffer: false,
          });
        }
        break;
      }

      case "play": {
        this.desiredPlaying = true;
        const pos = typeof position === "number" ? position : 0;
        if (this.bufferingTrackId && this.pendingSync) {
          this.pendingSync.isPlaying = true;
          this.pendingSync.position = pos;
          this.pendingSync.serverTime = serverTime || Date.now();
          if (
            this.isAudioReady &&
            (this.pendingSync.bypassBuffer ||
              this.bufferCompleteForTrack === this.currentTrack?.id)
          ) {
            await this.#applyPendingSync();
          }
          return;
        }

        if (!this.currentTrack || !this.isAudioReady) return;
        const wasPaused = this.audio.paused;
        const targetMs = this.#computeAdjustedPositionMs(
          pos,
          serverTime,
          true,
          5_000
        );
        // Smooth drift threshold while already playing; tighter when starting from pause
        this.#seekMs(targetMs, wasPaused ? 350 : 1200);
        if (wasPaused) {
          await this.#safePlay();
        }
        this.#emit("trackStateChange", this.getPlaybackSnapshot());
        break;
      }

      case "pause": {
        this.desiredPlaying = false;
        const pos = typeof position === "number" ? position : null;
        if (this.bufferingTrackId && this.pendingSync) {
          this.pendingSync.isPlaying = false;
          if (pos !== null) this.pendingSync.position = pos;
          if (
            this.isAudioReady &&
            (this.pendingSync.bypassBuffer ||
              this.bufferCompleteForTrack === this.currentTrack?.id)
          ) {
            await this.#applyPendingSync();
          }
          return;
        }
        this.audio.pause();
        if (pos !== null && this.isAudioReady) {
          this.#seekMs(pos, 250);
        }
        this.#emit("trackStateChange", this.getPlaybackSnapshot());
        break;
      }

      case "seek": {
        const pos = typeof position === "number" ? position : 0;
        if (this.pendingSync) {
          this.pendingSync.position = pos;
        }
        if (this.isAudioReady) {
          this.#seekMs(pos, 200);
        }
        this.#emit("trackStateChange", this.getPlaybackSnapshot());
        break;
      }

      case "set_volume": {
        if (typeof payload.volume === "number") {
          this.applyHostVolume(payload.volume);
        }
        break;
      }

      default:
        break;
    }

    void queue;
  }

  #updateMediaSession(track, isPlaying) {
    if (!("mediaSession" in navigator)) return;
    try {
      if (!track) {
        navigator.mediaSession.metadata = null;
        navigator.mediaSession.playbackState = "none";
        return;
      }
      navigator.mediaSession.metadata = new MediaMetadata({
        title: track.title,
        artist: track.artist,
        album: track.album || "Beatles Dengarkan Bersama",
        artwork: track.thumbnail
          ? [{ src: track.thumbnail, sizes: "544x544", type: "image/jpeg" }]
          : [],
      });
      navigator.mediaSession.playbackState = isPlaying ? "playing" : "paused";
    } catch {
      // Ignore MediaSession errors on unsupported browsers
    }
  }
}
