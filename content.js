(() => {
  'use strict';

  if (window.__pkuVideoRecoveryInstalled) return;
  window.__pkuVideoRecoveryInstalled = true;

  const PREFIX = '[教学网视频自动恢复]';
  const STORAGE_KEY = 'pku-video-recovery-state';
  const CHECK_INTERVAL_MS = 2000;
  const STALL_AFTER_MS = 9000;
  const ACTION_COOLDOWN_MS = 15000;
  const ACTIVE_REQUEST_STALE_MS = 25000;
  const PREFETCH_AHEAD_SECONDS = 600;
  const PREFETCH_MAX_BYTES = 200 * 1024 * 1024;
  const players = new Set();
  const videoStates = new WeakMap();
  const sourceBuffers = new WeakMap();
  const mediaSourceByUrl = new Map();
  const requestUrls = new WeakMap();
  const activeMediaRequests = new Map();
  const prefetchedSegments = new Map();
  let toastTimer = null;
  let recoveryInProgressUntil = 0;
  let playlistCache = null;
  let prefetchBusy = false;
  let prefetchInFlight = null;
  let prefetchedBytes = 0;
  let lastPrefetchError = null;
  let prefetchFailureCount = 0;
  let prefetchRetryAfter = 0;

  function log(...args) {
    console.log(PREFIX, ...args);
  }

  function warn(...args) {
    console.warn(PREFIX, ...args);
  }

  function formatTime(seconds) {
    if (!Number.isFinite(seconds)) return '未知位置';
    const total = Math.max(0, Math.floor(seconds));
    const h = String(Math.floor(total / 3600)).padStart(2, '0');
    const m = String(Math.floor((total % 3600) / 60)).padStart(2, '0');
    const s = String(total % 60).padStart(2, '0');
    return `${h}:${m}:${s}`;
  }

  function showToast(message) {
    let toast = document.getElementById('__pku_video_recovery_toast');
    if (!toast && document.documentElement) {
      toast = document.createElement('div');
      toast.id = '__pku_video_recovery_toast';
      toast.style.cssText = [
        'position:fixed', 'right:18px', 'bottom:72px', 'z-index:2147483647',
        'max-width:360px', 'padding:10px 14px', 'border-radius:8px',
        'background:rgba(20,24,32,.92)', 'color:#fff', 'font:13px/1.5 sans-serif',
        'box-shadow:0 4px 18px rgba(0,0,0,.25)', 'pointer-events:none',
        'opacity:0', 'transition:opacity .2s'
      ].join(';');
      document.documentElement.appendChild(toast);
    }
    if (!toast) return;
    toast.textContent = message;
    toast.style.opacity = '1';
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toast.style.opacity = '0';
    }, 4500);
  }

  function registerPlayer(player) {
    if (!player || (typeof player !== 'object' && typeof player !== 'function')) return;
    players.add(player);
    log('已捕获播放器实例', player);
  }

  function hookPlayerConstructor(name) {
    let current;
    const existing = Object.getOwnPropertyDescriptor(window, name);
    if (existing && !existing.configurable) return;
    if (existing && 'value' in existing) current = existing.value;

    Object.defineProperty(window, name, {
      configurable: true,
      enumerable: existing ? existing.enumerable : true,
      get() {
        return current;
      },
      set(value) {
        if (typeof value !== 'function' || value.prototype?.__pkuRecoveryWrapped) {
          current = value;
          return;
        }
        try {
          const wrapped = new Proxy(value, {
            construct(target, args, newTarget) {
              const instance = Reflect.construct(target, args, newTarget);
              registerPlayer(instance);
              return instance;
            }
          });
          Object.defineProperty(wrapped.prototype, '__pkuRecoveryWrapped', {
            value: true,
            configurable: false
          });
          current = wrapped;
          log(`已接管 ${name} 构造器`);
        } catch (error) {
          current = value;
          warn(`接管 ${name} 失败`, error);
        }
      }
    });

    if (typeof current === 'function') window[name] = current;
  }

  function hookMediaSource() {
    const mediaSourceClass = window.MediaSource || window.WebKitMediaSource;
    if (!mediaSourceClass) return;
    if (mediaSourceClass.prototype?.addSourceBuffer) {
      const originalAdd = mediaSourceClass.prototype.addSourceBuffer;
      mediaSourceClass.prototype.addSourceBuffer = function (...args) {
        const buffer = originalAdd.apply(this, args);
        let buffers = sourceBuffers.get(this);
        if (!buffers) {
          buffers = new Set();
          sourceBuffers.set(this, buffers);
        }
        buffers.add(buffer);
        return buffer;
      };
    }

    const originalCreateObjectUrl = URL.createObjectURL;
    URL.createObjectURL = function (object) {
      const url = originalCreateObjectUrl.call(this, object);
      if (object instanceof mediaSourceClass) mediaSourceByUrl.set(url, object);
      return url;
    };
  }

  function hookMediaRequests() {
    const originalOpen = XMLHttpRequest.prototype.open;
    const originalSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (method, url, ...args) {
      requestUrls.set(this, { method, url: String(url) });
      return originalOpen.call(this, method, url, ...args);
    };
    XMLHttpRequest.prototype.send = function (...args) {
      const requestUrl = requestUrls.get(this)?.url || '';
      if (!/segment_\d+\.ts(?:$|\?)/.test(requestUrl)) {
        return originalSend.apply(this, args);
      }
      const now = Date.now();
      const request = {
        url: requestUrl,
        startedAt: now,
        lastProgress: now,
        loaded: 0,
        total: 0
      };
      activeMediaRequests.set(this, request);
      this.addEventListener('progress', event => {
        request.lastProgress = Date.now();
        request.loaded = event.loaded || 0;
        request.total = event.total || 0;
      });
      this.addEventListener('readystatechange', () => {
        if (this.readyState === 2) request.lastProgress = Date.now();
      });
      this.addEventListener('loadend', () => {
        activeMediaRequests.delete(this);
      }, { once: true });
      try {
        return originalSend.apply(this, args);
      } catch (error) {
        activeMediaRequests.delete(this);
        throw error;
      }
    };
  }

  function getActiveMediaRequest() {
    let latest = null;
    for (const request of activeMediaRequests.values()) {
      if (!latest || request.lastProgress > latest.lastProgress) latest = request;
    }
    return latest;
  }

  async function getPlaylist() {
    const player = getPublicPlayer();
    const url = player?.playervars?.url;
    if (!url || !/\.m3u8(?:$|\?)/.test(url)) return null;
    if (playlistCache?.url === url) return playlistCache;

    const response = await fetch(url, { credentials: 'include' });
    if (!response.ok) throw new Error(`播放列表请求失败：HTTP ${response.status}`);
    const text = await response.text();
    if (!text.startsWith('#EXTM3U')) throw new Error('播放列表格式无效');
    if (!text.includes('#EXT-X-ENDLIST')) {
      playlistCache = { url, live: true, fragments: [] };
      return playlistCache;
    }

    const fragments = [];
    let start = 0;
    let duration = 0;
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line.startsWith('#EXTINF:')) {
        duration = Number.parseFloat(line.slice(8));
      } else if (line && !line.startsWith('#')) {
        const fragmentUrl = new URL(line, url).href;
        if (/segment_\d+\.ts(?:$|\?)/.test(fragmentUrl)) {
          fragments.push({ url: fragmentUrl, start, duration });
        }
        start += Number.isFinite(duration) ? duration : 0;
        duration = 0;
      }
    }
    playlistCache = { url, live: false, fragments };
    return playlistCache;
  }

  async function maybePrefetch(video) {
    if (!video || !video.paused || video.ended || video.seeking || prefetchBusy) return;
    if (Date.now() < prefetchRetryAfter || navigator.connection?.saveData) return;
    if (bufferAhead(video) >= PREFETCH_AHEAD_SECONDS) return;
    if (prefetchedBytes >= PREFETCH_MAX_BYTES) return;
    if (getActiveMediaRequest()) return;

    prefetchBusy = true;
    try {
      const playlist = await getPlaylist();
      if (!playlist || playlist.live || !playlist.fragments.length) return;
      if (!video.paused || video.seeking || getActiveMediaRequest()) return;

      const bufferEnd = video.buffered.length ?
        video.buffered.end(video.buffered.length - 1) : video.currentTime;
      const startAt = Math.max(bufferEnd, video.currentTime - 0.5);
      const endAt = video.currentTime + PREFETCH_AHEAD_SECONDS;
      const target = playlist.fragments.find(fragment =>
        fragment.start >= startAt - 0.5 &&
        fragment.start < endAt &&
        !prefetchedSegments.has(fragment.url)
      );
      if (!target) return;

      prefetchInFlight = target.url;
      const started = performance.now();
      const response = await fetch(target.url, {
        credentials: 'include',
        cache: 'force-cache'
      });
      if (!response.ok) throw new Error(`分片预取失败：HTTP ${response.status}`);
      const body = await response.arrayBuffer();
      const elapsed = Math.round(performance.now() - started);
      prefetchedSegments.set(target.url, {
        bytes: body.byteLength,
        elapsed,
        completedAt: Date.now()
      });
      prefetchedBytes += body.byteLength;
      lastPrefetchError = null;
      prefetchFailureCount = 0;
      prefetchRetryAfter = 0;
      log('暂停预取完成', target.url.split('/').pop(), {
        bytes: body.byteLength,
        elapsed,
        totalPrefetched: prefetchedSegments.size
      });
    } catch (error) {
      lastPrefetchError = String(error);
      prefetchFailureCount += 1;
      const delay = Math.min(60000, 5000 * 2 ** (prefetchFailureCount - 1));
      prefetchRetryAfter = Date.now() + delay;
      warn(`暂停预取暂时失败，${Math.round(delay / 1000)} 秒后重试`, error);
    } finally {
      prefetchBusy = false;
      prefetchInFlight = null;
    }
  }

  function isHlsInstance(value) {
    return Boolean(
      value && typeof value === 'object' &&
      typeof value.startLoad === 'function' &&
      typeof value.stopLoad === 'function' &&
      value.streamController
    );
  }

  function findHls(video) {
    const candidates = [];
    const visited = new Set();
    let scanned = 0;

    function scan(value, depth) {
      if (!value || typeof value !== 'object' || visited.has(value) || scanned > 600) return;
      if (typeof Node !== 'undefined' && value instanceof Node) return;
      visited.add(value);
      scanned += 1;
      if (isHlsInstance(value)) {
        candidates.push(value);
        return;
      }
      if (depth >= 4) return;
      let keys;
      try {
        keys = Object.getOwnPropertyNames(value);
      } catch (_) {
        return;
      }
      for (const key of keys) {
        if (key === 'constructor' || key === 'prototype') continue;
        let child;
        try {
          child = value[key];
        } catch (_) {
          continue;
        }
        if (child && typeof child === 'object') scan(child, depth + 1);
      }
    }

    for (const player of players) scan(player, 0);
    return candidates.find(hls => hls.media === video) || candidates[0] || null;
  }

  function getSourceBuffers(video) {
    const mediaSource = mediaSourceByUrl.get(video.src);
    return mediaSource ? Array.from(sourceBuffers.get(mediaSource) || []) : [];
  }

  function bufferAhead(video) {
    const time = video.currentTime;
    let nearest = Infinity;
    for (let i = 0; i < video.buffered.length; i += 1) {
      const start = video.buffered.start(i);
      const end = video.buffered.end(i);
      if (time >= start - 0.3 && time <= end) return Math.max(0, end - time);
      if (start > time) nearest = Math.min(nearest, start - time);
    }
    return Number.isFinite(nearest) ? -nearest : 0;
  }

  function nextFragmentStart(hls, time) {
    const starts = [];
    const levels = Array.isArray(hls?.levels) ? hls.levels : [];
    for (const level of levels) {
      const fragments = level?.details?.fragments || [];
      for (const fragment of fragments) {
        if (Number.isFinite(fragment.start) && fragment.start > time + 0.5) {
          starts.push(fragment.start);
        }
      }
    }
    return starts.length ? Math.min(...starts) : null;
  }

  function getPublicPlayer() {
    const container = document.querySelector('#cmcPlayer_container');
    const player = container?.__vue__?.player;
    if (player && typeof player.stopPlay === 'function' &&
        typeof player.playerPlay === 'function' && player.playervars) {
      return player;
    }
    return null;
  }

  function restartPublicPlayer(video, targetTime = video.currentTime) {
    const player = getPublicPlayer();
    if (!player) return false;
    const rate = video.playbackRate || 1;
    recoveryInProgressUntil = Date.now() + 30000;
    let restored = false;
    const state = videoStates.get(video);
    if (state) state.lastAction = Date.now() + 20000;

    const restore = () => {
      const current = document.querySelector('video');
      if (!current || current.readyState < 1 || !Number.isFinite(current.duration) ||
          current.duration < targetTime) return false;
      current.currentTime = targetTime;
      current.playbackRate = rate;
      current.play().catch(error => warn('恢复后自动播放失败', error));
      restored = true;
      log('播放器已重新初始化并恢复进度', formatTime(targetTime));
      return true;
    };
    const handler = () => restore();
    document.addEventListener('loadedmetadata', handler, true);
    setTimeout(() => {
      document.removeEventListener('loadedmetadata', handler, true);
      if (!restored) warn('重新初始化后等待视频元数据超时');
    }, 30000);

    try {
      player.stopPlay();
      setTimeout(() => {
        try {
          player.playerPlay(player.playervars);
          restore();
        } catch (error) {
          warn('重新初始化视频源失败', error);
        }
      }, 120);
      return true;
    } catch (error) {
      document.removeEventListener('loadedmetadata', handler, true);
      warn('停止当前视频源失败', error);
      return false;
    }
  }

  function restartHls(hls, time) {
    if (!hls) return false;
    try {
      hls.stopLoad();
      setTimeout(() => {
        try {
          hls.startLoad(Number.isFinite(time) ? time : 0);
          log('已重启 HLS 加载器', formatTime(time));
        } catch (error) {
          warn('重新启动 HLS 失败', error);
        }
      }, 80);
      return true;
    } catch (error) {
      warn('停止 HLS 加载失败', error);
      return false;
    }
  }

  function abortStuckBuffers(video) {
    let aborted = 0;
    for (const buffer of getSourceBuffers(video)) {
      try {
        if (buffer.updating) {
          buffer.abort();
          aborted += 1;
        }
      } catch (error) {
        warn('中止卡住的分片写入失败', error);
      }
    }
    return aborted;
  }

  function saveAndReload(video) {
    const now = Date.now();
    let previous = null;
    try {
      previous = JSON.parse(sessionStorage.getItem(STORAGE_KEY) || 'null');
    } catch (_) {}
    if (previous && now - previous.savedAt < 5 * 60 * 1000 &&
        Math.abs(previous.time - video.currentTime) < 5) {
      video.currentTime = Math.min(video.duration || Infinity, video.currentTime + 10);
      showToast('刷新后仍卡在原位置，已改为向前跳过 10 秒');
      return;
    }
    const state = {
      time: video.currentTime,
      rate: video.playbackRate || 1,
      savedAt: now
    };
    try {
      sessionStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch (_) {}
    showToast(`普通恢复无效，将保留 ${formatTime(state.time)} 的进度刷新播放页`);
    setTimeout(() => location.reload(), 300);
  }

  function recover(video, manual = false) {
    const state = videoStates.get(video) || {};
    const time = video.currentTime;
    const samePosition = Number.isFinite(state.recoveryPosition) &&
      Math.abs(time - state.recoveryPosition) < 3;
    state.attempt = samePosition ? (state.attempt || 0) + 1 : 1;
    if (manual) state.attempt = Math.max(1, state.attempt);
    state.recoveryPosition = time;
    state.lastAction = Date.now();
    state.lastProgress = Date.now();
    videoStates.set(video, state);

    const hls = findHls(video);
    const attempt = state.attempt;
    log(`开始第 ${attempt} 级恢复`, {
      time,
      readyState: video.readyState,
      networkState: video.networkState,
      seeking: video.seeking,
      bufferAhead: bufferAhead(video),
      hlsFound: Boolean(hls)
    });

    if (attempt === 1) {
      showToast(`检测到视频卡住，正在重新初始化加载器（${formatTime(time)}）`);
      if (!restartPublicPlayer(video, time) && !restartHls(hls, time)) {
        video.currentTime = Math.max(0, time - 0.25);
      }
      return;
    }

    if (attempt === 2) {
      const aborted = abortStuckBuffers(video);
      showToast(`正在清理卡住的缓冲操作${aborted ? `（${aborted} 项）` : ''}`);
      if (!restartPublicPlayer(video, time) && !restartHls(hls, time)) {
        video.currentTime = Math.min(video.duration || Infinity, time + 1);
      }
      return;
    }

    if (attempt === 3) {
      const next = nextFragmentStart(hls, time);
      const target = next ?? Math.min(video.duration || Infinity, time + 5);
      showToast(`加载器仍未恢复，尝试跳到下一片（${formatTime(target)}）`);
      if (!restartPublicPlayer(video, target)) {
        restartHls(hls, target);
        video.currentTime = target;
      }
      return;
    }

    saveAndReload(video);
  }

  function restoreAfterReload(video) {
    let saved;
    try {
      saved = JSON.parse(sessionStorage.getItem(STORAGE_KEY) || 'null');
      sessionStorage.removeItem(STORAGE_KEY);
    } catch (_) {
      return;
    }
    if (!saved || Date.now() - saved.savedAt > 10 * 60 * 1000) return;

    const restore = () => {
      if (!Number.isFinite(video.duration) || video.duration < saved.time) return;
      video.currentTime = saved.time;
      video.playbackRate = saved.rate || 1;
      video.play().catch(error => warn('自动续播需要手动点击播放', error));
      showToast(`已恢复到 ${formatTime(saved.time)}，正在继续播放`);
    };
    if (video.readyState >= 1) restore();
    else video.addEventListener('loadedmetadata', restore, { once: true });
  }

  function attach(video) {
    if (videoStates.has(video)) return;
    videoStates.set(video, {
      lastTime: video.currentTime,
      lastProgress: Date.now(),
      lastAction: 0,
      attempt: 0,
      recoveryPosition: null
    });
    restoreAfterReload(video);
    log('开始监视视频', video);
  }

  function checkVideos() {
    for (const video of document.querySelectorAll('video')) {
      attach(video);
      if (Date.now() < recoveryInProgressUntil) continue;
      if (video.paused || video.ended || document.visibilityState !== 'visible') continue;
      const state = videoStates.get(video);
      const now = Date.now();
      const time = video.currentTime;

      if (Math.abs(time - state.lastTime) > 0.03) {
        state.lastTime = time;
        state.lastProgress = now;
        if (!Number.isFinite(state.recoveryPosition) ||
            Math.abs(time - state.recoveryPosition) > 10) {
          state.attempt = 0;
          state.recoveryPosition = null;
        }
        continue;
      }

      const activeRequest = getActiveMediaRequest();
      if (activeRequest && now - activeRequest.lastProgress < ACTIVE_REQUEST_STALE_MS) {
        state.lastProgress = now;
        continue;
      }
      if (now - state.lastProgress < STALL_AFTER_MS) continue;
      if (now - state.lastAction < ACTION_COOLDOWN_MS) continue;
      recover(video);
    }
    maybePrefetch(document.querySelector('video'));
  }

  const guard = {
    recover(video = document.querySelector('video')) {
      if (video) recover(video, true);
    },
    prefetch(video = document.querySelector('video')) {
      if (video) return maybePrefetch(video);
      return undefined;
    },
    getHls(video = document.querySelector('video')) {
      return video ? findHls(video) : null;
    },
    debug(video = document.querySelector('video')) {
      const hls = video ? findHls(video) : null;
      const activeRequest = getActiveMediaRequest();
      return {
        publicApiFound: Boolean(getPublicPlayer()),
        activeDownload: activeRequest ? {
          name: activeRequest.url.split('/').pop(),
          loaded: activeRequest.loaded,
          total: activeRequest.total,
          idleMs: Date.now() - activeRequest.lastProgress
        } : null,
        prefetch: {
          targetAheadSeconds: PREFETCH_AHEAD_SECONDS,
          busy: prefetchBusy,
          inFlight: prefetchInFlight ? prefetchInFlight.split('/').pop() : null,
          completedCount: prefetchedSegments.size,
          completedBytes: prefetchedBytes,
          retryAfterMs: Math.max(0, prefetchRetryAfter - Date.now()),
          lastError: lastPrefetchError
        },
        playerCount: players.size,
        players: Array.from(players).map(player => ({
          constructor: player.constructor?.name,
          keys: Object.getOwnPropertyNames(player)
        })),
        hlsFound: Boolean(hls),
        hls: hls ? {
          state: hls.streamController?.state,
          fragCurrent: hls.streamController?.fragCurrent?.sn,
          fragPrevious: hls.streamController?.fragPrevious?.sn,
          nextLoadPosition: hls.streamController?.nextLoadPosition,
          currentLevel: hls.currentLevel,
          levels: hls.levels?.length
        } : null,
        buffers: video ? getSourceBuffers(video).map(buffer => ({
          updating: buffer.updating,
          mode: buffer.mode,
          timestampOffset: buffer.timestampOffset
        })) : [],
        video: video ? {
          currentTime: video.currentTime,
          paused: video.paused,
          readyState: video.readyState,
          networkState: video.networkState,
          seeking: video.seeking,
          bufferAhead: bufferAhead(video)
        } : null
      };
    }
  };

  Object.defineProperty(window, '__pkuVideoRecovery', {
    value: guard,
    configurable: false,
    enumerable: false
  });

  hookPlayerConstructor('CmcPCPlayer');
  hookPlayerConstructor('CmcMediaPlayer');
  hookPlayerConstructor('CmcPlayer');
  hookMediaSource();
  hookMediaRequests();

  const observer = new MutationObserver(() => {
    for (const video of document.querySelectorAll('video')) attach(video);
  });
  observer.observe(document.documentElement, { childList: true, subtree: true });
  setInterval(checkVideos, CHECK_INTERVAL_MS);
  checkVideos();
  log('扩展已启动');
})();
