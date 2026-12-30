// Popup of the toolbar icon: keys SEND (this tab to TV / back; message 'toggleTab'), CLEAR (close
// all TV windows), AUTO (automatic mode), PIP (the browser's picture-in-picture for this tab's video;
// the settings are in the icon's context menu). Above them a status line with the video
// title; state is shown in the keys' lamp lines; a problem appears in red in the lamp of the key that
// was pressed.
const $ = id => document.getElementById(id);
tab2tvLocalize();

// ?tabId= lets tests open the popup as a normal tab for a given page tab.
const testTabId = +new URLSearchParams(location.search).get('tabId') || null;

let tab = null;
let autoMode = false;
let onTv = false;
let pipOn = false;        // a video of this tab is in picture-in-picture (see showStatus)
let anyVideo = false;     // the tab has a video at all, sendable or not (PIP works for any)
let videoFound = false;   // the tab has a video SEND can send (see showStatus)
let busy = false;   // a button action is running
let problem = null; // { key, code }: short code (e.g. NO VIDEO) under the key that failed, until the next click

// Lamp line under a key legend (cockpit-panel style): text and color class on/off/info.
function setLamp(id, text, kind) {
  $(id).textContent = text;
  $(id).className = 'lamp' + (text ? ' ' + kind : '');
}

async function render() {
  const [displays, s, state] = await Promise.all([
    chrome.system.display.getInfo(),
    tab2tvLoadSettings(),
    chrome.storage.session.get({ sessions: {}, tvWindowId: null }),
  ]);
  // TV window open with only its placeholder (see ensureTvWindow in background.js).
  const tvWindowOpen = state.tvWindowId != null
    && await chrome.windows.get(state.tvWindowId).then(() => true, () => false);
  autoMode = s.autoMode;

  const target = tab2tvPickTarget(displays, s.targetDisplay);
  onTv = !!(tab && state.sessions[tab.id]);
  // SEND's lamp: a problem from the last click, else no TV connected, else on TV, else a video ready to send.
  if (problem?.key === 'tabToggle') setLamp('sendLamp', problem.code, 'off');
  else if (!target && !onTv) setLamp('sendLamp', 'NO TV', 'off');
  else setLamp('sendLamp', onTv ? 'ON' : videoFound ? 'OK' : '', 'on');
  $('tabToggle').disabled = busy || (!target && !onTv);
  $('auto').disabled = busy;
  // Also leftovers: TV windows without a page (e.g. after a crash), closed by the same button.
  // (tabs.move resets the opener, so only TV tabs no session references count as leftovers)
  const live = new Set(Object.values(state.sessions).map(s => s.tvTabId));
  const tvWindows = (await chrome.tabs.query({}))
    .filter(t => tab2tvIsOrphanTvTab(t) && !live.has(t.id));
  const open = Object.keys(state.sessions).length + tvWindows.length;
  // CLEAR: number of videos on the TV; IDLE if only the placeholder is left (CLEAR then closes it).
  $('closeAll').disabled = busy || (!open && !tvWindowOpen);
  if (problem?.key === 'closeAll') setLamp('clearLamp', problem.code, 'off');
  else setLamp('clearLamp', open ? String(open) : tvWindowOpen ? 'IDLE' : '', 'info');

  // PIP: ON while a video of this tab is in picture-in-picture; usable with a video or to end it.
  // Not while a moved video is on the TV (any tab): Chromium has only one picture-in-picture
  // window, a new one would take that video off the TV.
  const movedOnTv = Object.values(state.sessions).some(s => s.moved);
  $('pip').disabled = busy || (!anyVideo && !pipOn) || (movedOnTv && !pipOn);
  if (problem?.key === 'pip') setLamp('pipLamp', problem.code, 'off');
  else setLamp('pipLamp', pipOn ? 'ON' : '', 'on');

  if (problem?.key === 'auto') setLamp('autoLamp', problem.code, 'off');
  else setLamp('autoLamp', autoMode ? 'ON' : 'OFF', autoMode ? 'on' : 'off');
}

