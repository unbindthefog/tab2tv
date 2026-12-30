// tab2tv content script, runs in every frame.
// Approach: the page opens a same-origin popup, the original <video> is mirrored into it
// via captureStream(), and the service worker moves the popup fullscreen onto the TV.
// The original element stays in the page, so the site's own player keeps full control.
// Videos that can't be copied (DRM, other server without CORS) move instead, see startMoved().
// Embedded players (cross-origin iframes) are handled by the instance inside that iframe:
// there the video is same-origin, and the popup is opened from the iframe's origin.
(() => {
  // Still connected to the extension? After an extension reload/update an old instance stays in
  // the page but is cut off (chrome.runtime.id becomes undefined); it then stays quiet.
  const alive = () => !!chrome.runtime?.id;
  // Asked by the service worker before it injects the scripts into already open tabs after an
  // install/update (see injectIntoOpenTabs in background.js): only a live instance counts.
  globalThis.tab2tvContentAlive = alive;

  let settings = { ...TAB2TV_DEFAULTS };
  tab2tvLoadSettings().then(s => { settings = s; });
  // Only settings changes (not e.g. the display log), as this runs in every frame of every tab.
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && Object.keys(changes).some(k => k in TAB2TV_DEFAULTS)) {
      tab2tvLoadSettings().then(s => { settings = s; });
    }
  });

  const isYouTube = /^www\.youtube(-nocookie)?\.com$/.test(location.hostname);
  const log = (...a) => console.debug('[tab2tv]', ...a);

  // The website the user is on (top-level page, also for embedded players); null if masked.
  const siteHostname = tab2tvSiteHostname(window.top === window, location.hostname, location.ancestorOrigins);

  let session = null;          // active output, see startTv()
  let starting = false;        // a picture-in-picture start is under way (startMoved)
  let lastInteractedVideo = null;
  let toolbarWarned = false;

  // ---------------------------------------------------------------------------
  // Video selection

  function videoArea(v) {
    const r = v.getBoundingClientRect();
    return r.width * r.height;
  }

  function youtubeAdShowing(v) {
    return isYouTube && !!v.closest('.html5-video-player')?.classList.contains('ad-showing');
  }

  // Why a video is not eligible for automatic output, or null if it is.
  function autoRejectReason(v) {
    if (!settings.autoMode) return 'automatic mode off';
    if (!settings.autoAllSites && !(siteHostname && tab2tvSiteMatches(siteHostname, settings.autoSites))) {
      return 'auto off for ' + (siteHostname || 'unknown site (masked origin)');
    }
    if (v.muted || v.volume === 0) return 'muted';
    if (v.getBoundingClientRect().width < settings.minWidthPx) return 'too small';
    const d = v.duration;
    if (Number.isFinite(d) && d < settings.minDurationSec) return 'too short';
    if (youtubeAdShowing(v)) return 'ad';
    return null;
  }

  function pickMainVideo() {
    const videos = [...document.querySelectorAll('video')].filter(v => v.isConnected && videoArea(v) > 0);
    if (lastInteractedVideo && videos.includes(lastInteractedVideo)) return lastInteractedVideo;
    const playing = videos.filter(v => !v.paused);
    const pool = playing.length ? playing : videos;
    return pool.sort((a, b) => videoArea(b) - videoArea(a))[0] || null;
  }

  addEventListener('pointerdown', e => {
    const v = [...document.querySelectorAll('video')].find(v => {
      const r = v.getBoundingClientRect();
      return e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
    });
    if (v) lastInteractedVideo = v;
  }, true);

  function waitForMetadata(v, timeoutMs) {
    if (v.readyState >= 1) return Promise.resolve();
    return new Promise(r => {
      const done = () => { v.removeEventListener('loadedmetadata', done); r(); };
      v.addEventListener('loadedmetadata', done);
      setTimeout(done, timeoutMs);
    });
  }

  // Media events don't bubble, but they can be captured at document level.
  document.addEventListener('play', async e => {
    const v = e.target;
    if (!(v instanceof HTMLVideoElement) || !alive()) return;
    if (session) {
      // Another big video started while on TV (e.g. site swapped elements): follow it. Not for a
      // moved video: the new element couldn't be copied either, SEND brings it over.
      if (!session.moved && v !== session.video && !autoRejectReason(v) && videoArea(v) >= videoArea(session.video)) rebind(v);
      // Resuming here: bring this tab's TV window to the front (another tab may own the TV now).
      chrome.runtime.sendMessage({ type: 'raise' }).catch(() => {});
      return;
    }
    const activeAtPlay = navigator.userActivation.isActive;
    await waitForMetadata(v, 1500);
    const reason = autoRejectReason(v);
    if (reason) { log('auto skipped:', reason); return; }
    const { hasTarget } = await chrome.runtime.sendMessage({ type: 'status' });
    if (!hasTarget) return;
    if (navigator.userActivation.isActive) {
      startTv(v);
    } else {
      log('no user activation (at play:', activeAtPlay, ') – offering button');
      toast(tab2tvT('toastPlayOnTv'), [{ label: tab2tvT('toastPlayButton'), action: () => startTv(v) }], 10000);
    }
  }, true);

  // ---------------------------------------------------------------------------
  // Output

  // The copy of the picture, or null with the reason: 'drm' or 'origin' (a video from another
  // server without CORS).
  function capture(v) {
    try {
      return { stream: v.captureStream() };
    } catch (e) {
      log('captureStream failed', e);
      // Whole word, case-sensitive: "element" in the cross-origin error ("Cannot capture from
      // element with cross-origin data") would match /eme/i.
      return { reason: v.mediaKeys || /\bEME\b/.test(e.message) ? 'drm' : 'origin' };
    }
  }

  function explain(reason) {
    toast(reason === 'drm'
      ? tab2tvT('toastDrm')
      : tab2tvT('toastOrigin'));
  }

  function captureOrExplain(v) {
    const { stream, reason } = capture(v);
    if (!stream) explain(reason);
    return stream || null;
  }

  async function startTv(video) {
    if (session || starting || !video || !alive()) return;   // e.g. a hint button left from before an update
    // Without user activation Brave opens window.open(..., 'popup') as a plain tab instead of a
    // popup window, so ask for a click first (the click itself provides the activation).
    if (!navigator.userActivation.isActive) {
      toast(tab2tvT('toastPlayOnTv'), [{ label: tab2tvT('toastPlayButton'), action: () => startTv(video) }], 10000);
      return;
    }
    const { stream, reason } = capture(video);
    if (!stream) {
      // Can't be copied (DRM, other server): move the video itself into a picture-in-picture window.
      // Document Picture-in-Picture exists only for the top-level frame, not for embedded players.
      if ('documentPictureInPicture' in window && window.top === window) {
        startMoved(video).catch(e => log('move failed', e));
      } else explain(reason);
      return;
    }

    // Must happen while the user activation is still valid.
    // A normal tab (no 'popup' feature): the service worker moves it into the TV window.
    const popup = window.open(TAB2TV_POPUP_URL, 'tab2tv_' + Date.now());
    if (!popup) {
      toast(tab2tvT('toastPopupBlocked'), [{ label: tab2tvT('toastPlayButton'), action: () => startTv(video) }], 10000);
      return;
    }

    const tv = buildPopup(popup);
    tv.video.srcObject = stream;
    tv.video.play().catch(() => {});

    session = { video, popup, tv, placeholder: null, captions: null, cleanups: [] };
    applyPageMode();
    bindVideoEvents(video);
    session.captions = startCaptionMirror(video);

    popup.addEventListener('pagehide', () => { if (session?.popup === popup) stopTv({ reason: 'popup closed' }); });
    // Also ends the output if this instance was cut off by an extension update: nothing else could
    // manage its TV window any more (the new instance and the service worker don't know it).
    const watch = setInterval(() => {
      if (popup.closed) stopTv({ reason: 'popup closed' });
      else if (!alive()) stopTv({ reason: 'extension updated' });
    }, 1000);
    session.cleanups.push(() => clearInterval(watch));

    const t0 = performance.now();
    const res = await chrome.runtime.sendMessage({ type: 'place' });
    log('placed in', Math.round(performance.now() - t0), 'ms', res);
    if (!res?.ok) {
      stopTv({ reason: 'place failed' });
      toast(res?.reason === 'noDisplay' ? tab2tvT('toastNoDisplay') : tab2tvT('toastFailed'));
      return;
    }
    // YouTube picks its quality from the small in-page player: raise it up to the TV's resolution
    // (not beyond, e.g. no 4K for a 1080p AirPlay display: that only costs bandwidth and a rebuffer).
    session.tvHeight = res.display.nativeHeight;
    if (isYouTube) document.dispatchEvent(new CustomEvent('tab2tv:quality', { detail: session.tvHeight }));
    // The TV tab waits in the background of the TV window until its first picture is there; the TV
    // keeps showing the placeholder or the previous video meanwhile, so there is no black frame.
    await firstFrame(tv.video, 1500);
    if (session?.popup !== popup) return;
    tv.video.play().catch(e => log('TV play refused', e));
    chrome.runtime.sendMessage({ type: 'show' }).catch(() => {});
    // Brave keeps the toolbar visible in fullscreen unless the user disabled it.
    setTimeout(() => {
      if (session?.popup === popup && !toolbarWarned && popup.innerHeight < res.display.height - 4) {
        toolbarWarned = true;
        toast(tab2tvT('toastToolbar'), [], 15000);
      }
    }, 2000);
  }

  // For videos that can't be copied. The element itself moves into
  // a Document Picture-in-Picture window, the only window Chromium moves a playing video into
  // without reloading it. Brave draws the same video there, so DRM and CORS don't apply; the page
  // keeps its player and controls, its own picture stays empty meanwhile. Chromium's title bar of
  // the window stays visible on the TV, even in fullscreen.
  async function startMoved(video) {
    starting = true;
    let pip = null, standIn = null;
    try {
      // Before the window opens: without a TV the video would jump into it and right back.
      const status = await chrome.runtime.sendMessage({ type: 'status' }).catch(() => null);
      if (!status) { toast(tab2tvT('toastFailed')); return; }
      if (!status.hasTarget) { toast(tab2tvT('toastNoDisplay')); return; }
      pip = await documentPictureInPicture.requestWindow({ width: 960, height: 540 });
      if (session || !video.isConnected) {
        pip.close();
        if (!session) toast(tab2tvT('toastFailed'));
        return;
      }
      const d = pip.document;
      // Lets the service worker tell this window from any other picture-in-picture window.
      const title = 'tab2tv ' + Math.random().toString(36).slice(2);
      d.title = title;
      const style = d.createElement('style');
      style.textContent = `
        html, body { margin: 0; height: 100%; background: #000; overflow: hidden; cursor: none; }
        body > video { width: 100% !important; height: 100% !important; object-fit: contain;
          display: block; position: static !important; transform: none !important; }
        body.black > video { visibility: hidden !important; }`;
      d.head.append(style);

      // Keeps the page layout where the video was (the player around it may depend on its size).
      ensurePageStyle();
      const cs = getComputedStyle(video);
      standIn = document.createElement('div');
      standIn.className = 'tab2tv-standin';
      standIn.textContent = tab2tvT('playingOnTv');
      for (const k of ['position', 'top', 'left', 'right', 'bottom', 'width', 'height']) standIn.style[k] = cs[k];
      const place = { parent: video.parentNode, next: video.nextSibling };
      // A video filling its player keeps following its size (window resized, theater mode). Only a
      // positioned video leaves the player's size alone; otherwise its height may come from the
      // video, and the stand-in keeps the video's aspect ratio instead.
      const fillsWidth = video.offsetWidth === place.parent.clientWidth;
      if (fillsWidth && video.offsetHeight === place.parent.clientHeight && /absolute|fixed/.test(cs.position)) {
        standIn.style.width = standIn.style.height = '100%';
      } else if (fillsWidth && video.offsetHeight) {
        standIn.style.width = '100%';
        standIn.style.height = 'auto';
        standIn.style.aspectRatio = video.offsetWidth + ' / ' + video.offsetHeight;
      }
      video.before(standIn);
      d.body.append(video);   // one move, not remove + append: the video must never leave a document

      session = { video, popup: pip, moved: { standIn, ...place }, cleanups: [] };
      const onEnded = () => {
        if (settings.onEnded === 'return') stopTv({ reason: 'ended' });
        else if (settings.onEnded === 'black') d.body.classList.add('black');
      };
      const onLoaded = () => d.body.classList.remove('black');   // next video on the same element
      video.addEventListener('ended', onEnded);
      video.addEventListener('loadeddata', onLoaded);
      session.cleanups.push(() => {
        video.removeEventListener('ended', onEnded);
        video.removeEventListener('loadeddata', onLoaded);
      });
      pip.addEventListener('pagehide', () => { if (session?.popup === pip) stopTv({ reason: 'popup closed' }); });
      const watch = setInterval(() => {
        if (pip.closed) stopTv({ reason: 'popup closed' });
        else if (!alive()) stopTv({ reason: 'extension updated' });
      }, 1000);
      session.cleanups.push(() => clearInterval(watch));
      // The service worker moves the window onto the TV in fullscreen.
      const res = await chrome.runtime.sendMessage({ type: 'moved', title }).catch(() => null);
      if (session?.popup !== pip) return;
      if (!res?.ok) {
        stopTv({ reason: 'place failed' });
        toast(res?.reason === 'noDisplay' ? tab2tvT('toastNoDisplay') : tab2tvT('toastFailed'));
      }
    } catch (e) {
      log('picture-in-picture failed', e);
      try {
        if (pip && session?.popup === pip) stopTv({ reason: 'start failed' });
        else {
          if (standIn?.isConnected && video.ownerDocument !== document) standIn.replaceWith(video);
          standIn?.remove();
          pip?.close();
        }
      } finally {
        // The window was refused for lack of a fresh click (e.g. the automatic start took too long).
        if (!pip && e?.name === 'NotAllowedError') {
          toast(tab2tvT('toastPlayOnTv'), [{ label: tab2tvT('toastPlayButton'), action: () => startTv(video) }], 10000);
        } else toast(tab2tvT('toastFailed'));
      }
    } finally {
      starting = false;
    }
  }

  // The video back to its place in the page, before its window closes (closing would take it along).
  // The page may have dropped the stand-in meanwhile (e.g. re-rendered its player): then back into
  // the old parent, if that is still there. If that is gone too, the page has dropped its player,
  // and the video goes with the window.
  function returnMoved(s) {
    const { standIn, parent, next } = s.moved;
    if (standIn.isConnected) standIn.replaceWith(s.video);
    else if (parent.isConnected) parent.insertBefore(s.video, next?.parentNode === parent ? next : null);
  }

  // Resolves once the video has its first frame (or after timeoutMs, so the TV never stays hidden).
  function firstFrame(video, timeoutMs) {
    if (video.readyState >= 2) return Promise.resolve();
    return new Promise(resolve => {
      video.addEventListener('loadeddata', resolve, { once: true });
      setTimeout(resolve, timeoutMs);
    });
  }

  function buildPopup(popup) {
    const d = popup.document;
    d.title = 'tab2tv';
    const style = d.createElement('style');
    style.textContent = `
      html, body { margin: 0; height: 100%; background: #000; overflow: hidden; cursor: none; }
      #stage { position: fixed; inset: 0; }
      #stage > video { width: 100%; height: 100%; object-fit: contain; display: block; }
      #captions { position: absolute; left: 0; top: 0; transform-origin: 0 0; pointer-events: none; }
      #cues { position: absolute; left: 0; right: 0; bottom: 6%; text-align: center; font: 600 3.2vh system-ui, sans-serif; color: #fff; }
      #cues span { background: rgba(0,0,0,.75); padding: .1em .4em; white-space: pre-line; box-decoration-break: clone; }
      #stage.black > video { visibility: hidden; }`;
    d.head.append(style);
    const stage = d.createElement('div'); stage.id = 'stage';
    const video = d.createElement('video');
    video.muted = true;            // sound comes only from the original element
    video.autoplay = true;
    video.playsInline = true;
    const captions = d.createElement('div'); captions.id = 'captions';
    const cues = d.createElement('div'); cues.id = 'cues';
    stage.append(video, captions, cues);
    d.body.append(stage);
    return { doc: d, stage, video, captions, cues };
  }

  function bindVideoEvents(video) {
    const recapture = () => {
      if (!session) return;
      const s = captureOrExplain(video);
      if (!s) { stopTv({ reason: 'capture lost' }); return; }
      session.tv.video.srcObject = s;
      session.tv.video.play().catch(() => {});
      session.tv.stage.classList.remove('black');
      if (isYouTube && session.tvHeight) document.dispatchEvent(new CustomEvent('tab2tv:quality', { detail: session.tvHeight }));
    };
    const onEnded = () => {
      if (settings.onEnded === 'return') stopTv({ reason: 'ended' });
      else if (settings.onEnded === 'black') session?.tv.stage.classList.add('black');
    };
    // A new source on the same element (e.g. next YouTube video) ends the captured tracks.
    video.addEventListener('loadeddata', recapture);
    video.addEventListener('ended', onEnded);
    session.cleanups.push(() => {
      video.removeEventListener('loadeddata', recapture);
      video.removeEventListener('ended', onEnded);
    });
  }

  function rebind(video) {
    log('rebinding to new video element');
    for (const fn of session.cleanups.splice(0)) fn();
    restorePageMode();
    session.captions?.stop();
    session.video = video;
    session.tv.video.srcObject = captureOrExplain(video);
    applyPageMode();
    bindVideoEvents(video);
    session.captions = startCaptionMirror(video);
  }

  function stopTv({ reason, pause = false } = {}) {
    if (!session) return;
    log('stop:', reason);
    const s = session;
    session = null;
    if (s.moved) {
      try { returnMoved(s); } catch (e) { log('returning the video failed', e); }
    }
    // TV window first: it must close even if a later cleanup step throws (nothing else would close it).
    if (!s.popup.closed) s.popup.close();
    clearTimeout(s.backgroundTimer);
    try {
      for (const fn of s.cleanups) fn();
      s.captions?.stop();
      if (pause) s.video.pause();
      restorePageMode(s);
    } finally {
      // Quality choice back to YouTube even if a cleanup step threw.
      if (isYouTube) document.dispatchEvent(new CustomEvent('tab2tv:quality', { detail: 'auto' }));
      if (alive()) chrome.runtime.sendMessage({ type: 'stopped' }).catch(() => {});
    }
  }

  addEventListener('pagehide', () => stopTv({ reason: 'page hidden' }));

  // How good this frame's best video is as the target of a manual start (0 = none).
  function candidateScore() {
    const v = pickMainVideo();
    if (!v) return 0;
    const reallyPlaying = !v.paused && v.readyState >= 3;   // not just "play requested"
    const audible = !v.muted && v.volume > 0;
    return videoArea(v) * (reallyPlaying ? 2 : 1) * (audible ? 1.5 : 1) * (v === lastInteractedVideo ? 3 : 1);
  }
  // Called by the service worker's probe (chrome.scripting.executeScript runs in this isolated world).
  globalThis.tab2tvCandidateScore = candidateScore;
  // For the popup's status dot: is this frame's video copied to the TV (true), moved (false: DRM,
  // no CORS) or not sendable at all (null: can't be copied in an embedded player, see startTv)?
  // A trial copy, stopped right away; for a video already on the TV, how it got there.
  globalThis.tab2tvCopyable = () => {
    if (session) return !session.moved;
    const v = pickMainVideo();
    if (!v) return true;
    const { stream } = capture(v);
    stream?.getTracks().forEach(t => t.stop());
    return stream ? true : window.top === window && 'documentPictureInPicture' in window ? false : null;
  };
  // Title of this frame's video for the popup: the page's media session (set by most players, e.g.
  // YouTube), else the document title without a " - YouTube" suffix.
  globalThis.tab2tvVideoTitle = () => {
    const title = navigator.mediaSession?.metadata?.title || document.title.replace(/\s+[-–|·]\s+YouTube$/, '');
    return title.trim() || null;
  };
  // Diagnostics for tools/scan-sites.mjs: every video of this frame and why automatic output
  // would ignore it (reason null = it would be sent to the TV when started by the user).
  globalThis.tab2tvDebugVideos = () => [...document.querySelectorAll('video')].map(v => {
    const r = v.getBoundingClientRect();
    return { frame: location.hostname, site: siteHostname, src: (v.currentSrc || v.src).slice(0, 80),
      w: Math.round(r.width), h: Math.round(r.height), playing: !v.paused, muted: v.muted,
      duration: Number.isFinite(v.duration) ? Math.round(v.duration) : String(v.duration),
      reason: autoRejectReason(v) };
  });

  // PIP key in the popup: this frame's video in a small window on this screen. The popup's probe
  // gave the page the user activation it needs. Two kinds of window:
  // - a Document Picture-in-Picture window with a copy of the picture (see openPipWindow): the only
  //   one whose size can be chosen. For the top-level frame and videos that can be copied;
  // - else (embedded players, DRM, no CORS) the browser's own video picture-in-picture. Chromium
  //   always opens it at a fifth of the screen's height, and nothing can resize it but the user.
  let pipWindow = null;   // { win, video, show(video), close() }
  globalThis.tab2tvPipOn = () => !!(pipWindow || document.pictureInPictureElement);

  async function togglePip(workArea) {
    if (pipWindow) {
      pipWindow.close();
      return { ok: true, on: false };
    }
    if (document.pictureInPictureElement) {
      await document.exitPictureInPicture();
      return { ok: true, on: false };
    }
    // A moved video already sits in a picture-in-picture window on the TV; Chromium has only one.
    if (session?.moved || starting) return { ok: false, code: 'N/A' };
    const v = session?.video || pickMainVideo();
    if (!v) return { ok: false, code: 'NO VIDEO' };
    if (v.disablePictureInPicture) return { ok: false, code: 'BLOCKED' };
    try {
      if (workArea && window.top === window && 'documentPictureInPicture' in window) {
        const { stream } = capture(v);
        if (stream) {
          await openPipWindow(v, stream, workArea);
          return { ok: true, on: true };
        }
      }
      await v.requestPictureInPicture();
      return { ok: true, on: true };
    } catch (e) {
      log('picture-in-picture refused', e);
      // NotAllowedError: no (or no longer a) user activation; InvalidStateError: no metadata yet.
      const code = { NotAllowedError: 'RETRY', InvalidStateError: 'LOADING' }[e?.name] || 'N/A';
      return { ok: false, code };
    }
  }

  // The original stays in the page, with its sound and controls; the window shows a muted copy.
  // A click or the space bar in the window plays/pauses the original.
  async function openPipWindow(video, stream, workArea) {
    const stopStream = s => s?.getTracks().forEach(t => t.stop());
    let win;
    starting = true;
    try {
      win = await documentPictureInPicture.requestWindow(
        tab2tvPipSize(workArea, video.videoWidth / video.videoHeight));
    } catch (e) {
      stopStream(stream);
      throw e;
    } finally {
      starting = false;
    }
    const d = win.document;
    d.title = 'tab2tv';
    const style = d.createElement('style');
    style.textContent = `
      html, body { margin: 0; height: 100%; background: #000; overflow: hidden; }
      canvas, video { position: fixed; inset: 0; width: 100%; height: 100%; object-fit: contain; }`;
    d.head.append(style);
    // A copy has no picture until the original plays: a still of it lies underneath.
    const still = d.createElement('canvas');
    const copy = d.createElement('video');
    copy.muted = copy.autoplay = copy.playsInline = true;
    d.body.append(still, copy);

    const attach = (v, s) => {
      stopStream(copy.srcObject);
      still.width = v.videoWidth;
      still.height = v.videoHeight;
      try { if (still.width) still.getContext('2d').drawImage(v, 0, 0); } catch (e) { log('no still', e); }
      copy.srcObject = s;
      copy.play().catch(() => {});
    };
    // A new source on the same element (e.g. next YouTube video) ends the copy's tracks.
    const onLoaded = () => {
      const { stream: s } = capture(me.video);
      if (s) attach(me.video, s); else me.close();
    };
    const me = {
      win, video,
      // Another video of the page takes the window over; false if it can't be copied.
      show(v) {
        const { stream: s } = capture(v);
        if (!s) return false;
        me.video.removeEventListener('loadeddata', onLoaded);
        me.video = v;
        v.addEventListener('loadeddata', onLoaded);
        attach(v, s);
        return true;
      },
      close() {
        if (pipWindow === me) pipWindow = null;
        clearInterval(watch);
        me.video.removeEventListener('loadeddata', onLoaded);
        stopStream(copy.srcObject);
        if (!win.closed) win.close();
      },
    };
    video.addEventListener('loadeddata', onLoaded);
    const playPause = () => { if (me.video.paused) me.video.play().catch(() => {}); else me.video.pause(); };
    d.addEventListener('click', playPause);
    d.addEventListener('keydown', e => { if (e.code === 'Space' && !e.repeat) { e.preventDefault(); playPause(); } });
    win.addEventListener('pagehide', () => me.close());
    // As the browser's own window does: gone with its video. Also after an extension update, when
    // the new instance doesn't know this window.
    const watch = setInterval(() => { if (win.closed || !me.video.isConnected || !alive()) me.close(); }, 1000);
    pipWindow = me;
    attach(video, stream);
  }

  // Picture-in-picture follows the playing video: on reels and shorts the next clip is a new
  // <video>, and the window would keep showing the old one. While this frame has the window, a
  // video that starts playing takes it over:
  // - while the window's video plays on screen, only one showing more of itself (when swiping,
  //   the next clip starts while the old one is still partly on screen);
  // - once it is paused, over or scrolled away, only a prominent one: audible or filling an eighth
  //   of the viewport. A muted hover preview or feed autoplay doesn't take the window while the
  //   user reads comments below a video in picture-in-picture.
  // Preloaded neighbours off screen never qualify. With a window open, the switch needs no user activation
  // (Picture-in-Picture spec), so scrolling or a remote can drive it. Not handled: videos in
  // shadow roots (play isn't composed), and with SEND's copy on the TV the window may follow a
  // video the TV doesn't.
  function visibleArea(v) {
    const r = v.getBoundingClientRect();
    return Math.max(0, Math.min(r.right, innerWidth) - Math.max(r.left, 0))
      * Math.max(0, Math.min(r.bottom, innerHeight) - Math.max(r.top, 0));
  }
  document.addEventListener('play', async e => {
    const v = e.target;
    if (!alive() || !(v instanceof HTMLVideoElement)) return;
    // play fires on play(); a fresh source may have no metadata yet, and the switch needs it.
    await waitForMetadata(v, 1500);
    const current = pipWindow?.video || document.pictureInPictureElement;
    if (!current || current === v || v.paused || visibleArea(v) === 0) return;
    const currentShown = visibleArea(current);
    const prominent = (!v.muted && v.volume > 0) || visibleArea(v) >= innerWidth * innerHeight / 8;
    const takeOver = !current.paused && !current.ended && currentShown > 0
      ? visibleArea(v) > currentShown
      : prominent;
    if (!takeOver) return;
    if (pipWindow) {
      if (!pipWindow.show(v)) log('picture-in-picture follow: video can\'t be copied');
      return;
    }
    v.requestPictureInPicture().catch(err => log('picture-in-picture follow refused', err));
  }, true);

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg.type === 'pip') {
      togglePip(msg.workArea).then(sendResponse, () => sendResponse({ ok: false }));
      return true;
    }
    if (msg.type === 'start') {
      startTv(pickMainVideo());
    } else if (msg.type === 'stop') {
      stopTv({ reason: 'stop requested' });
    } else if (msg.type === 'displayLost') {
      stopTv({ reason: 'display lost', pause: true });
    } else if (msg.type === 'popupClosed') {
      stopTv({ reason: 'popup window removed' });
    } else if (msg.type === 'background') {
      // Another tab owns the TV now; free this TV window unless the user comes back in time.
      // The timer lives here, not in the service worker, which may be suspended meanwhile.
      if (!session) return;
      clearTimeout(session.backgroundTimer);
      session.backgroundTimer = setTimeout(
        () => stopTv({ reason: 'background timeout' }), settings.backgroundCloseSec * 1000);
    } else if (msg.type === 'foreground') {
      if (session) clearTimeout(session.backgroundTimer);
    }
  });

  // ---------------------------------------------------------------------------
  // Page side: in placeholder mode a dark placeholder replaces the video picture. In the parallel
  // view the page stays untouched. Returning the video is done from the toolbar popup (SEND).

  let pageStyle = null;
  function ensurePageStyle() {
    if (pageStyle) return;
    pageStyle = document.createElement('style');
    pageStyle.textContent = `
      video[data-tab2tv-hidden] { opacity: 0 !important; }
      .tab2tv-standin { display: flex; align-items: center; justify-content: center;
        background: #111; color: #ddd; font: 15px/1.4 system-ui, sans-serif; box-sizing: border-box; }
      .tab2tv-placeholder { position: absolute; z-index: 2147483000; display: flex;
        align-items: center; justify-content: center; background: #111; color: #ddd;
        font: 15px/1.4 system-ui, sans-serif; pointer-events: none; box-sizing: border-box; }`;
    (document.head || document.documentElement).append(pageStyle);
  }

  function applyPageMode() {
    if (settings.parallel) return;
    ensurePageStyle();
    const v = session.video;
    v.setAttribute('data-tab2tv-hidden', '');
    const ph = document.createElement('div');
    ph.className = 'tab2tv-placeholder';
    ph.textContent = tab2tvT('playingOnTv');
    v.after(ph);
    // Keep the placeholder exactly over the video without touching page layout.
    const sync = () => {
      ph.style.left = v.offsetLeft + 'px';
      ph.style.top = v.offsetTop + 'px';
      ph.style.width = v.offsetWidth + 'px';
      ph.style.height = v.offsetHeight + 'px';
    };
    sync();
    const ro = new ResizeObserver(sync);
    ro.observe(v);
    const iv = setInterval(sync, 1000);
    session.placeholder = { ph, stop: () => { ro.disconnect(); clearInterval(iv); ph.remove(); } };
  }

  function restorePageMode(s = session) {
    if (!s) return;
    s.video.removeAttribute('data-tab2tv-hidden');
    s.placeholder?.stop();
    s.placeholder = null;
  }

  // ---------------------------------------------------------------------------
  // Captions: YouTube renders captions as DOM overlays; native <track> cues are rendered by us.

  function startCaptionMirror(video) {
    const { captions, cues, doc } = session.tv;
    const stops = [];

    const player = isYouTube && video.closest('.html5-video-player');
    if (player) {
      copyCaptionCss(doc);
      const render = () => {
        const src = player.querySelector('.ytp-caption-window-container');
        captions.replaceChildren(...(src ? [doc.importNode(src, true)] : []));
        // Scale the player-sized caption layer to the popup's video box.
        const pw = player.clientWidth, ph = player.clientHeight;
        const W = doc.defaultView.innerWidth, H = doc.defaultView.innerHeight;
        const k = Math.min(W / pw, H / ph);
        captions.style.width = pw + 'px';
        captions.style.height = ph + 'px';
        captions.style.transform = `translate(${(W - pw * k) / 2}px, ${(H - ph * k) / 2}px) scale(${k})`;
      };
      const SEL = '.ytp-caption-window-container';
      const touchesCaptions = n => n.nodeType === 1
        ? !!(n.closest(SEL) || n.querySelector(SEL))
        : !!n.parentElement?.closest(SEL);
      let queued = false;
      const mo = new MutationObserver(muts => {
        if (queued || !muts.some(m => touchesCaptions(m.target)
          || [...m.addedNodes, ...m.removedNodes].some(touchesCaptions))) return;
        queued = true;
        // Not requestAnimationFrame: it does not run while the tab is hidden.
        setTimeout(() => { queued = false; render(); }, 0);
      });
      mo.observe(player, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['style', 'class'] });
      render();
      stops.push(() => mo.disconnect());
    }

    const onCue = () => {
      const lines = [];
      for (const t of video.textTracks) {
        if (t.mode !== 'showing' || !t.activeCues) continue;
        for (const c of t.activeCues) if (c.text) lines.push(c.text.replace(/<[^>]+>/g, ''));
      }
      cues.replaceChildren(...lines.map(l => { const s = doc.createElement('span'); s.textContent = l; return s; }));
    };
    for (const t of video.textTracks) t.addEventListener('cuechange', onCue);
    stops.push(() => { for (const t of video.textTracks) t.removeEventListener('cuechange', onCue); });

    return { stop: () => { stops.forEach(f => f()); captions.replaceChildren(); cues.replaceChildren(); } };
  }

  function copyCaptionCss(doc) {
    const rules = [];
    for (const sheet of document.styleSheets) {
      let list;
      try { list = sheet.cssRules; } catch { continue; } // cross-origin sheet
      for (const r of list) if (r.selectorText && /caption/.test(r.selectorText)) rules.push(r.cssText);
    }
    const st = doc.createElement('style');
    st.textContent = rules.join('\n');
    doc.head.append(st);
  }

  // ---------------------------------------------------------------------------
  // Toast (shadow DOM, DOM APIs only because of Trusted Types on some sites)

  let toastHost = null;
  function toast(text, buttons = [], ms = 6000) {
    toastHost?.remove();
    const host = document.createElement('div');
    host.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:2147483647';
    const root = host.attachShadow({ mode: 'closed' });
    const st = document.createElement('style');
    st.textContent = `.t{max-width:360px;background:#1f1f1f;color:#eee;font:14px/1.4 system-ui,sans-serif;
      padding:12px 14px;border-radius:10px;box-shadow:0 4px 18px rgba(0,0,0,.4);display:flex;flex-direction:column;gap:10px}
      .b{display:flex;gap:8px;justify-content:flex-end} button{font:inherit;border:0;border-radius:6px;padding:5px 12px;cursor:pointer}
      .p{background:#2e7d32;color:#fff} .s{background:#444;color:#eee}`;
    const box = document.createElement('div'); box.className = 't';
    const p = document.createElement('div'); p.textContent = text;
    const row = document.createElement('div'); row.className = 'b';
    const close = () => host.remove();
    for (const b of buttons) {
      const el = document.createElement('button'); el.className = 'p'; el.textContent = b.label;
      el.addEventListener('click', () => { close(); b.action(); });
      row.append(el);
    }
    const x = document.createElement('button'); x.className = 's'; x.textContent = tab2tvT(buttons.length ? 'toastNo' : 'toastOk');
    x.addEventListener('click', close);
    row.append(x);
    box.append(p, row);
    root.append(st, box);
    document.documentElement.append(host);
    toastHost = host;
    setTimeout(close, ms);
  }
})();
