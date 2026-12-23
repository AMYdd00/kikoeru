// Audio player with Media Session API support
const Player = (() => {
  const audio = new Audio();
  const STATE_KEY = 'kikoeru-playback-state';
  const instanceId = 'p' + Math.random().toString(36).slice(2) + Date.now().toString(36);
  let queue = [];
  let currentIndex = -1;
  let currentTrack = null;
  let pendingSeek = 0;
  let pendingUserSeek = null;
  let seekDebounceTimer = 0;
  let seekRetryTimer = 0;
  let stateSaveTimer = 0;
  let restoring = false;

  // Rapid seek gestures used to issue a new media seek before the previous one
  // finished, which causes repeated disk/range reads and can leave the element
  // stuck in seeking. Coalesce them and wait for `seeked` before the next one.
  function notifyLoading(active, text) {
    if (window.app && window.app.setPlayerLoading) window.app.setPlayerLoading(active, text);
  }

  function scheduleUserSeek(seconds) {
    var duration = audio.duration || (currentTrack && currentTrack.duration) || 0;
    if (!isFinite(seconds) || !duration) return;
    seconds = Math.max(0, Math.min(seconds, duration - 0.05));
    pendingUserSeek = seconds;
    notifyLoading(true, '定位中…');
    if (seekDebounceTimer) return;
    seekDebounceTimer = setTimeout(flushUserSeek, 120);
  }

  function flushUserSeek() {
    seekDebounceTimer = 0;
    if (pendingUserSeek == null) return;
    if (audio.seeking) {
      // Wait for the in-flight seek. A retry timer guarantees that a browser
      // bug / aborted range request cannot leave the seek pending forever.
      if (!seekRetryTimer) {
        seekRetryTimer = setTimeout(function() {
          seekRetryTimer = 0;
          if (pendingUserSeek != null && audio.seeking) {
            var retryTarget = pendingUserSeek;
            pendingUserSeek = null;
            try { audio.currentTime = retryTarget; } catch (e) {}
          }
        }, 1600);
      }
      return;
    }
    var target = pendingUserSeek;
    pendingUserSeek = null;
    if (seekRetryTimer) { clearTimeout(seekRetryTimer); seekRetryTimer = 0; }
    try { audio.currentTime = target; } catch (e) {}
  }

  function clearPendingSeeks() {
    pendingUserSeek = null;
    if (seekDebounceTimer) { clearTimeout(seekDebounceTimer); seekDebounceTimer = 0; }
    if (seekRetryTimer) { clearTimeout(seekRetryTimer); seekRetryTimer = 0; }
  }

  // Cross-tab coordination: a new player tab pauses any other tab that is
  // currently playing. This mirrors the OS interruption users expect when
  // starting another track while Kikoeru is in the background.
  let playerChannel = null;
  try {
    if ('BroadcastChannel' in window) {
      playerChannel = new BroadcastChannel('kikoeru-player');
      playerChannel.onmessage = function(e) {
        if (!e.data || e.data.id === instanceId) return;
        if (e.data.type === 'play' && !audio.paused) {
          try { audio.pause(); } catch (err) {}
        }
      };
    }
  } catch (e) { playerChannel = null; }

  function announcePlay() {
    if (playerChannel) {
      try { playerChannel.postMessage({ type: 'play', id: instanceId }); } catch (e) {}
    }
  }

  function playAudio() {
    if (!currentTrack) return;
    const promise = audio.play();
    if (promise && promise.catch) {
      promise.catch(function(err) {
        var name = err && err.name ? err.name : '';
        if (name === 'AbortError') return;
        if (window.app && window.app.toast) {
          window.app.toast(name === 'NotAllowedError'
            ? '浏览器拦截了播放，请再点一次播放按钮'
            : '播放失败' + (name ? '（' + name + '）' : ''), 'error');
        }
        if (window.app && window.app.onPlayStateChange) window.app.onPlayStateChange(false);
      });
    }
  }

  function stopAudioElement() {
    try { audio.pause(); } catch (e) {}
    try { audio.removeAttribute('src'); } catch (e) {}
    try { audio.load(); } catch (e) {}
  }

  // Media Session setup for iOS lock screen / control center
  function bindAudioMediaSessionHandlers() {
    if (!('mediaSession' in navigator)) return;
    navigator.mediaSession.setActionHandler('play', () => playAudio());
    navigator.mediaSession.setActionHandler('pause', () => audio.pause());
    navigator.mediaSession.setActionHandler('previoustrack', () => prevTrack());
    navigator.mediaSession.setActionHandler('nexttrack', () => nextTrack());
    navigator.mediaSession.setActionHandler('seekto', (d) => {
      if (d.seekTime != null) scheduleUserSeek(d.seekTime);
    });
  }
  bindAudioMediaSessionHandlers();

  function serializeTrack(track) {
    if (!track || !track.hash) return null;
    return {
      hash: track.hash,
      title: track.title,
      duration: track.duration,
      workId: track.workId,
      workTitle: track.workTitle,
      coverUrl: track.coverUrl,
      lyricHash: track.lyricHash
    };
  }

  function savePlaybackState() {
    if (restoring || !currentTrack) return;
    try {
      var tracks = [];
      queue.forEach(function(t) { var s = serializeTrack(t); if (s) tracks.push(s); });
      sessionStorage.setItem(STATE_KEY, JSON.stringify({
        track: serializeTrack(currentTrack),
        tracks: tracks,
        index: currentIndex,
        time: audio.currentTime || 0,
        updatedAt: Date.now()
      }));
    } catch (e) { /* sessionStorage may be unavailable */ }
  }

  function scheduleSavePlaybackState() {
    if (restoring || !currentTrack || stateSaveTimer) return;
    stateSaveTimer = setTimeout(function() {
      stateSaveTimer = 0;
      savePlaybackState();
    }, 3000);
  }

  function clearSession() {
    try { sessionStorage.removeItem(STATE_KEY); } catch (e) {}
    if (stateSaveTimer) { clearTimeout(stateSaveTimer); stateSaveTimer = 0; }
  }

  audio.addEventListener('play', () => {
    announcePlay();
    if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'playing';
    if (window.app && window.app.onPlayStateChange) window.app.onPlayStateChange(true);
    savePlaybackState();
  });
  audio.addEventListener('pause', () => {
    if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'paused';
    if (window.app && window.app.onPlayStateChange) window.app.onPlayStateChange(false);
    savePlaybackState();
  });

  audio.addEventListener('timeupdate', () => {
    if (!currentTrack) return;
    const pct = audio.duration ? (audio.currentTime / audio.duration) * 100 : 0;
    if (window.app && window.app.updateProgress) window.app.updateProgress(pct, audio.currentTime, audio.duration);
    if ('mediaSession' in navigator && isFinite(audio.duration) && audio.duration > 0) {
      navigator.mediaSession.setPositionState({
        duration: audio.duration,
        playbackRate: audio.playbackRate,
        position: audio.currentTime
      });
    }
    scheduleSavePlaybackState();
  });

  audio.addEventListener('progress', function() {
    if (window.app && window.app.updateBuffer) window.app.updateBuffer();
  });

  audio.addEventListener('loadedmetadata', () => {
    if (pendingSeek > 0 && isFinite(audio.duration) && audio.duration > 0) {
      audio.currentTime = Math.max(0, Math.min(pendingSeek, audio.duration - 0.25));
      pendingSeek = 0;
    }
    if (currentTrack && window.app && window.app.updateProgress) {
      const dur = audio.duration || currentTrack.duration || 0;
      const cur = audio.currentTime || 0;
      window.app.updateProgress(dur ? (cur / dur) * 100 : 0, cur, dur);
    }
  });

  audio.addEventListener('seeked', function() {
    notifyLoading(false);
    savePlaybackState();
    if (pendingUserSeek != null) flushUserSeek();
  });
  audio.addEventListener('seeking', function() { notifyLoading(true, '定位中…'); });
  audio.addEventListener('waiting', function() { notifyLoading(true, '缓冲中…'); });
  audio.addEventListener('stalled', function() { notifyLoading(true, '缓冲中…'); });
  audio.addEventListener('playing', function() { notifyLoading(false); });
  audio.addEventListener('canplay', function() { if (!audio.seeking && pendingUserSeek == null) notifyLoading(false); });
  audio.addEventListener('error', function() { notifyLoading(false); });
  audio.addEventListener('ended', () => nextTrack());
  audio.addEventListener('error', () => {
    if (window.app && window.app.toast) window.app.toast('播放失败');
  });

  window.addEventListener('pagehide', savePlaybackState);
  document.addEventListener('visibilitychange', function() {
    if (document.hidden) return;
    // iOS can leave the icon state stale after returning from the background.
    if (window.app && window.app.onPlayStateChange) window.app.onPlayStateChange(!audio.paused);
    if ('mediaSession' in navigator) navigator.mediaSession.playbackState = audio.paused ? 'paused' : 'playing';
  });

  function setQueue(tracks, startIndex) {
    queue = tracks || [];
    currentIndex = startIndex || 0;
    if (queue.length > 0) loadTrack(queue[currentIndex]);
  }

  function loadTrack(track, opts) {
    if (!track) return;
    opts = opts || {};
    clearPendingSeeks();
    notifyLoading(true, '加载中…');
    // Explicitly stop the previous element before changing src. On iOS this is
    // what actually releases the old audio focus, instead of relying on the
    // implicit stop when src is reassigned.
    stopAudioElement();
    currentTrack = track;
    // Audio element can't send auth headers, pass token via query param
    const token = API.getToken();
    const streamUrl = token
      ? '/api/media/stream/' + track.hash + '?token=' + token.replace('Bearer ', '')
      : '/api/media/stream/' + track.hash;
    pendingSeek = opts.startTime || 0;
    audio.src = streamUrl;
    audio.load();
    if (opts.autoplay !== false) {
      playAudio();
    }
    updateMediaSession(track);
    if (window.app && window.app.onTrackChange) window.app.onTrackChange(track);
    savePlaybackState();
  }

  function updateMediaSession(track) {
    if (!('mediaSession' in navigator)) return;
    bindAudioMediaSessionHandlers();
    navigator.mediaSession.metadata = new MediaMetadata({
      title: track.title || 'Unknown',
      artist: track.workTitle || 'Kikoeru',
      album: track.workTitle || '',
      artwork: track.coverUrl ? [{ src: track.coverUrl, sizes: '512x512', type: 'image/jpeg' }] : []
    });
    navigator.mediaSession.playbackState = audio.paused ? 'paused' : 'playing';
  }

  function togglePlay() {
    if (!currentTrack) return;
    if (audio.paused) {
      playAudio();
    } else {
      audio.pause();
    }
  }

  function nextTrack() {
    if (queue.length === 0) return;
    currentIndex = (currentIndex + 1) % queue.length;
    loadTrack(queue[currentIndex]);
  }

  function prevTrack() {
    if (queue.length === 0) return;
    currentIndex = (currentIndex - 1 + queue.length) % queue.length;
    loadTrack(queue[currentIndex]);
  }

  function seekToTime(seconds) {
    scheduleUserSeek(seconds);
  }

  function seek(pct) {
    var duration = audio.duration || (currentTrack && currentTrack.duration) || 0;
    if (!duration) return;
    scheduleUserSeek((pct / 100) * duration);
  }

  function stop() {
    clearSession();
    clearPendingSeeks();
    currentTrack = null;
    queue = [];
    currentIndex = -1;
    pendingSeek = 0;
    stopAudioElement();
    notifyLoading(false);
    if (window.app && window.app.onPlayStateChange) window.app.onPlayStateChange(false);
  }

  function restoreSession() {
    let raw = null;
    try { raw = sessionStorage.getItem(STATE_KEY); } catch (e) { return false; }
    if (!raw) return false;
    let saved;
    try { saved = JSON.parse(raw); } catch (e) { return false; }
    if (!saved || !saved.track || !saved.track.hash) return false;
    if (saved.updatedAt && Date.now() - saved.updatedAt > 24 * 60 * 60 * 1000) {
      clearSession();
      return false;
    }
    let tracks = Array.isArray(saved.tracks) && saved.tracks.length ? saved.tracks : [saved.track];
    let idx = (typeof saved.index === 'number' && saved.index >= 0 && saved.index < tracks.length) ? saved.index : 0;
    if (!tracks[idx] || tracks[idx].hash !== saved.track.hash) {
      idx = -1;
      for (let i = 0; i < tracks.length; i++) {
        if (tracks[i] && tracks[i].hash === saved.track.hash) { idx = i; break; }
      }
      if (idx < 0) { tracks = [saved.track]; idx = 0; }
    }
    tracks = tracks.map(function(t) {
      if (!t) return t;
      var copy = Object.assign({}, t);
      if (copy.workId) copy.coverUrl = API.getCoverUrl(copy.workId, 'main');
      return copy;
    });
    queue = tracks;
    currentIndex = idx;
    restoring = true;
    try {
      loadTrack(queue[currentIndex], { autoplay: false, startTime: saved.time || 0 });
    } finally {
      restoring = false;
    }
    return true;
  }

  return {
    setQueue, togglePlay, nextTrack, prevTrack, seek, seekToTime, restoreSession, clearSession, stop,
    get isPlaying() { return !audio.paused; },
    get isSeeking() { return !!(audio.seeking || pendingUserSeek != null); },
    get currentTrack() { return currentTrack; },
    get currentTime() { return audio.currentTime || 0; },
    get duration() { return audio.duration || 0; },
    get bufferedRanges() {
      try {
        var ranges = audio.buffered, out = [];
        if (!ranges) return out;
        for (var i = 0; i < ranges.length; i++) {
          out.push({ start: ranges.start(i), end: ranges.end(i) });
        }
        return out;
      } catch (e) { return []; }
    },
    get bufferedEnd() {
      try {
        var ranges = audio.buffered;
        if (!ranges || !ranges.length) return 0;
        var t = audio.currentTime || 0;
        // Prefer the range containing the current playhead; fall back to the
        // furthest loaded range so seeking still shows the filled buffer.
        for (var i = 0; i < ranges.length; i++) {
          if (t >= ranges.start(i) - 0.5 && t <= ranges.end(i) + 0.5) return ranges.end(i);
        }
        return ranges.end(ranges.length - 1);
      } catch (e) { return 0; }
    },
    get currentIndex() { return currentIndex; },
    get queue() { return queue; },
  };
})();