const FAILED = 'ERROR';

// Runs a button action: buttons disabled meanwhile, then re-rendered (render() alone decides
// which buttons are enabled), problems shown in the lamp of the pressed key. The action returns
// a short code to show, or 'close' to close the popup.
// `probe` must already be running: it was started synchronously within the click.
function runAction(key, probe, action) {
  if (busy) return;
  busy = true;
  problem = null;
  $('auto').disabled = $('tabToggle').disabled = $('closeAll').disabled = $('pip').disabled = true;
  probe.then(action)
    .catch(() => FAILED)
    .then(async result => {
      busy = false;
      if (result === 'close' && !testTabId) return window.close();
      problem = result && result !== 'close' ? { key, code: result } : null;
      await render();
    });
}

// The probe could not inject (browser pages, web store, …): null. No video in any frame: no score.
const unsupported = results => results === null;
const noVideo = results => !results?.some(r => r.result > 0);

$('tabToggle').addEventListener('click', () => {
  if (!tab || busy) return;
  const wasOnTv = onTv;
  // Starting: probe right within the click (user activation for the TV window, see
  // tab2tvProbeFrames). Returning needs no probe.
  runAction('tabToggle', wasOnTv ? Promise.resolve([]) : tab2tvProbeFrames(tab.id), async results => {
    if (unsupported(results)) return 'N/A';          // e.g. a browser page
    // No video here: make the TV ready instead (window with its placeholder).
    if (!wasOnTv && noVideo(results)) return await chrome.runtime.sendMessage({ type: 'openTv' }) ? 'close' : FAILED;
    const ok = await chrome.runtime.sendMessage({ type: 'toggleTab', tabId: tab.id, probe: results });
    return ok ? 'close' : FAILED;
  });
});

// Keep the shown state (and autoMode used by the click handler) current while the popup is open.
chrome.storage.onChanged.addListener(() => { if (!busy) render(); });

$('auto').addEventListener('click', () => {
  if (busy) return;
  const turnOn = !autoMode;
  // Turning on starts this tab's video: probe right within the click, so the page gets the user
  // activation for opening the TV window (see tab2tvProbeFrames). No await before this call.
  runAction('auto', turnOn && tab ? tab2tvProbeFrames(tab.id) : Promise.resolve([]), async results => {
    const ok = await chrome.runtime.sendMessage({ type: 'setAutoMode', on: turnOn, tabId: tab?.id, probe: results || [] });
    if (!ok) return FAILED;
    return turnOn && !noVideo(results) ? 'close' : '';
  });
});

$('closeAll').addEventListener('click', () => {
  runAction('closeAll', Promise.resolve(), async () => {
    const ok = await chrome.runtime.sendMessage({ type: 'closeAll' });
    return ok ? '' : FAILED;
  });
});

$('pip').addEventListener('click', () => {
  if (!tab || busy) return;
  // Probe right within the click: it gives the page the user activation picture-in-picture needs
  // (see tab2tvProbeFrames). The frame already in picture-in-picture ends it, else the best video starts.
  const probe = chrome.scripting.executeScript({
    target: { tabId: tab.id, allFrames: true },
    func: () => ({ score: globalThis.tab2tvCandidateScore?.() ?? 0, pip: !!globalThis.tab2tvPipOn?.() }),
  }).catch(() => null);
  const area = tabWorkArea().catch(() => null);   // null: the browser's own window
  runAction('pip', probe, async results => {
    if (unsupported(results)) return 'N/A';
    // As in the status line: the frame whose video is on the TV comes before the best-scored one.
    const { sessions } = await chrome.storage.session.get({ sessions: {} });
    const session = sessions[tab.id];
    const pick = results.find(r => r.result?.pip)
      || (session && results.find(r => r.frameId === (session.frameId ?? 0)))
      || results.filter(r => r.result?.score > 0).sort((a, b) => b.result.score - a.result.score)[0];
    if (!pick) return 'NO VIDEO';
    const res = await chrome.tabs.sendMessage(tab.id, { type: 'pip', workArea: await area }, { frameId: pick.frameId }).catch(() => null);
    if (!res?.ok) return res?.code || FAILED;
    if (testTabId) pipOn = res.on;   // the popup stays open in tests
    return 'close';
  });
});

