import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { audioEngine } from '../services/player';
import { recordHistory } from '../services/db';
import { syncMediaSession, updateMediaPosition } from '../services/mediaSession';
import { jamService } from '../services/jamService';

let isApplyingRemoteJamSync = false;
let lastLocalControlAt = 0;
let lastRemoteSyncAt = 0;
let lastAutoSeekAt = 0;
let lastTrackLoadAt = 0;
let lastSeenHostHeartbeat = null;
let activeExpansionToken = 0;
let activeExpansionPromise = null;

// Drift tolerance & cooldown tuned so normal buffering/jitter never triggers 4-second seek loops
const HEARTBEAT_DRIFT_SEEK_SEC = 4.5;
const HEARTBEAT_SEEK_COOLDOWN_MS = 8000;
const HEARTBEAT_CONTROL_GRACE_MS = 5000;
const TRACK_LOAD_GRACE_MS = 4000;

export const usePlayerStore = create(
  persist(
    (set, get) => {
      // Wire Jam Sync Command Callback
      jamService.onSyncCommandCallback = (command, data) => {
        if (command === 'GET_CURRENT_STATE') {
          return {
            currentTrack: get().currentTrack,
            isPlaying: get().isPlaying,
            currentTime: get().currentTime,
            queue: get().queue,
          };
        }

        if (command === 'APPLY_SYNC_STATE') {
          isApplyingRemoteJamSync = true;
          lastRemoteSyncAt = Date.now();
          try {
            const { currentTrack, isPlaying, currentTime, queue } = data;
            const targetTime = currentTime || 0;

            if (queue && Array.isArray(queue) && queue.length > 0) {
              set({ queue });
            }

            if (currentTrack && currentTrack.id) {
              const activeId = audioEngine.currentVideoId || get().currentTrack?.id;
              if (activeId === currentTrack.id) {
                // Song already loaded in audio engine/buffer: align state smoothly without reloading
                audioEngine.currentVideoId = currentTrack.id;
                if (isPlaying) {
                  audioEngine.resume(true);
                  if (Math.abs(get().currentTime - targetTime) > 3.5) {
                    audioEngine.seek(targetTime);
                  }
                } else {
                  audioEngine.pause();
                  if (Math.abs(get().currentTime - targetTime) > 3.5) {
                    audioEngine.seek(targetTime);
                  }
                }
                set({ currentTrack, isPlaying: Boolean(isPlaying), currentTime: targetTime, isLoading: false });
              } else {
                get().playTrack(currentTrack, queue || [currentTrack], targetTime);
                if (!isPlaying) {
                  audioEngine.pause();
                  set({ isPlaying: false, isLoading: false, currentTime: targetTime });
                  setTimeout(() => {
                    if (!get().isPlaying) {
                      audioEngine.pause();
                    }
                  }, 350);
                }
              }
            }
          } finally {
            isApplyingRemoteJamSync = false;
          }
          return;
        }

        if (command === 'APPLY_HEARTBEAT') {
          const {
            trackId,
            currentTrack: hostTrack,
            isPlaying: hostPlaying,
            currentTime: hostTime,
            isTimeStalled,
            sentAt,
          } = data;
          const resolvedTrackId = hostTrack?.id || trackId;
          if (!resolvedTrackId) return;

          const now = Date.now();

          // Ignore heartbeats shortly after any local or remote action so controls settle smoothly
          if (now - lastLocalControlAt < HEARTBEAT_CONTROL_GRACE_MS) return;
          if (now - lastRemoteSyncAt < HEARTBEAT_CONTROL_GRACE_MS) return;

          // Detect stalled/frozen host clock on the receiver side too (works even with older host APKs!)
          let hostClockFrozen = Boolean(isTimeStalled);
          if (
            hostPlaying &&
            typeof hostTime === 'number' &&
            lastSeenHostHeartbeat &&
            lastSeenHostHeartbeat.trackId === resolvedTrackId &&
            lastSeenHostHeartbeat.isPlaying
          ) {
            const elapsedSec = (now - lastSeenHostHeartbeat.receivedAt) / 1000;
            const hostAdvancedSec = hostTime - lastSeenHostHeartbeat.time;
            if (elapsedSec >= 2.0 && hostAdvancedSec < 0.5) {
              hostClockFrozen = true;
            }
          }
          lastSeenHostHeartbeat = {
            trackId: resolvedTrackId,
            isPlaying: Boolean(hostPlaying),
            time: typeof hostTime === 'number' ? hostTime : 0,
            receivedAt: now,
          };

          const { currentTrack, isPlaying: localPlaying, isLoading } = get();
          // Small safe transit compensation only if clocks agree closely (0..2.5s)
          const rawTransitMs = typeof sentAt === 'number' ? now - sentAt : 0;
          const transitSec = hostPlaying && rawTransitMs >= 0 && rawTransitMs <= 2500 ? rawTransitMs / 1000 : 0;
          const targetTime = (typeof hostTime === 'number' ? hostTime : 0) + transitSec;

          // 1. Self-heal track mismatch (if a TRACK_CHANGE packet was missed while offline/locked)
          if (!currentTrack || currentTrack.id !== resolvedTrackId) {
            if (hostTrack && hostTrack.id) {
              isApplyingRemoteJamSync = true;
              lastRemoteSyncAt = now;
              lastTrackLoadAt = now;
              try {
                get().playTrack(hostTrack, get().queue.length > 0 ? get().queue : [hostTrack], targetTime);
                if (!hostPlaying) {
                  audioEngine.pause();
                  set({ isPlaying: false, isLoading: false, currentTime: targetTime });
                }
              } finally {
                isApplyingRemoteJamSync = false;
              }
            }
            return;
          }

          // 2. Self-heal play/pause mismatch (skip if host clock looks stalled/buffering)
          if (Boolean(hostPlaying) !== Boolean(localPlaying) && !hostClockFrozen) {
            isApplyingRemoteJamSync = true;
            lastRemoteSyncAt = now;
            try {
              if (hostPlaying) {
                audioEngine.currentVideoId = resolvedTrackId;
                audioEngine.resume(true);
                const localTime = audioEngine.getCurrentTime() || get().currentTime || 0;
                if (
                  now - lastAutoSeekAt > HEARTBEAT_SEEK_COOLDOWN_MS &&
                  Math.abs(localTime - targetTime) > HEARTBEAT_DRIFT_SEEK_SEC
                ) {
                  lastAutoSeekAt = now;
                  audioEngine.seek(targetTime);
                  set({ currentTime: targetTime });
                }
                set({ isPlaying: true });
              } else {
                audioEngine.pause();
                set({ isPlaying: false });
              }
            } finally {
              isApplyingRemoteJamSync = false;
            }
            return;
          }

          // 3. Smooth position drift sync (NEVER seek to a frozen/stalled host or rapidly in a loop!)
          if (
            hostPlaying &&
            localPlaying &&
            !isLoading &&
            !hostClockFrozen &&
            now - lastTrackLoadAt > TRACK_LOAD_GRACE_MS &&
            now - lastAutoSeekAt > HEARTBEAT_SEEK_COOLDOWN_MS &&
            typeof hostTime === 'number'
          ) {
            const localTime = audioEngine.getCurrentTime() || get().currentTime || 0;
            if (Math.abs(localTime - targetTime) > HEARTBEAT_DRIFT_SEEK_SEC) {
              lastAutoSeekAt = now;
              audioEngine.seek(targetTime);
              set({ currentTime: targetTime });
            }
          }
          return;
        }

        if (command === 'REMOTE_PLAY') {
          isApplyingRemoteJamSync = true;
          lastRemoteSyncAt = Date.now();
          try {
            const currentTrack = get().currentTrack;
            const targetTrack = data.track || currentTrack;
            const targetTrackId = data.trackId || targetTrack?.id;
            const localTime = audioEngine.getCurrentTime() || get().currentTime || 0;
            const targetTime = data.currentTime !== undefined ? data.currentTime : localTime;

            const activeId = audioEngine.currentVideoId || currentTrack?.id;

            // If audio engine has not loaded this track yet, load and play it
            if (targetTrackId && targetTrackId !== activeId) {
              lastTrackLoadAt = Date.now();
              if (targetTrack) {
                get().playTrack(targetTrack, get().queue, targetTime);
              } else {
                audioEngine.playTrack(targetTrackId, targetTime);
              }
            } else {
              // ⚡ Instant in-memory resume (0ms latency, keep pre-buffered audio)
              audioEngine.currentVideoId = targetTrackId || activeId;
              audioEngine.resume(true);

              // Only seek if meaningfully out of sync (> 4.5s) to avoid stutter jump-backs
              if (targetTime !== undefined && Math.abs(localTime - targetTime) > HEARTBEAT_DRIFT_SEEK_SEC) {
                lastAutoSeekAt = Date.now();
                audioEngine.seek(targetTime);
              }
            }
            set({ isPlaying: true, ...(targetTrack ? { currentTrack: targetTrack } : {}) });
          } finally {
            isApplyingRemoteJamSync = false;
          }
          return;
        }

        if (command === 'REMOTE_PAUSE') {
          isApplyingRemoteJamSync = true;
          lastRemoteSyncAt = Date.now();
          try {
            // ⚡ Zero-Latency Instant Pause on all devices
            audioEngine.pause();
            set({ isPlaying: false });
            if (data.currentTime !== undefined) {
              set({ currentTime: data.currentTime });
            }
          } finally {
            isApplyingRemoteJamSync = false;
          }
          return;
        }

        if (command === 'REMOTE_SEEK') {
          isApplyingRemoteJamSync = true;
          lastRemoteSyncAt = Date.now();
          try {
            audioEngine.seek(data.currentTime);
            set({ currentTime: data.currentTime });
          } finally {
            isApplyingRemoteJamSync = false;
          }
          return;
        }

        if (command === 'REMOTE_TRACK_CHANGE') {
          isApplyingRemoteJamSync = true;
          lastRemoteSyncAt = Date.now();
          try {
            if (data.track) {
              get().playTrack(data.track, data.queue || get().queue, data.startSeconds || 0);
            }
          } finally {
            isApplyingRemoteJamSync = false;
          }
          return;
        }

        if (command === 'REMOTE_QUEUE_UPDATE') {
          isApplyingRemoteJamSync = true;
          try {
            if (data.queue && Array.isArray(data.queue)) {
              set({ queue: data.queue });
            }
          } finally {
            isApplyingRemoteJamSync = false;
          }
          return;
        }
      };

      // Wire audio engine listeners
      audioEngine.onStateChange = (stateStr) => {
        if (stateStr === 'buffering') {
          set({ isLoading: true });
          return;
        }
        if (stateStr === 'idle') {
          set({ isLoading: false });
          return;
        }

        const isPlaying = stateStr === 'playing';
        set({
          isPlaying,
          isLoading: false,
        });

        syncMediaSession({
          track: get().currentTrack,
          isPlaying,
          onPlay: () => get().resumePlayback(),
          onPause: () => get().pausePlayback(),
          onSkipNext: () => get().skipNext(),
          onSkipPrev: () => get().skipPrev(),
          onSeek: (s) => get().seek(s),
        });

        if (stateStr === 'ended') {
          // When in a Jam session, only the host automatically triggers skipNext when a track finishes
          // This prevents multiple connected devices from racing and skipping songs ahead
          if (!jamService.roomCode || jamService.role === 'host') {
            get().skipNext();
          }
        }
      };

      audioEngine.onProgress = (currentTime, duration) => {
        const validDuration = duration || get().duration || 210;
        set({
          currentTime,
          duration: validDuration,
        });

        updateMediaPosition(currentTime, validDuration);

        // Gapless Pre-Buffering & Queue Expansion: Cue next track and expand recommendations
        if (validDuration > 0 && currentTime / validDuration > 0.65) {
          const { queue, currentIndex, currentTrack } = get();
          if (queue && queue[currentIndex + 1]) {
            audioEngine.cueNextTrack(queue[currentIndex + 1].id);
          }
          if (queue.length - currentIndex <= 4 && currentTrack) {
            get().expandInfiniteQueue(currentTrack);
          }
        }
      };

      return {
        currentTrack: null,
        queue: [],
        currentIndex: -1,
        isPlaying: false,
        isLoading: false,
        currentTime: 0,
        duration: 0,
        volume: 80,
        isMuted: false,
        isShuffle: false,
        repeatMode: 'off', // 'off' | 'one' | 'all'
        isExpanded: false,
        lyricFont: 'jakarta', // 'jakarta' | 'sora' | 'syne' | 'space' | 'outfit'
        setLyricFont: (lyricFont) => set({ lyricFont }),

        addToQueue: (track) => {
          if (!track || !track.id) return;
          const currentQueue = get().queue;
          const currentTrack = get().currentTrack;

          if (!currentTrack) {
            get().playTrack(track, [track]);
            return;
          }

          if (currentQueue.some(t => t.id === track.id)) {
            return;
          }

          const updatedQueue = [...currentQueue, track];
          set({ queue: updatedQueue });

          if (!isApplyingRemoteJamSync && jamService.roomCode && (jamService.role === 'host' || jamService.allowGuestControl)) {
            jamService.broadcastQueueUpdate(updatedQueue);
          }
        },

        removeFromQueue: (index) => {
          const { queue, currentIndex } = get();
          if (index < 0 || index >= queue.length) return;

          const updatedQueue = queue.filter((_, idx) => idx !== index);
          let newCurrentIndex = currentIndex;

          if (index < currentIndex) {
            newCurrentIndex = currentIndex - 1;
          } else if (index === currentIndex) {
            if (updatedQueue.length > 0) {
              const nextIndex = index < updatedQueue.length ? index : 0;
              get().playTrack(updatedQueue[nextIndex], updatedQueue);
              return;
            } else {
              set({ queue: [], currentTrack: null, currentIndex: -1, isPlaying: false });
              return;
            }
          }

          set({ queue: updatedQueue, currentIndex: newCurrentIndex });

          if (!isApplyingRemoteJamSync && jamService.roomCode && (jamService.role === 'host' || jamService.allowGuestControl)) {
            jamService.broadcastQueueUpdate(updatedQueue);
          }
        },

        moveQueueItem: (fromIndex, toIndex) => {
          const { queue, currentIndex } = get();
          if (fromIndex < 0 || fromIndex >= queue.length || toIndex < 0 || toIndex >= queue.length) return;
          if (fromIndex === toIndex) return;

          const updatedQueue = [...queue];
          const [movedTrack] = updatedQueue.splice(fromIndex, 1);
          updatedQueue.splice(toIndex, 0, movedTrack);

          let newCurrentIndex = currentIndex;
          if (currentIndex === fromIndex) {
            newCurrentIndex = toIndex;
          } else if (fromIndex < currentIndex && toIndex >= currentIndex) {
            newCurrentIndex = currentIndex - 1;
          } else if (fromIndex > currentIndex && toIndex <= currentIndex) {
            newCurrentIndex = currentIndex + 1;
          }

          set({ queue: updatedQueue, currentIndex: newCurrentIndex });

          if (!isApplyingRemoteJamSync && jamService.roomCode && (jamService.role === 'host' || jamService.allowGuestControl)) {
            jamService.broadcastQueueUpdate(updatedQueue);
          }
        },


        playTrack: async (track, newQueue = null, startSeconds = 0) => {
          if (!track || !track.id) return;

          let queue = get().queue;
          let currentIndex = get().currentIndex;

          if (newQueue && newQueue.length > 0) {
            activeExpansionToken++;
            activeExpansionPromise = null;
            queue = newQueue;
            currentIndex = queue.findIndex(t => t.id === track.id);
            if (currentIndex === -1) {
              queue = [track, ...newQueue];
              currentIndex = 0;
            }
          } else if (!queue.some(t => t.id === track.id)) {
            queue = [...queue, track];
            currentIndex = queue.length - 1;
          } else {
            currentIndex = queue.findIndex(t => t.id === track.id);
          }

          set({
            currentTrack: track,
            queue,
            currentIndex,
            isPlaying: true,
            isLoading: true,
            currentTime: startSeconds,
          });

          lastTrackLoadAt = Date.now();
          lastAutoSeekAt = 0;
          audioEngine.playTrack(track.id, startSeconds);
          recordHistory(track);

          // Broadcast to Jam if active
          if (!isApplyingRemoteJamSync && jamService.roomCode && (jamService.role === 'host' || jamService.allowGuestControl)) {
            lastLocalControlAt = Date.now();
            jamService.broadcastTrackChange(track, queue, startSeconds);
          }

          syncMediaSession({
            track,
            isPlaying: true,
            onPlay: () => get().resumePlayback(),
            onPause: () => get().pausePlayback(),
            onSkipNext: () => get().skipNext(),
            onSkipPrev: () => get().skipPrev(),
            onSeek: (s) => get().seek(s),
          });

          // Cue next track in buffer if available for 0ms gapless skip
          if (queue[currentIndex + 1]) {
            audioEngine.cueNextTrack(queue[currentIndex + 1].id);
          }

          // ♾️ Infinite Auto-Queue: Expand radio recommendations in background if queue is near end
          if (queue.length - currentIndex <= 5) {
            get().expandInfiniteQueue(track);
          }
        },

        expandInfiniteQueue: async (seedTrack) => {
          if (!seedTrack || !seedTrack.id) return;
          if (activeExpansionPromise) return activeExpansionPromise;

          const myToken = activeExpansionToken;
          let promiseRef;
          promiseRef = (async () => {
            try {
              const { fetchTrackRadio, searchSongs, isValidAudioSong } = await import('../services/catalog');

              // 1. Primary track's YTM Radio (RDAMVM studio audio graph)
              let recommendedTracks = await fetchTrackRadio(seedTrack.id);

              if (myToken !== activeExpansionToken) return;

              let currentQueue = get().queue;
              let existingIds = new Set(currentQueue.map(q => q.id));

              let newTracks = (recommendedTracks || []).filter(
                r => r && r.id && !existingIds.has(r.id) && isValidAudioSong(r) && r.artworkUrl && r.artworkUrl.length > 15
              );

              // 2. Tail-seed Radio fallback when playing deep in an existing radio queue
              const tailTrack = currentQueue[currentQueue.length - 1];
              if (newTracks.length < 4 && tailTrack && tailTrack.id && tailTrack.id !== seedTrack.id) {
                const tailRadio = await fetchTrackRadio(tailTrack.id);
                if (myToken !== activeExpansionToken) return;
                const moreTracks = (tailRadio || []).filter(
                  r => r && r.id && !existingIds.has(r.id) && !newTracks.some(n => n.id === r.id) && isValidAudioSong(r)
                );
                newTracks = [...newTracks, ...moreTracks];
              }

              // 3. Cohesive artist fallback only if radio yields nothing new
              if (newTracks.length === 0 && seedTrack.artistName) {
                const primaryArtist = seedTrack.artistName.split(/[,&]/)[0].trim();
                const artistTracks = await searchSongs(primaryArtist);
                if (myToken !== activeExpansionToken) return;
                newTracks = (artistTracks || []).filter(
                  r => r && r.id && !existingIds.has(r.id) && isValidAudioSong(r)
                );
              }

              // Re-check token before mutating store so old tracks never contaminate a newly started song
              if (myToken !== activeExpansionToken) return;

              if (newTracks.length > 0) {
                currentQueue = get().queue;
                existingIds = new Set(currentQueue.map(q => q.id));
                const dedupedNew = newTracks.filter(t => !existingIds.has(t.id)).slice(0, 25);
                if (dedupedNew.length === 0) return;

                const updatedQueue = [...currentQueue, ...dedupedNew];
                set({ queue: updatedQueue });

                const currIdx = get().currentIndex;
                if (updatedQueue[currIdx + 1]) {
                  audioEngine.cueNextTrack(updatedQueue[currIdx + 1].id);
                }

                // Sync auto-expanded queue with Jam room listeners
                if (!isApplyingRemoteJamSync && jamService.roomCode && (jamService.role === 'host' || jamService.allowGuestControl)) {
                  jamService.broadcastQueueUpdate(updatedQueue);
                }
              }
            } catch (e) {
              console.error('Failed to expand infinite queue:', e);
            } finally {
              if (activeExpansionPromise === promiseRef) {
                activeExpansionPromise = null;
              }
            }
          })();

          activeExpansionPromise = promiseRef;
          return activeExpansionPromise;
        },

        pausePlayback: () => {
          const { currentTrack, isPlaying } = get();
          if (!currentTrack) return;
          if (!isPlaying && !audioEngine.isCurrentlyPlaying) return;

          const currentTime = audioEngine.getCurrentTime() || get().currentTime || 0;
          audioEngine.pause();
          set({ isPlaying: false, isLoading: false, currentTime });
          if (!isApplyingRemoteJamSync && jamService.roomCode && (jamService.role === 'host' || jamService.allowGuestControl)) {
            lastLocalControlAt = Date.now();
            jamService.broadcastPause(currentTime, currentTrack);
          }
        },

        resumePlayback: () => {
          const { currentTrack, isPlaying } = get();
          if (!currentTrack) return;
          if (isPlaying && audioEngine.isCurrentlyPlaying && audioEngine.currentVideoId === currentTrack.id) return;

          const currentTime = audioEngine.getCurrentTime() || get().currentTime || 0;
          if (audioEngine.currentVideoId !== currentTrack.id) {
            audioEngine.playTrack(currentTrack.id, currentTime || 0);
          } else {
            audioEngine.resume(true);
          }
          set({ isPlaying: true, currentTime });
          syncMediaSession({
            track: currentTrack,
            isPlaying: true,
            onPlay: () => get().resumePlayback(),
            onPause: () => get().pausePlayback(),
            onSkipNext: () => get().skipNext(),
            onSkipPrev: () => get().skipPrev(),
            onSeek: (s) => get().seek(s),
          });
          if (!isApplyingRemoteJamSync && jamService.roomCode && (jamService.role === 'host' || jamService.allowGuestControl)) {
            lastLocalControlAt = Date.now();
            jamService.broadcastPlay(currentTime, currentTrack);
          }
        },

        togglePlayPause: () => {
          const { isPlaying, currentTrack } = get();
          if (!currentTrack) return;

          if (isPlaying || audioEngine.isCurrentlyPlaying) {
            get().pausePlayback();
          } else {
            get().resumePlayback();
          }
        },

        seek: (seconds) => {
          audioEngine.seek(seconds);
          set({ currentTime: seconds });
          if (!isApplyingRemoteJamSync && jamService.roomCode && (jamService.role === 'host' || jamService.allowGuestControl)) {
            lastLocalControlAt = Date.now();
            jamService.broadcastSeek(seconds);
          }
        },

        setVolume: (volume) => {
          audioEngine.setVolume(volume);
          set({ volume, isMuted: volume === 0 });
        },

        toggleMute: () => {
          const { isMuted, volume } = get();
          if (isMuted) {
            audioEngine.setVolume(80);
            set({ isMuted: false, volume: 80 });
          } else {
            audioEngine.setVolume(0);
            set({ isMuted: true });
          }
        },

        skipNext: async () => {
          const { queue, currentIndex, isShuffle, repeatMode, playTrack, currentTrack } = get();
          if (queue.length === 0) return;

          if (repeatMode === 'one') {
            audioEngine.seek(0);
            audioEngine.resume();
            return;
          }

          let nextIndex = currentIndex + 1;
          if (isShuffle) {
            nextIndex = Math.floor(Math.random() * queue.length);
          }

          if (nextIndex < queue.length) {
            playTrack(queue[nextIndex]);
          } else if (repeatMode === 'all') {
            playTrack(queue[0]);
          } else {
            // Reached end of queue: await any in-flight or new AI track radio expansion
            if (currentTrack) {
              await get().expandInfiniteQueue(currentTrack);
              const updatedQueue = get().queue;
              if (nextIndex < updatedQueue.length) {
                playTrack(updatedQueue[nextIndex]);
                return;
              }
            }
            // Continuous Loop: If no new recommendations available, loop back to the start of the queue so music never stops
            const finalQueue = get().queue;
            if (finalQueue.length > 0) {
              playTrack(finalQueue[0]);
            } else {
              set({ isPlaying: false, currentTime: 0 });
            }
          }
        },

        skipPrev: () => {
          const { queue, currentIndex, currentTime, playTrack } = get();
          if (queue.length === 0) return;

          if (currentTime > 5) {
            audioEngine.seek(0);
            return;
          }

          let prevIndex = currentIndex - 1;
          if (prevIndex < 0) {
            prevIndex = queue.length - 1;
          }

          if (prevIndex >= 0 && prevIndex < queue.length) {
            playTrack(queue[prevIndex]);
          }
        },

        toggleShuffle: () => {
          set((state) => ({ isShuffle: !state.isShuffle }));
        },

        cycleRepeatMode: () => {
          const modes = ['off', 'all', 'one'];
          const current = get().repeatMode;
          const nextMode = modes[(modes.indexOf(current) + 1) % modes.length];
          set({ repeatMode: nextMode });
        },

        cyclePlaybackMode: () => {
          const { isShuffle, repeatMode } = get();
          if (!isShuffle && repeatMode === 'off') {
            set({ isShuffle: true, repeatMode: 'all' });
          } else if (isShuffle) {
            set({ isShuffle: false, repeatMode: 'all' });
          } else if (repeatMode === 'all') {
            set({ isShuffle: false, repeatMode: 'one' });
          } else {
            set({ isShuffle: false, repeatMode: 'off' });
          }
        },

        setExpanded: (isExpanded) => set({ isExpanded }),
      };
    },
    {
      name: 'dolce-player-state-persistence',
      partialize: (state) => ({
        currentTrack: state.currentTrack,
        queue: state.queue,
        currentIndex: state.currentIndex,
        currentTime: state.currentTime,
        duration: state.duration,
        volume: state.volume,
        isMuted: state.isMuted,
        isShuffle: state.isShuffle,
        repeatMode: state.repeatMode,
        lyricFont: state.lyricFont,
      }),
      onRehydrateStorage: () => (state) => {
        if (state && state.currentTrack) {
          state.isPlaying = false;
          syncMediaSession({
            track: state.currentTrack,
            isPlaying: false,
            onPlay: () => state.resumePlayback(),
            onPause: () => state.pausePlayback(),
            onSkipNext: () => state.skipNext(),
            onSkipPrev: () => state.skipPrev(),
            onSeek: (s) => state.seek(s),
          });
        }
      },
    }
  )
);

if (typeof window !== 'undefined') {
  window.usePlayerStore = usePlayerStore;
}