// Usable area of the display the tab's window is on (the page can't know it: Brave fakes screen.*).
async function tabWorkArea() {
  const [w, displays] = await Promise.all([chrome.windows.get(tab.windowId), chrome.system.display.getInfo()]);
  const x = w.left + w.width / 2, y = w.top + w.height / 2;
  const on = displays.find(({ bounds: b }) => x >= b.left && x < b.left + b.width && y >= b.top && y < b.top + b.height);
  return (on || displays.find(d => d.isPrimary) || displays[0]).workArea;
}

// Status line: the video SEND would send, or the one already on the TV, with a dot for how it gets
// there (green: copied, yellow: moved into a picture-in-picture window, grey: no video, or one that
// can't be sent). Without a video it names the page's host. A sendable video also lights SEND's lamp with OK.
// A separate probe (display only, no user activation needed); frames without the hooks (a content
// script from before an update) fall back to the tab title for the top frame and count as copyable.
const DOT_TIPS = { copy: 'dotCopy', move: 'dotMove' };

function setStatus(kind, text) {
  $('dot').className = 'dot' + (kind ? ' ' + kind : '');
  $('dot').title = tab2tvT(DOT_TIPS[kind] || 'dotNone');
  $('title').textContent = text;
  $('title').title = text;
  $('title').className = kind ? '' : 'none';
}

async function showStatus() {
  let host = '';
  try { host = /^https?:$/.test(new URL(tab.url).protocol) ? new URL(tab.url).hostname : ''; } catch {}
  setStatus('', host || tab.title || '');
  const [results, { sessions }] = await Promise.all([
    chrome.scripting.executeScript({
      target: { tabId: tab.id, allFrames: true },
      func: () => ({ score: globalThis.tab2tvCandidateScore?.() ?? 0, title: globalThis.tab2tvVideoTitle?.() ?? null,
        pip: !!globalThis.tab2tvPipOn?.() }),
    }).catch(() => null),
    chrome.storage.session.get({ sessions: {} }),
  ]);
  pipOn = !!results?.some(r => r.result?.pip);
  const session = sessions[tab.id];
  const pick = session
    ? results?.find(r => r.frameId === (session.frameId ?? 0))
    : results?.filter(r => r.result?.score > 0).sort((a, b) => b.result.score - a.result.score)[0];
  if (!pick) { if (pipOn && !busy) render(); return; }
  anyVideo = true;
  const title = pick.result?.title || (pick.frameId === 0 ? tab.title : '') || host;
  // Only in the frame shown here: the check makes a trial copy of the video.
  const copyable = await chrome.scripting.executeScript({
    target: { tabId: tab.id, frameIds: [pick.frameId] },
    func: () => globalThis.tab2tvCopyable?.() ?? true,
  }).then(([r]) => r?.result, () => true);
  const kind = copyable === null ? '' : copyable === false ? 'move' : 'copy';
  setStatus(kind, title);
  videoFound = !session && !!kind;
  if (!busy) render();
}

(async () => {
  tab = testTabId ? await chrome.tabs.get(testTabId)
    : (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
  render();
  if (tab) showStatus();
})();

// Footer line, as in Jan's other projects: "dev · v0.36 · 1a2b3c4". The version is the manifest's
// (as on Brave's extensions page), branch and hash come from version.js (may be missing).
const v = globalThis.TAB2TV_VERSION;
const version = 'v' + chrome.runtime.getManifest().version;
$('version').textContent = v ? `${v.branch} · ${version} · ${v.commit}` : version;
