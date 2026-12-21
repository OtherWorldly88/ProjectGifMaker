'use strict';

const $ = (s) => document.querySelector(s);
const MB = 1024 * 1024; // as Windows counts it, so sizes match File Explorer
const MIN_LEN = 0.3;
const MAX_LEN = 60;

const S = {
  video: null, info: null,
  sel: { start: 0, end: 0 },
  view: { a: 0, b: 1 },
  encoder: 'ffmpeg', models: {},
  crop: null, cropMode: false, cropAspect: null,
  loop: { mode: 'none', fade: 0.5, repeat: true },
  speed: 1,
  items: [], selItem: null, lasso: false, draft: null,
  model: null, stale: false, analyzing: false, analysisProgress: 0, analysisError: null, analysisToken: 0,
  choice: null, choiceManual: false,
  encoding: null,
  results: [],
};

const vid = $('#video');
const tl = $('#tl');

// ---------- utilities ----------

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtMB = (b) => (b / MB).toFixed(b < 10 * MB ? 2 : 1) + ' MB';
const selLen = () => S.sel.end - S.sel.start;
const srcW = () => (S.crop ? S.crop.w : S.info.width);
const srcH = () => (S.crop ? S.crop.h : S.info.height);
const fadeFor = (len) => Math.min(S.loop.fade, len / S.speed / 3);
// Length of the finished GIF for a given selection length, after the loop treatment.
function outLenFor(len, fps) {
  len /= S.speed;
  if (S.loop.mode === 'bounce') return Math.max(len, 2 * len - 2 / fps);
  if (S.loop.mode === 'crossfade' || S.loop.mode === 'morph') return len - Math.min(S.loop.fade, len / 3);
  return len;
}
const targetBytes = () => clamp(Number($('#target').value) || 4, 0.2, 500) * MB;

function fmtTime(t) {
  t = Math.max(0, t);
  const h = Math.floor(t / 3600), m = Math.floor(t % 3600 / 60), s = t % 60;
  const ss = (s < 9.95 ? '0' : '') + s.toFixed(1);
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

function parseTime(str) {
  const parts = String(str).trim().split(':').map(Number);
  if (!parts.length || parts.some((n) => !Number.isFinite(n))) return null;
  return parts.reduce((a, n) => a * 60 + n, 0);
}

async function api(path, body) {
  const r = await fetch(path, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : undefined);
  const j = await r.json().catch(() => ({ error: 'Unexpected response from the server' }));
  if (!r.ok) throw new Error(j.error || r.statusText);
  return j;
}

async function runJob(path, body, onProgress, isCurrent = () => true) {
  const { jobId } = await api(path, body);
  for (;;) {
    await sleep(300);
    if (!isCurrent()) {
      api('/api/cancel/' + jobId, {}).catch(() => {});
      throw new Error('superseded');
    }
    const j = await api('/api/job/' + jobId);
    if (onProgress) onProgress(j);
    if (j.state === 'done') return j.result;
    if (j.state !== 'running') throw new Error(j.state === 'cancelled' ? 'superseded' : j.error || 'Job failed');
  }
}

// ---------- upload ----------

function upload(file) {
  if (!file) return;
  $('#dropErr').hidden = true;
  $('#uploadBox').hidden = false;
  $('#uploadMsg').textContent = `Loading ${file.name}…`;
  const xhr = new XMLHttpRequest();
  xhr.open('POST', '/api/upload?name=' + encodeURIComponent(file.name));
  xhr.upload.onprogress = (e) => {
    if (!e.lengthComputable) return;
    $('#uploadBar').style.width = (e.loaded / e.total * 100) + '%';
    if (e.loaded === e.total) $('#uploadMsg').textContent = /\.gif$/i.test(file.name) ? 'Preparing the GIF for editing…' : 'Reading video details…';
  };
  const fail = (msg) => {
    $('#uploadBox').hidden = true;
    $('#dropErr').hidden = false;
    $('#dropErr').textContent = msg;
  };
  xhr.onerror = () => fail('Upload failed — is the server still running?');
  xhr.onload = () => {
    let r = {};
    try { r = JSON.parse(xhr.responseText); } catch { /* handled below */ }
    if (xhr.status !== 200) return fail(r.error || 'Upload failed.');
    openVideo(r, file);
  };
  xhr.send(file);
}
window.gifMakerUpload = upload;

function openVideo(resp, file, keepClips) {
  // The clips the working video is made of: to begin with just this file. More can be added and joined (see "clips" below).
  if (!keepClips) S.clips = [{ id: resp.id, name: resp.name, dur: resp.info.duration, w: resp.info.width, h: resp.info.height, fps: resp.info.fps, from: 0, to: resp.info.duration, morph: 0, resp, file }];
  S.video = resp;
  S.info = resp.info;
  S.model = null; S.models = {}; S.choice = null; S.choiceManual = false; S.analysisError = null;
  setupEncoders(resp.encoders || ['ffmpeg']);
  S.crop = null; S.cropMode = false; S.cropAspect = null; S.speed = 1;
  S.items = []; S.selItem = null; ovTracking = null;
  S.lasso = false; S.draft = null; ovLayer.classList.remove('lasso'); $('#addBlur').classList.remove('on');
  fxReset(file);
  $('#loopInfo').textContent = '';
  $('#loopNext').hidden = true;
  const i = S.info;
  S.sel = { start: 0, end: Math.min(i.duration, 6) };
  S.view = { a: 0, b: i.duration };

  $('#drop').hidden = true;
  $('#uploadBox').hidden = true;
  $('#work').hidden = false;
  $('#newBtn').hidden = false;
  $('#fileInfo').textContent = [resp.name, `${i.width}×${i.height}`, `${+i.fps.toFixed(2)} fps`, fmtTime(i.duration),
    i.codec + (i.hdr ? ' HDR' : ''), fmtMB(i.size || file.size)].join('  ·  ');
  layoutPlayer();

  proxyTried = false;
  $('#playerMsg').hidden = true;
  if (vid.src.startsWith('blob:')) URL.revokeObjectURL(vid.src);
  vid.src = resp.playUrl || URL.createObjectURL(file); // a GIF plays from the server's working copy

  ensureSelVisible();
  renderTimeline();
  renderCrop();
  renderLoop();
  renderOverlay();
  loadThumbs();
  renderOptions();
  renderClips();
  scheduleAnalysis(0);
}

// ---------- clips ----------
// The GIF is made from one working video. Adding more clips joins them, in order, into a new working
// video on the server (the same renderer as the Video editor), which then opens here in place of the
// first one. Each join is a straight cut or a morph, and "Find the best spot" trims the two clips to
// where they look most alike.

const CLIP_JOINS = [[0, 'Cut'], [0.3, 'Morph 0.3 s'], [0.6, '0.6 s'], [1, '1 s'], [1.5, '1.5 s']];
const clipWhole = (c) => c.from < 0.02 && c.to > c.dur - 0.02;

function renderClips() {
  const list = S.clips || [], busy = !!S.clipBusy;
  $('#clips').classList.toggle('busy', busy);
  $('#clipList').innerHTML = list.length < 2 && list.every(clipWhole) ? '' : list.map((c, i) => `${i ? `
    <div class="clip-join" data-i="${i}">
      <div class="chips">${CLIP_JOINS.map(([v, l]) => `<button data-morph="${v}" class="${v === c.morph ? 'on' : ''}">${l}</button>`).join('')}</div>
      <button class="ghost" data-find="1" title="Trims the end of the clip above and the start of the one below to the two moments that look most alike">Find the best spot</button>
    </div>` : ''}
    <div class="clip-row" data-i="${i}">
      <b>${i + 1}. ${esc(c.name)}</b>
      <small>${clipWhole(c) ? fmtTime(c.dur) : `${fmtTime(c.from)} – ${fmtTime(c.to)} of ${fmtTime(c.dur)}`}</small>
      ${clipWhole(c) ? '' : '<button class="ghost" data-whole="1" title="Use the whole clip again">Whole clip</button>'}
      ${i ? '<button class="ghost" data-up="1" title="Move earlier">↑</button>' : ''}
      ${list.length > 1 ? '<button class="ghost" data-del="1" title="Remove this clip">×</button>' : ''}
    </div>`).join('');
  $('#clipMsg').textContent = S.clipBusy || S.clipMsg || (list.length > 1 ? 'Changing the clips starts the selection, crop and captions afresh, so set the clips up first.' : '');
  $('#clipMsg').classList.toggle('error', !busy && !!S.clipError);
}

function clipSay(msg, error) { S.clipMsg = msg; S.clipError = !!error; renderClips(); }

// Makes the working video from the clips as they now are, and opens it.
async function joinClips(note = '') {
  const list = S.clips, first = list[0], tok = S.clipTok = (S.clipTok || 0) + 1;
  S.clipMsg = note; S.clipError = false;
  if (list.length === 1 && clipWhole(first)) { openVideo(first.resp, first.file, true); return; }
  const even = (n) => Math.max(2, Math.round(n / 2) * 2);
  const k = Math.min(1, 1920 / Math.max(first.w, first.h)), w = even(first.w * k), h = even(first.h * k), shape = w / h;
  let at = 0;
  const clips = list.map((c, i) => {
    const m = c.w / c.h, o = { media: c.id, start: at, in: c.from, dur: c.to - c.from, layer: 0, muted: true, morph: i && c.morph ? c.morph : undefined,
      box: { x: 0.5, y: 0.5, w: m > shape ? 1 : m / shape, h: m > shape ? shape / m : 1 } }; // the whole clip, with bars where its shape differs from the first
    at += o.dur;
    return o;
  });
  vid.pause();
  S.clipBusy = 'Joining the clips…';
  renderClips();
  try {
    const r = await runJob('/api/edit/render', { w, h, fps: clamp(Math.round(first.fps), 10, 60), bg: '#000000', quality: 'high', clips }, (j) => {
      S.clipBusy = `${j.message || 'Joining the clips'}… ${Math.round(j.progress * 100)}%`;
      renderClips();
    }, () => S.clipTok === tok && S.clips === list);
    S.clipBusy = '';
    openVideo({ id: r.id, name: list.length > 1 ? `${list.length} clips joined` : first.name, info: r.info, encoders: r.encoders, playUrl: r.playUrl }, { size: r.size, lastModified: Date.now(), name: r.name }, true);
  } catch (e) {
    if (e.message === 'superseded') return;
    S.clipBusy = '';
    clipSay('Could not join the clips: ' + e.message, true);
  }
}

async function addClips(files) {
  if (!S.video || S.clipBusy || S.encoding) return;
  const list = S.clips, failed = [];
  for (const [i, file] of files.entries()) {
    S.clipBusy = `Adding ${files.length > 1 ? `${i + 1} of ${files.length}: ` : ''}${file.name}…`;
    renderClips();
    try {
      const res = await fetch('/api/upload?name=' + encodeURIComponent(file.name), { method: 'POST', body: file });
      const r = await res.json().catch(() => ({ error: 'Unexpected response from the server' }));
      if (!res.ok) throw new Error(r.error || res.statusText);
      list.push({ id: r.id, name: r.name, dur: r.info.duration, w: r.info.width, h: r.info.height, fps: r.info.fps, from: 0, to: r.info.duration, morph: 0, resp: r, file });
    } catch (e) {
      failed.push(`${file.name} (${e.message})`);
    }
  }
  S.clipBusy = '';
  if (S.clips !== list) return; // another video was opened meanwhile
  const note = failed.length ? `Could not add ${failed.join(', ')}` : '';
  if (list.length > 1) await joinClips(note); else clipSay(note, true);
}
$('#clipAdd').addEventListener('change', (e) => { addClips([...e.target.files]); e.target.value = ''; });

$('#clipList').addEventListener('click', async (e) => {
  const row = e.target.closest('[data-i]'), d = e.target.dataset;
  if (!row || S.clipBusy || S.encoding) return;
  const list = S.clips, i = Number(row.dataset.i), c = list[i];
  if (d.morph != null) { if (c.morph === Number(d.morph)) return; c.morph = Number(d.morph); return joinClips(); }
  if (d.whole) { c.from = 0; c.to = c.dur; return joinClips(); }
  if (d.del) { list.splice(i, 1); return joinClips(); }
  if (d.up) { list.splice(i - 1, 0, list.splice(i, 1)[0]); return joinClips(); }
  if (d.find) {
    const a = list[i - 1];
    S.clipBusy = 'Looking for the best spot…';
    renderClips();
    try {
      const r = await runJob('/api/joinfind', { a: { media: a.id, from: a.from, to: a.to }, b: { media: c.id, from: c.from, to: c.to } }, null, () => S.clips === list);
      const cutA = Math.max(0, a.to - r.aEnd), cutB = Math.max(0, r.bStart - c.from);
      a.to -= cutA; c.from += cutB;
      S.clipBusy = '';
      const note = (cutA + cutB < 0.02 ? 'The cut was already at the best spot' : `Cut moved: ${cutA.toFixed(2)} s off the end of clip ${i}, ${cutB.toFixed(2)} s off the start of clip ${i + 1}`) +
        (r.seam <= r.step * 1.5 ? ' — a close match, even a straight cut should pass.' : r.seam <= r.step * 4 ? ' — a fair match; a short Morph will hide the seam.' : ' — the closest there is, but the two differ a lot. A longer Morph will help.');
      if (cutA + cutB < 0.02) return clipSay(note);
      return joinClips(note);
    } catch (err) {
      S.clipBusy = '';
      if (err.message !== 'superseded') clipSay('Could not look for a spot: ' + err.message, true);
    }
  }
});

// If the browser can't decode this file (e.g. some HEVC / MKV), fall back to a server-made preview copy.
let proxyTried = false;
async function useProxy() {
  if (proxyTried || !S.video) return;
  proxyTried = true;
  const id = S.video.id;
  const msg = $('#playerMsg');
  msg.hidden = false;
  try {
    const r = await runJob('/api/proxy/' + id, {}, (j) => {
      msg.textContent = `Your browser can't play this format directly — preparing a preview… ${Math.round(j.progress * 100)}%`;
    }, () => S.video && S.video.id === id);
    vid.src = r.url;
    msg.hidden = true;
  } catch (e) {
    if (e.message !== 'superseded') msg.textContent = 'Preview unavailable: ' + e.message + ' You can still set times by typing them.';
  }
}
vid.addEventListener('error', useProxy);
vid.addEventListener('loadedmetadata', () => { vid.playbackRate = S.speed; if (!vid.videoWidth) useProxy(); });

// ---------- timeline ----------

const pct = (t) => (t - S.view.a) / (S.view.b - S.view.a) * 100;

function timeAt(e) {
  const r = tl.getBoundingClientRect();
  return clamp(S.view.a + (e.clientX - r.left) / r.width * (S.view.b - S.view.a), 0, S.info.duration);
}

function seek(t) {
  if (!S.info) return;
  vid.currentTime = clamp(t, 0, Math.max(0, S.info.duration - 0.01));
}

function renderTimeline() {
  if (!S.info) return;
  const { start, end } = S.sel;
  $('#range').style.left = pct(start) + '%';
  $('#range').style.width = (pct(end) - pct(start)) + '%';
  $('#shadeL').style.width = clamp(pct(start), 0, 100) + '%';
  $('#shadeR').style.width = clamp(100 - pct(end), 0, 100) + '%';
  $('#va').textContent = fmtTime(S.view.a);
  $('#vb').textContent = fmtTime(S.view.b);
  for (const [id, v] of [['#inStart', fmtTime(start)], ['#inEnd', fmtTime(end)], ['#inLen', selLen().toFixed(1)]]) {
    if (document.activeElement !== $(id)) $(id).value = v;
  }
  renderLanes();
}

function setView(a, b) {
  const dur = S.info.duration;
  const span = clamp(b - a, Math.min(dur, 2), dur);
  a = clamp(a, 0, dur - span);
  S.view = { a, b: a + span };
  renderTimeline();
  loadThumbs();
}

function zoomToSelection() {
  const len = selLen();
  const span = Math.max(len * 3, 15);
  setView(S.sel.start + len / 2 - span / 2, S.sel.start + len / 2 + span / 2);
}

function ensureSelVisible() {
  const span = S.view.b - S.view.a;
  if (selLen() < span * 0.04 || S.sel.end < S.view.a || S.sel.start > S.view.b) zoomToSelection();
}

let thumbTimer;
function loadThumbs() {
  clearTimeout(thumbTimer);
  thumbTimer = setTimeout(() => {
    if (!S.video) return;
    const box = $('#thumbs');
    const n = clamp(Math.round(tl.clientWidth / (tl.clientHeight * S.info.width / S.info.height)), 4, 24);
    const span = S.view.b - S.view.a;
    box.innerHTML = '';
    for (let i = 0; i < n; i++) {
      const img = new Image();
      img.draggable = false;
      img.alt = '';
      img.src = `/thumb/${S.video.id}?t=${(S.view.a + span * (i + 0.5) / n).toFixed(2)}`;
      box.append(img);
    }
  }, 200);
}

let drag = null;
tl.addEventListener('pointerdown', (e) => {
  if (!S.info || e.button !== 0) return;
  tl.setPointerCapture(e.pointerId);
  const t = timeAt(e);
  const mode = e.target.dataset.h || (e.target.closest('#range') ? 'body' : 'seek');
  drag = { mode, x0: e.clientX, t0: t, sel0: { ...S.sel }, moved: false, changed: false };
  if (mode !== 'seek') vid.pause();
  if (mode === 'seek') seek(t);
  if (mode === 'start' || mode === 'end') seek(S.sel[mode]);
});
tl.addEventListener('pointermove', (e) => {
  if (!drag) return;
  const t = timeAt(e);
  const dur = S.info.duration;
  if (Math.abs(e.clientX - drag.x0) > 3) drag.moved = true;
  if (drag.mode === 'start') {
    S.sel.start = clamp(t, Math.max(0, S.sel.end - MAX_LEN), S.sel.end - MIN_LEN);
    seek(S.sel.start);
    drag.changed = true;
  } else if (drag.mode === 'end') {
    S.sel.end = clamp(t, S.sel.start + MIN_LEN, Math.min(dur, S.sel.start + MAX_LEN));
    seek(S.sel.end);
    drag.changed = true;
  } else if (drag.mode === 'body' && drag.moved) {
    const len = drag.sel0.end - drag.sel0.start;
    const s = clamp(drag.sel0.start + (t - drag.t0), 0, dur - len);
    S.sel = { start: s, end: s + len };
    seek(s);
    drag.changed = true;
  } else if (drag.mode === 'seek') {
    seek(t);
  }
  renderTimeline();
});
const endDrag = () => {
  if (!drag) return;
  if (drag.mode === 'body' && !drag.moved) seek(drag.t0);
  if (drag.changed) selectionChanged();
  drag = null;
};
tl.addEventListener('pointerup', endDrag);
tl.addEventListener('pointercancel', endDrag);

tl.addEventListener('wheel', (e) => {
  if (!S.info) return;
  e.preventDefault();
  const span = S.view.b - S.view.a;
  if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
    const d = (e.deltaX || e.deltaY) / tl.clientWidth * span;
    return setView(S.view.a + d, S.view.b + d);
  }
  const t = timeAt(e);
  const f = (t - S.view.a) / span;
  const ns = clamp(span * (e.deltaY > 0 ? 1.25 : 0.8), Math.min(S.info.duration, 2), S.info.duration);
  setView(t - f * ns, t - f * ns + ns);
}, { passive: false });

window.addEventListener('resize', () => { if (S.video) loadThumbs(); });

// ---------- selection + transport ----------

function setSelection(start, end, keepModel) {
  const dur = S.info.duration;
  start = clamp(start, 0, dur - MIN_LEN);
  end = clamp(end, start + MIN_LEN, Math.min(dur, start + MAX_LEN));
  S.sel = { start, end };
  selectionChanged(keepModel);
}

function selectionChanged(keepModel) {
  renderTimeline();
  renderLoop();
  renderOverlay();
  if (!keepModel) {
    S.models = {};
    S.stale = true;
    scheduleAnalysis();
  }
  renderOptions();
}

function setStartAtPlayhead() {
  const t = vid.currentTime;
  const len = selLen();
  // Keep the end if it is still ahead of the new start; otherwise carry the current length forward.
  setSelection(t, S.sel.end > t + MIN_LEN && S.sel.end - t <= MAX_LEN ? S.sel.end : t + len);
  ensureSelVisible();
}

function setEndAtPlayhead() {
  const t = vid.currentTime;
  const len = selLen();
  const start = S.sel.start < t - MIN_LEN && t - S.sel.start <= MAX_LEN ? S.sel.start : Math.max(0, t - len);
  setSelection(start, Math.max(t, start + MIN_LEN));
  ensureSelVisible();
}

function togglePlay() {
  if (!S.info) return;
  if (vid.paused) {
    if ($('#loop').checked && (vid.currentTime < S.sel.start - 0.05 || vid.currentTime >= S.sel.end - 0.05)) seek(S.sel.start);
    vid.play().catch(() => {});
  } else {
    vid.pause();
  }
}

$('#play').onclick = togglePlay;
vid.onplay = vid.onpause = () => { $('#play').textContent = vid.paused ? 'Play' : 'Pause'; };
$('#setStart').onclick = setStartAtPlayhead;
$('#setEnd').onclick = setEndAtPlayhead;
$('#zoomSel').onclick = zoomToSelection;
$('#zoomAll').onclick = () => setView(0, S.info.duration);

function bindTimeInput(id, apply) {
  const el = $(id);
  el.addEventListener('change', () => {
    const t = parseTime(el.value);
    if (t != null) apply(t);
    el.blur();
    renderTimeline();
    ensureSelVisible();
  });
  el.addEventListener('keydown', (e) => { if (e.key === 'Enter') el.blur(); });
}
bindTimeInput('#inStart', (t) => { setSelection(t, t < S.sel.end - MIN_LEN ? S.sel.end : t + selLen()); seek(S.sel.start); });
bindTimeInput('#inEnd', (t) => { if (t > S.sel.start) setSelection(S.sel.start, t); seek(S.sel.end); });
bindTimeInput('#inLen', (t) => { if (t > 0) setSelection(S.sel.start, S.sel.start + t); });

function tick() {
  if (S.info) {
    const t = vid.currentTime;
    if (!vid.paused && !drag && $('#loop').checked && t >= S.sel.end && t < S.sel.end + 0.5) seek(S.sel.start);
    const x = pct(t);
    $('#ph').style.display = x < 0 || x > 100 ? 'none' : '';
    $('#ph').style.left = x + '%';
    $('#clock').textContent = fmtTime(t);
    const fresh = fxTick(t); // before the items, so a blur is made from the filtered picture as it is now
    if (S.items.length && (t !== ovPaintedT || (fresh && hasBlur()))) paintOverlay(); // timed and followed items change with the playhead
    $('#ovPh').style.display = $('#ph').style.display;
    $('#ovPh').style.left = x + '%';
  }
  requestAnimationFrame(tick);
}
requestAnimationFrame(tick);

document.addEventListener('keydown', (e) => {
  if (document.body.dataset.tab !== 'gif') return; // the photo tabs have their own keys
  if (!S.info || e.ctrlKey || e.metaKey || e.altKey) return;
  if (/^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName) && e.target.type !== 'checkbox') return;
  const step = e.shiftKey ? 1 : 1 / S.info.fps;
  if (e.key === ' ') { e.preventDefault(); if (e.target.tagName !== 'BUTTON') togglePlay(); else e.target.click(); }
  else if (e.key === 'i' || e.key === 'I') setStartAtPlayhead();
  else if (e.key === 'o' || e.key === 'O') setEndAtPlayhead();
  else if ((e.key === 'Delete' || e.key === 'Backspace') && selItem()) removeItem(selItem());
  else if (e.key === 'ArrowLeft') { e.preventDefault(); vid.pause(); seek(vid.currentTime - step); }
  else if (e.key === 'ArrowRight') { e.preventDefault(); vid.pause(); seek(vid.currentTime + step); }
});

// ---------- analysis + options ----------

let analysisTimer;
function scheduleAnalysis(delay = 500) {
  clearTimeout(analysisTimer);
  S.analysisToken++; // invalidates any analysis still in flight
  analysisTimer = setTimeout(analyze, delay);
}
function cancelAnalysis() {
  clearTimeout(analysisTimer);
  S.analysisToken++;
}

async function analyze() {
  const token = ++S.analysisToken;
  const encoder = S.encoder;
  const current = () => token === S.analysisToken;
  S.analyzing = true; S.analysisProgress = 0; S.analysisError = null;
  renderOptions();
  try {
    const model = await runJob('/api/analyze', { id: S.video.id, start: S.sel.start, dur: selLen(), encoder, crop: S.crop, speed: S.speed }, (j) => {
      if (!current()) return;
      S.analysisProgress = j.progress;
      const bar = $('#analysisBar');
      if (bar) bar.style.width = (j.progress * 100) + '%';
    }, current);
    if (!current()) return;
    S.models[encoder] = model;
    S.model = model;
    S.stale = false;
  } catch (e) {
    if (e.message === 'superseded' || !current()) return;
    S.analysisError = e.message;
  }
  S.analyzing = false;
  renderOptions();
}

// Largest width that fits the target for one fps/compression combination, from the measured size model.
function solve(fps, comp, D, T) {
  const base = S.model.rates[comp.id][fps] * outLenFor(D, fps); // predicted bytes at the reference width
  let w = S.model.w1 * Math.pow(0.96 * T / base, 1 / comp.p);
  const full = w >= srcW();
  w = Math.max(16, Math.floor(full ? srcW() : w));
  return {
    fps, comp, w, full,
    h: Math.max(2, Math.round(w * srcH() / srcW())),
    est: base * Math.pow(w / S.model.w1, comp.p),
  };
}

function allOptions(D, T) {
  const out = [];
  for (const fps of S.model.fpsList) for (const comp of S.model.comps) out.push(solve(fps, comp, D, T));
  return out;
}

// Rough visual ranking: resolution up to a comfortable viewing size, smoothness, and compression quality.
function score(o) {
  const idealW = Math.min(srcW(), 720 * Math.min(1, srcW() / srcH()));
  const topFps = Math.min(50, S.model.fpsList[0]);
  return Math.pow(Math.min(1, o.w / idealW), 0.6) * Math.pow(Math.min(1, o.fps / topFps), 0.5) * o.comp.q;
}

const maxBy = (list, fn) => list.reduce((best, o) => (best == null || fn(o) > fn(best) ? o : best), null);
const same = (a, b) => a && b && a.fps === b.fps && a.comp.id === b.comp.id;

function currentOption() {
  if (!S.model) return null;
  const opts = allOptions(selLen(), targetBytes());
  const best = maxBy(opts, score);
  let cur = S.choiceManual && S.choice ? opts.find((o) => o.fps === S.choice.fps && o.comp.id === S.choice.comp) : null;
  if (!cur) {
    cur = best;
    S.choiceManual = false;
  }
  S.choice = { fps: cur.fps, comp: cur.comp.id };
  return { opts, best, cur };
}

function renderOptions() {
  const box = $('#options');
  if (!S.info) return;
  for (const b of document.querySelectorAll('#targetChips button')) b.classList.toggle('on', Number(b.dataset.mb) === Number($('#target').value));

  let status = '';
  if (S.analyzing || S.stale) {
    status = `<div class="status"><span>Analysing your selection…</span><div class="bar"><i id="analysisBar" style="width:${S.analysisProgress * 100}%"></i></div></div>`;
  }
  if (S.analysisError) status = `<p class="error">Analysis failed: ${esc(S.analysisError)}</p>`;
  if (!S.model) {
    box.className = 'panel';
    box.innerHTML = `<div class="panel-head">Options</div>${status || '<p class="hint">Waiting for analysis…</p>'}`;
    return;
  }

  const D = selLen(), T = targetBytes();
  const { opts, best, cur } = currentOption();
  const topFps = S.model.fpsList[0];
  const smooth = maxBy(opts.filter((o) => o.fps === topFps), score);
  const sharp = maxBy(opts.filter((o) => o.comp.q >= 0.95 && o.fps >= Math.min(20, topFps)), (o) => o.w + score(o));

  // Recommended cards (merged when two picks coincide)
  const picks = [];
  for (const [tag, o, why] of [
    ['Best balance', best, 'The best overall mix of sharpness, smoothness and clean colour for this budget.'],
    ['Smoothest', smooth, `Highest frame rate your source supports (${topFps} fps), at the best quality that fits.`],
    ['Sharpest', sharp, 'Largest picture with high-quality colour, trading away some frame rate.'],
  ]) {
    const hit = picks.find((p) => same(p.o, o));
    if (hit) hit.tags.push(tag);
    else picks.push({ tags: [tag], o, why });
  }
  const cards = picks.map(({ tags, o, why }) => `
    <button class="card ${same(o, cur) ? 'on' : ''}" data-fps="${o.fps}" data-comp="${o.comp.id}">
      <span class="tag">${tags.join(' · ')}</span>
      <span class="big">${o.w}×${o.h} · ${o.fps} fps · ${o.comp.label}</span>
      <span class="est">≈ ${fmtMB(o.est)}</span>
      <span class="sub">${tags.length > 1 ? 'Also the ' + tags.slice(1).join(' and ').toLowerCase() + ' option. ' : ''}${why}</span>
    </button>`).join('');

  // Full grid
  const head = S.model.comps.map((c) => `<th title="${esc(c.desc)}">${c.label}</th>`).join('');
  const rows = S.model.fpsList.map((fps) => `<tr><th class="fps">${fps} fps</th>${S.model.comps.map((c) => {
    const o = opts.find((x) => x.fps === fps && x.comp.id === c.id);
    const cls = [same(o, cur) ? 'on' : '', o.w < 200 ? 'tiny' : '', o.full ? 'full' : ''].join(' ');
    return `<td><button class="cell ${cls}" data-fps="${fps}" data-comp="${c.id}" title="${esc(c.desc)}">${o.w}×${o.h}<small>${o.full ? 'full res · ' : ''}${fmtMB(o.est)}</small></button></td>`;
  }).join('')}</tr>`).join('');

  // Length trade-offs for the current pick
  const lens = [15, 12, 10, 8, 6, 5, 4, 3, 2].filter((l) => l < D - 0.25).slice(0, 4);
  const lenChips = [`<button class="on" disabled>${D.toFixed(1)} s → ${cur.w}px</button>`]
    .concat(lens.map((l) => `<button data-len="${l}">${l} s → ${solve(cur.fps, cur.comp, l, T).w}px</button>`)).join('');

  let note = '';
  if (opts.every((o) => o.full)) {
    note = `<div class="note">Everything fits at full source resolution — your budget has room to spare. Pick Pristine at the top frame rate, or lower the target.</div>`;
  } else if (cur.w < 200) {
    note = `<div class="note warn">This budget is tight for ${D.toFixed(1)} s — the picture gets small. Shorten the clip, drop the frame rate, or raise the target.</div>`;
  } else if (D > 12) {
    note = `<div class="note">Long clips eat the budget quickly. Trimming to 5–10 s gives a noticeably larger, cleaner GIF.</div>`;
  }

  const enc = S.encoding;
  const create = enc
    ? `<button class="btn primary" disabled>Creating…</button>
       <div class="bar"><i style="width:${enc.progress * 100}%"></i></div>
       <div class="sum">${esc(enc.message || 'Starting…')}</div>`
    : `<button class="btn primary" id="create" ${S.analyzing || S.stale ? 'disabled' : ''}>Create GIF</button>
       <div class="sum">${cur.w}×${cur.h} · ${cur.fps} fps · ${cur.comp.label} · ${outLenFor(D, cur.fps).toFixed(1)} s · ≈ ${fmtMB(cur.est)} of ${fmtMB(T)}</div>`;

  box.className = 'panel' + (S.analyzing || S.stale ? ' stale' : '');
  box.innerHTML = `
    <div class="panel-head">Recommended for ${fmtMB(T)}</div>
    ${status}
    <div class="cards">${cards}</div>
    <div class="panel-head section">All combinations — frame rate × compression</div>
    <table class="matrix"><thead><tr><th class="fps"></th>${head}</tr></thead><tbody>${rows}</tbody></table>
    <p class="hint">Each cell is the largest picture that fits the target. Sizes are estimates from test encodes of your selection; the final GIF is measured and adjusted to land under the target.</p>
    <div class="panel-head section">Length</div>
    <div class="chips lens" style="margin-left:0">${lenChips}</div>
    ${note}
    <div class="create">${create}</div>`;
}

$('#options').addEventListener('click', (e) => {
  const pick = e.target.closest('[data-fps]');
  const len = e.target.closest('[data-len]');
  if (pick) {
    S.choice = { fps: Number(pick.dataset.fps), comp: pick.dataset.comp };
    S.choiceManual = true;
    renderOptions();
  } else if (len) {
    // Shortening keeps the same footage, so the existing size model still applies.
    setSelection(S.sel.start, S.sel.start + Number(len.dataset.len), true);
  } else if (e.target.id === 'create') {
    createGif();
  }
});

$('#target').addEventListener('input', renderOptions);
$('#targetChips').addEventListener('click', (e) => {
  if (!e.target.dataset.mb) return;
  $('#target').value = e.target.dataset.mb;
  renderOptions();
});

// ---------- crop ----------

const cropLayer = $('#cropLayer');
const MIN_CROP = 32;

// The player shows what will be in the GIF: with a crop set it takes the crop's shape and the video
// (with everything laid over it) is enlarged and shifted so the cropped part fills it. While the crop
// is being edited the whole frame is shown again.
function layoutPlayer() {
  if (!S.info) return;
  const W = S.info.width, H = S.info.height;
  const c = (!S.cropMode && S.crop) || { x: 0, y: 0, w: W, h: H };
  const p = $('.player').style, st = $('#stage').style;
  p.aspectRatio = `${c.w} / ${c.h}`;
  p.maxWidth = `calc(62vh * ${c.w / c.h})`;
  p.marginInline = 'auto';
  st.width = (W / c.w * 100) + '%';
  st.height = (H / c.h * 100) + '%';
  st.left = (-c.x / c.w * 100) + '%';
  st.top = (-c.y / c.h * 100) + '%';
}

function renderCrop() {
  if (!S.info) return;
  const W = S.info.width, H = S.info.height;
  const c = S.crop || { x: 0, y: 0, w: W, h: H };
  layoutPlayer();
  cropLayer.hidden = !S.cropMode; // outside crop editing the player is zoomed to the crop, so there is nothing to mark
  cropLayer.classList.toggle('edit', S.cropMode);
  const box = $('#cropBox').style;
  box.left = (c.x / W * 100) + '%';
  box.top = (c.y / H * 100) + '%';
  box.width = (c.w / W * 100) + '%';
  box.height = (c.h / H * 100) + '%';
  $('#cropBtn').textContent = S.cropMode ? 'Done' : 'Edit crop';
  $('#cropBtn').classList.toggle('on', S.cropMode);
  $('#cropAspects').hidden = !S.cropMode;
  $('#cropReset').hidden = !S.crop;
  $('#cropInfo').textContent = S.crop ? `${c.w}×${c.h} of ${W}×${H}` : (S.cropMode ? 'Drag the corners or edges on the video' : 'Full frame');
  for (const b of document.querySelectorAll('#cropAspects button')) {
    b.classList.toggle('on', S.cropAspect ? Math.abs(Number(b.dataset.a) - S.cropAspect) < 0.001 : b.dataset.a === 'free');
  }
}

function setCropBox(c) {
  const W = S.info.width, H = S.info.height;
  const w = clamp(Math.round(c.w), Math.min(MIN_CROP, W), W), h = clamp(Math.round(c.h), Math.min(MIN_CROP, H), H);
  const x = clamp(Math.round(c.x), 0, W - w), y = clamp(Math.round(c.y), 0, H - h);
  S.crop = x === 0 && y === 0 && w === W && h === H ? null : { x, y, w, h };
  renderCrop();
}

// The crop changes what gets encoded, so sizes have to be measured again.
function cropChanged() {
  renderCrop();
  selectionChanged();
}

let cropDrag = null;
cropLayer.addEventListener('pointerdown', (e) => {
  if (!S.cropMode || e.button !== 0) return;
  const mode = e.target.dataset.c || (e.target.id === 'cropBox' ? 'move' : null);
  if (!mode) return;
  e.preventDefault();
  cropLayer.setPointerCapture(e.pointerId);
  const r = cropLayer.getBoundingClientRect();
  cropDrag = { mode, r, x0: e.clientX, y0: e.clientY, box: S.crop || { x: 0, y: 0, w: S.info.width, h: S.info.height } };
});
cropLayer.addEventListener('pointermove', (e) => {
  if (!cropDrag) return;
  const W = S.info.width, H = S.info.height, a = S.cropAspect;
  const { mode: m, r, box } = cropDrag;
  if (m === 'move') {
    return setCropBox({ ...box, x: box.x + (e.clientX - cropDrag.x0) / r.width * W, y: box.y + (e.clientY - cropDrag.y0) / r.height * H });
  }
  const px = clamp((e.clientX - r.left) / r.width, 0, 1) * W;
  const py = clamp((e.clientY - r.top) / r.height, 0, 1) * H;
  let x = box.x, y = box.y, x2 = box.x + box.w, y2 = box.y + box.h;
  if (m.includes('w')) x = Math.min(px, x2 - MIN_CROP);
  if (m.includes('e')) x2 = Math.max(px, x + MIN_CROP);
  if (m.includes('n')) y = Math.min(py, y2 - MIN_CROP);
  if (m.includes('s')) y2 = Math.max(py, y + MIN_CROP);
  let w = x2 - x, h = y2 - y;
  if (a) {
    if (m === 'n' || m === 's') { // height drives width, centred on the old box
      w = Math.min(h * a, W);
      h = w / a;
      x = clamp(box.x + box.w / 2 - w / 2, 0, W - w);
      if (m === 'n') y = y2 - h;
    } else { // width drives height, anchored on the opposite edge
      const room = m.includes('n') ? y2 : H - y;
      h = w / a;
      if (h > room) { h = room; w = h * a; }
      if (m.includes('w')) x = x2 - w;
      if (m.includes('n')) y = y2 - h;
    }
  }
  setCropBox({ x, y, w, h });
});
const endCropDrag = () => {
  if (!cropDrag) return;
  cropDrag = null;
  cropChanged();
};
cropLayer.addEventListener('pointerup', endCropDrag);
cropLayer.addEventListener('pointercancel', endCropDrag);

$('#cropBtn').onclick = () => {
  S.cropMode = !S.cropMode;
  if (S.cropMode) vid.pause();
  renderCrop();
};
$('#cropReset').onclick = () => {
  S.crop = null;
  S.cropAspect = null;
  cropChanged();
};
$('#cropAspects').addEventListener('click', (e) => {
  const v = e.target.dataset.a;
  if (!v) return;
  S.cropAspect = v === 'free' ? null : Number(v);
  if (S.cropAspect) { // largest box of that shape around the current crop's centre
    const W = S.info.width, H = S.info.height, a = S.cropAspect;
    const c = S.crop || { x: 0, y: 0, w: W, h: H };
    const w = Math.min(W, H * a), h = w / a;
    setCropBox({ x: c.x + c.w / 2 - w / 2, y: c.y + c.h / 2 - h / 2, w, h });
    return cropChanged();
  }
  renderCrop();
});

// ---------- loop ----------

function renderLoop() {
  closePreview(); // anything that reaches here may have changed what the loop looks like
  const L = S.loop;
  for (const b of document.querySelectorAll('#repeatChips button')) b.classList.toggle('on', (b.dataset.rep === '1') === L.repeat);
  for (const b of document.querySelectorAll('#loopChips button')) b.classList.toggle('on', b.dataset.loop === L.mode);
  for (const b of document.querySelectorAll('#fadeChips button')) b.classList.toggle('on', Number(b.dataset.fade) === L.fade);
  $('#fadeChips').hidden = L.mode !== 'crossfade' && L.mode !== 'morph';
  for (const b of document.querySelectorAll('#speedChips button')) b.classList.toggle('on', Number(b.dataset.speed) === S.speed);
  if (S.info) {
    vid.playbackRate = S.speed; // the source player previews the speed too
    const clip = selLen() / S.speed;
    $('#speedInfo').textContent = S.speed === 1 ? '' :
      `${selLen().toFixed(1)} s of video → ${clip.toFixed(1)} s of GIF` + (S.speed < 1 && S.info.fps * S.speed < 20 ? ` · only ${Math.round(S.info.fps * S.speed)} real frames per second, so it will look steppy` : '');
  }
  const fade = S.info ? fadeFor(selLen()) : L.fade;
  $('#loopHint').textContent = {
    none: 'The GIF cuts from the last frame straight back to the first.',
    morph: `The last ${fade.toFixed(2)} s is reshaped into the start of the clip: whatever moved between the two slides into place, rather than one picture fading through the other. Works best when the end and the start show the same things in different positions. The GIF comes out ${fade.toFixed(2)} s shorter than the selection.`,
    crossfade: `The start of the clip is dissolved over the last ${fade.toFixed(2)} s, so the end flows back into the beginning with no jump. The GIF comes out ${fade.toFixed(2)} s shorter than the selection.`,
    bounce: 'Plays forward, then backward. Never jumps, but motion reverses and it doubles the frames — so the picture is smaller for the same budget.',
  }[L.mode];
}

$('#speedChips').addEventListener('click', (e) => {
  const v = Number(e.target.dataset.speed);
  if (!v || v === S.speed || !S.info) return;
  S.speed = v;
  selectionChanged(); // different frames end up in the GIF, so sizes are measured again
});
$('#repeatChips').addEventListener('click', (e) => {
  if (!e.target.dataset.rep) return;
  S.loop.repeat = e.target.dataset.rep === '1';
  renderLoop();
});
$('#loopChips').addEventListener('click', (e) => {
  if (!e.target.dataset.loop) return;
  S.loop.mode = e.target.dataset.loop;
  renderLoop();
  renderOptions(); // output length changed, so the sizes do too
});
$('#fadeChips').addEventListener('click', (e) => {
  if (!e.target.dataset.fade) return;
  S.loop.fade = Number(e.target.dataset.fade);
  renderLoop();
  renderOptions();
});

// The loop finder returns its best cut and a few runners-up of other lengths; "Try another" steps through them.
let loopPicks = null;
function showLoopPick(i) {
  const L = loopPicks, c = L.picks[i], out = $('#loopInfo');
  L.i = i;
  setSelection(c.start, c.end);
  ensureSelVisible();
  seek(S.sel.start);
  const moved = Math.abs(S.sel.start - L.from) > 0.001 ? `Start moved to ${fmtTime(S.sel.start)}, end` : 'End moved';
  const head = `${L.picks.length > 1 ? `Match ${i + 1} of ${L.picks.length}: ` : ''}${moved} to ${fmtTime(S.sel.end)} (${selLen().toFixed(2)} s)`;
  // Judge the seam against how much this footage normally changes from one frame to the next.
  if (c.seam < 2 || c.seam <= L.step * 1.5) out.textContent = `${head} — the frames match, this should loop cleanly as it is.`;
  else if (c.seam <= L.step * 4) out.textContent = `${head} — a close match; a short Morph will hide the seam.`;
  else out.textContent = `${head} — the closest match, but this footage doesn't repeat. Use Morph or Bounce.`;
  $('#loopNext').hidden = L.picks.length < 2;
}
$('#loopNext').onclick = () => { if (loopPicks && S.info) showLoopPick((loopPicks.i + 1) % loopPicks.picks.length); };

$('#findLoop').onclick = async () => {
  if (!S.info) return;
  const btn = $('#findLoop'), out = $('#loopInfo');
  const id = S.video.id;
  btn.disabled = true;
  $('#loopNext').hidden = true;
  out.textContent = 'Comparing frames…';
  try {
    const from = S.sel.start;
    const r = await runJob('/api/loopfind', { id, start: from, dur: selLen(), crop: S.crop }, null, () => S.video && S.video.id === id);
    loopPicks = { picks: r.picks, step: r.step, from, i: 0 };
    showLoopPick(0);
  } catch (e) {
    if (e.message !== 'superseded') out.textContent = e.message;
  }
  btn.disabled = false;
};

// ---------- loop preview ----------

let previewToken = 0;

function closePreview() {
  previewToken++;
  const pv = $('#pv');
  if (!pv) return;
  pv.pause();
  pv.removeAttribute('src');
  pv.load();
  pv.hidden = true;
  $('#pvBadge').hidden = true;
  $('#previewBtn').textContent = 'Preview loop';
  $('#previewBtn').disabled = false;
}

$('#previewBtn').onclick = async () => {
  if (!S.info) return;
  const pv = $('#pv'), btn = $('#previewBtn'), badge = $('#pvBadge');
  if (!pv.hidden || btn.disabled) return closePreview();
  const token = ++previewToken;
  const current = () => token === previewToken;
  // Use the frame rate of the option that is currently picked, so the preview moves like the GIF will.
  const fps = S.choice ? S.choice.fps : Math.min(30, Math.round(S.info.fps));
  vid.pause();
  btn.textContent = 'Preparing… (cancel)';
  badge.hidden = false;
  badge.textContent = 'Preparing preview…';
  try {
    const overlays = await buildOverlays(), fx = await buildFx();
    if (!current()) return;
    const r = await runJob('/api/preview', {
      overlays, fx, id: S.video.id, start: S.sel.start, dur: selLen(), crop: S.crop, fps,
      loop: S.loop.mode, fade: fadeFor(selLen()), speed: S.speed,
    }, (j) => { if (current()) badge.textContent = `Preparing preview… ${Math.round(j.progress * 100)}%`; }, current);
    if (!current()) return;
    pv.src = r.url;
    pv.hidden = false;
    pv.play().catch(() => {});
    btn.textContent = 'Close preview';
    badge.textContent = `Loop preview · ${r.outDur.toFixed(1)} s at ${fps} fps · not final GIF quality`;
  } catch (e) {
    if (e.message === 'superseded' || !current()) return;
    closePreview();
    $('#loopInfo').textContent = 'Preview failed: ' + e.message;
  }
};

// ---------- captions + stickers ----------
// Items live in source-video coordinates (centre as a fraction of the frame, size as a fraction of
// its height), so they stay put when the crop changes. The same drawing code paints the on-screen
// layer and the transparent PNG the server lays over the frames.

const ovLayer = $('#ovLayer'), ovCanvas = $('#ovCanvas'), ovSel = $('#ovSel');
const mctx = document.createElement('canvas').getContext('2d');
const EMOJI_FONT = '"Segoe UI Emoji", "Apple Color Emoji", "Noto Color Emoji", sans-serif';
const FONTS = {
  impact: (px) => `${px}px Impact, Haettenschweiler, "Arial Narrow Bold", sans-serif`,
  bold: (px) => `900 ${px}px "Arial Black", Arial, sans-serif`,
  clean: (px) => `700 ${px}px "Segoe UI", system-ui, Arial, sans-serif`,
  serif: (px) => `700 ${px}px Georgia, "Times New Roman", serif`,
  comic: (px) => `700 ${px}px "Comic Sans MS", "Comic Sans", cursive`,
  mono: (px) => `700 ${px}px Consolas, "Courier New", monospace`,
};
const STICKERS = ['😂', '🤣', '😍', '😎', '🥳', '😭', '😱', '🤔', '🙄', '😴', '🤯', '🥺', '😡', '🤡', '💀', '👀', '🙈', '😈', '💋', '👍', '👎', '👏', '🙌',
  '💪', '🔥', '💯', '❤️', '💔', '✨', '⭐', '🎉', '🚀', '💥', '⚡', '✅', '❌', '❓', '❗', '👑', '🏆', '💰', '🍿',
  '🏀', '🏈', '⚽', '⚾', '🥎', '🎾', '🏐', '🏒', '🥊', '🎯', '🥇', '📣', '🍭', '🍬', '🍩', '🍒', '🍑', '🌶️',
  '🎄', '🎅', '⛄', '❄️', '🎁', '🎀', '🎃', '👻', '⬅️', '➡️', '⬆️', '⬇️'];

// Stickers with no emoji of their own, drawn here as small vector pictures.
function pomPom(a, b) { // a ball of ribbon strands in two colours, with a handle
  let strands = '';
  for (let i = 0; i < 90; i++) {
    const ang = i * 2.39996, len = 52 + ((i * 37) % 30), bend = ((i * 53) % 21) - 10; // evenly scattered, repeatable
    const x = 100 + Math.cos(ang) * len, y = 96 + Math.sin(ang) * len;
    const cx = 100 + Math.cos(ang + bend / 40) * len * 0.55, cy = 96 + Math.sin(ang + bend / 40) * len * 0.55;
    strands += `<path d="M100 96 Q${cx.toFixed(1)} ${cy.toFixed(1)} ${x.toFixed(1)} ${y.toFixed(1)}" stroke="${i % 3 === 0 ? b : a}" stroke-width="7"/>`;
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 200" width="400" height="400"><g fill="none" stroke-linecap="round">` +
    `<path d="M100 150 V190" stroke="#333" stroke-width="12"/>` +
    `<g opacity="0.35" transform="translate(3 4)" stroke="#000">${strands.replace(/stroke="#[0-9a-f]+"/g, '')}</g>${strands}</g></svg>`;
}
function candyCane(stripe, edge, second) { // a hooked cane with slanted stripes (optionally in two colours)
  const d = 'M40 192 V72 a31 31 0 0 1 62 0 v20';
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 130 214" width="260" height="428"><defs>
    <pattern id="s" width="${second ? 52 : 26}" height="26" patternUnits="userSpaceOnUse" patternTransform="rotate(-38)">
      <rect width="13" height="26" fill="${stripe}"/>${second ? `<rect x="26" width="13" height="26" fill="${second}"/>` : ''}</pattern></defs>
    <g fill="none" stroke-linecap="round">
    <path d="${d}" stroke="${edge}" stroke-width="33"/>
    <path d="${d}" stroke="#ffffff" stroke-width="26"/>
    <path d="${d}" stroke="url(#s)" stroke-width="26"/>
    <path d="M32 188 V72 a39 39 0 0 1 13 -29" stroke="#ffffff" stroke-opacity=".6" stroke-width="4"/></g></svg>`;
}
function popsicle(bands) { // an ice lolly on a stick; one colour, or stacked bands from the top down
  const stops = bands.map((c, i) => `<stop offset="${i / bands.length}" stop-color="${c}"/><stop offset="${(i + 1) / bands.length}" stop-color="${c}"/>`).join('');
  const body = 'M36 150 V66 a44 44 0 0 1 88 0 V150 q0 12 -12 12 H48 q-12 0 -12 -12 z';
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 160 230" width="320" height="460"><defs>
    <linearGradient id="g" x1="0" y1="0" x2="0" y2="1">${stops}</linearGradient></defs>
    <rect x="68" y="150" width="24" height="72" rx="11" fill="#ecc98f" stroke="#9a6b2d" stroke-width="5"/>
    <path d="${body}" fill="url(#g)" stroke="#000000" stroke-opacity=".45" stroke-width="5" stroke-linejoin="round"/>
    <g fill="none" stroke-linecap="round">
    <path d="M65 70 V140 M95 70 V140" stroke="#000000" stroke-opacity=".14" stroke-width="9"/>
    <path d="M49 132 V70 a31 31 0 0 1 12 -24" stroke="#ffffff" stroke-opacity=".65" stroke-width="6"/></g></svg>`;
}
// A round Christmas bauble with a gold cap and hanging loop. `deco` is what is painted on it.
function ornament(color, dark, deco) {
  const arm = '<path d="M0 -46 V46 M-13 -33 L0 -22 L13 -33 M-13 33 L0 22 L13 33"/>';
  const star = (x, y, r) => `<path transform="translate(${x} ${y}) scale(${r})" d="M0 -10 L2.9 -3.1 L9.5 -3.1 L4.2 1.6 L5.9 8.1 L0 4.4 L-5.9 8.1 L-4.2 1.6 L-9.5 -3.1 L-2.9 -3.1 z"/>`;
  const art = {
    plain: '',
    bands: `<path d="M10 104 q22 -14 45 0 t45 0 t45 0 t45 0 v20 q-22 14 -45 0 t-45 0 t-45 0 t-45 0 z" fill="#ffffff"/>
      <path d="M10 146 h180 v12 h-180 z" fill="#ffd24d"/><path d="M10 82 h180 v8 h-180 z" fill="#ffd24d"/>`,
    dots: [[62, 96, 9], [104, 84, 7], [146, 104, 9], [80, 136, 8], [124, 128, 10], [54, 160, 7], [100, 172, 9], [148, 158, 8], [118, 198, 6], [74, 194, 6]]
      .map(([x, y, r]) => `<circle cx="${x}" cy="${y}" r="${r}" fill="#ffffff"/>`).join(''),
    snow: `<g transform="translate(100 134)" fill="none" stroke="#ffffff" stroke-width="7" stroke-linecap="round" stroke-linejoin="round">${
      [0, 60, 120].map((a) => `<g transform="rotate(${a})">${arm}</g>`).join('')}</g>`,
    zigzag: `<path d="M10 122 l18 -24 l18 24 l18 -24 l18 24 l18 -24 l18 24 l18 -24 l18 24 l18 -24 l18 24" fill="none" stroke="#ffd24d" stroke-width="9" stroke-linejoin="round"/>
      <path d="M10 150 h180 M10 164 h180" stroke="#ffffff" stroke-width="6"/>`,
    stars: `<g fill="#ffd24d">${star(100, 126, 3)}${star(54, 150, 1.5)}${star(148, 152, 1.6)}${star(70, 96, 1.2)}${star(134, 94, 1.3)}${star(98, 186, 1.4)}</g>`,
  }[deco];
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 224" width="400" height="448"><defs>
    <radialGradient id="b" cx=".36" cy=".3" r=".8"><stop offset="0" stop-color="#ffffff" stop-opacity=".55"/><stop offset=".35" stop-color="#ffffff" stop-opacity="0"/><stop offset="1" stop-color="#000000" stop-opacity=".38"/></radialGradient>
    <linearGradient id="c" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#b8860b"/><stop offset=".45" stop-color="#ffe9a3"/><stop offset="1" stop-color="#b8860b"/></linearGradient>
    <clipPath id="k"><circle cx="100" cy="134" r="82"/></clipPath></defs>
    <circle cx="100" cy="18" r="11" fill="none" stroke="#b8860b" stroke-width="5"/>
    <rect x="80" y="30" width="40" height="26" rx="5" fill="url(#c)" stroke="#7a5a08" stroke-width="4"/>
    <circle cx="100" cy="134" r="82" fill="${color}"/>
    <g clip-path="url(#k)">${art}</g>
    <circle cx="100" cy="134" r="82" fill="url(#b)" stroke="${dark}" stroke-width="5"/>
    <ellipse cx="68" cy="96" rx="13" ry="22" transform="rotate(32 68 96)" fill="#ffffff" fill-opacity=".5"/></svg>`;
}
function ruler(light, dark, edge) { // a flat ruler lying corner to corner, with eleven numbered marks and four small ones between each
  let ticks = '', nums = '';
  for (let i = 0; i <= 60; i++) {
    const x = (-8 + i * 3.6).toFixed(1);
    ticks += `M${x} 80 v${i % 5 ? 7 : 15} `;
    if (i % 5 === 0 && i > 0 && i < 60) nums += `<text x="${x}" y="111">${i / 5}</text>`;
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 200" width="400" height="400"><defs>
    <linearGradient id="r" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${light}"/><stop offset="1" stop-color="${dark}"/></linearGradient></defs>
    <g transform="rotate(-45 100 100)">
    <rect x="-13" y="83" width="232" height="40" rx="4" fill="#000000" fill-opacity=".3"/>
    <rect x="-16" y="80" width="232" height="40" rx="4" fill="url(#r)" stroke="${edge}" stroke-width="4"/>
    <path d="${ticks}" stroke="${edge}" stroke-width="1.7" fill="none"/>
    <g font-family="Arial, sans-serif" font-weight="700" font-size="11" text-anchor="middle" fill="${edge}">${nums}</g>
    <path d="M-12 116 H212" stroke="#ffffff" stroke-opacity=".35" stroke-width="2"/></g></svg>`;
}
// Holiday greetings: a handwritten first word over big capitals, with a white and a dark outline so
// they read on any picture. `extra` is the trimming drawn around the words.
function greeting(top, bottom, fill, shade, edge, extra) {
  const script = `x="200" y="98" text-anchor="middle" font-family="'Segoe Script', 'Brush Script MT', 'Lucida Handwriting', cursive" font-weight="700" font-size="76"`;
  const caps = `x="200" y="196" text-anchor="middle" font-family="Georgia, 'Times New Roman', serif" font-weight="700" letter-spacing="2" font-size="${Math.min(70, 340 / (0.74 * bottom.length)).toFixed(0)}"`;
  const outline = (width, colour) => `fill="${colour}" stroke="${colour}" stroke-width="${width}" stroke-linejoin="round"`;
  const words = (paint) => `<text ${script} ${paint}>${top}</text><text ${caps} ${paint}>${bottom}</text>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 240" width="800" height="480"><defs>
    <linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${fill}"/><stop offset="1" stop-color="${shade}"/></linearGradient></defs>
    <g transform="rotate(-4 200 120)"><g transform="translate(4 6)" opacity=".3">${words(outline(18, '#000'))}</g>
    ${words(outline(18, edge))}${words(outline(9, '#ffffff'))}${words('fill="url(#g)"')}${extra}</g></svg>`;
}
// Holly at both ends of the first line.
const HOLLY = [[44, 62, 1], [356, 62, -1]].map(([x, y, flip]) => `<g transform="translate(${x} ${y}) scale(${flip} 1)" stroke="#06381a" stroke-width="2.5" stroke-linejoin="round">
    <path d="M0 0 Q-6 -14 -20 -12 Q-22 -22 -34 -22 Q-30 -10 -38 -4 Q-26 0 -26 10 Q-14 4 0 0Z" fill="#1fa853"/>
    <path d="M0 0 Q8 -16 2 -28 Q12 -30 14 -42 Q24 -34 34 -38 Q30 -26 38 -18 Q26 -14 24 -2 Q12 -6 0 0Z" fill="#17964a"/>
    <circle cx="-4" cy="8" r="8" fill="#e11d2a"/><circle cx="10" cy="6" r="8" fill="#e11d2a"/><circle cx="3" cy="-4" r="8" fill="#ff3b3b"/>
    <circle cx="0" cy="-7" r="2.2" fill="#ffffff" stroke="none"/></g>`).join('');
// Fireworks and stars around the words.
const SPARKS = [[46, 52, 30, '#ff4fa8'], [352, 44, 34, '#4dd2ff'], [364, 214, 22, '#ffe14d'], [34, 204, 20, '#c6f24e']].map(([x, y, r, colour]) => {
  let rays = '';
  for (let i = 0; i < 10; i++) {
    const a = Math.PI * i / 5, r0 = r * 0.35, r1 = r * (i % 2 ? 0.75 : 1);
    rays += `M${(x + Math.cos(a) * r0).toFixed(1)} ${(y + Math.sin(a) * r0).toFixed(1)}L${(x + Math.cos(a) * r1).toFixed(1)} ${(y + Math.sin(a) * r1).toFixed(1)}`;
  }
  return `<path d="${rays}" stroke="#1b2a6b" stroke-width="8" stroke-linecap="round" fill="none"/><path d="${rays}" stroke="${colour}" stroke-width="4" stroke-linecap="round" fill="none"/>`;
}).join('') + [[104, 30, 1], [300, 104, 0.8], [96, 222, 0.7], [228, 22, 0.6]].map(([x, y, k]) =>
  `<path transform="translate(${x} ${y}) scale(${k})" d="M0 -14Q2 -2 14 0Q2 2 0 14Q-2 2 -14 0Q-2 -2 0 -14Z" fill="#fff6c9" stroke="#1b2a6b" stroke-width="2.5" stroke-linejoin="round"/>`).join('');
const DRAWN = {
  'Candy cane': candyCane('#e11d2a', '#8a1010'),
  'Candy cane (green)': candyCane('#17a34a', '#0c5c2a', '#e11d2a'),
  'Ornament (red)': ornament('#d81e2c', '#7d0f17', 'plain'),
  'Ornament (gold)': ornament('#f2b632', '#946a0c', 'plain'),
  'Ornament (red bands)': ornament('#d81e2c', '#7d0f17', 'bands'),
  'Ornament (green dots)': ornament('#17964a', '#0b5327', 'dots'),
  'Ornament (blue snowflake)': ornament('#2b6fe0', '#143a80', 'snow'),
  'Ornament (purple zigzag)': ornament('#8a3fd6', '#4a1c7c', 'zigzag'),
  'Ornament (silver stars)': ornament('#c9d0d8', '#6d7682', 'stars'),
  'Ornament (green)': ornament('#17964a', '#0b5327', 'plain'),
  'Ornament (pink)': ornament('#ff5fa2', '#a8285f', 'plain'),
  'Ornament (pink dots)': ornament('#ff5fa2', '#a8285f', 'dots'),
  'Ornament (pink snowflake)': ornament('#ff7ab8', '#a8285f', 'snow'),
  'Ornament (pink stars)': ornament('#ff8fc4', '#a8285f', 'stars'),
  'Christmas tree': `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 250" width="400" height="500">
    <rect x="84" y="204" width="32" height="38" rx="4" fill="#8a5a2b" stroke="#4f3113" stroke-width="5"/>
    <g fill="#1f9d4d" stroke="#0c5c2a" stroke-width="5" stroke-linejoin="round">
    <path d="M100 118 L182 212 H18 z"/><path d="M100 72 L164 158 H36 z" fill="#27b35a"/><path d="M100 30 L146 104 H54 z" fill="#32c768"/></g>
    <g fill="none" stroke="#ffd24d" stroke-width="5" stroke-linecap="round"><path d="M66 92 q34 18 70 -4"/><path d="M50 144 q50 22 102 -6"/><path d="M34 196 q66 24 134 -6"/></g>
    <g stroke="#00000055" stroke-width="2"><circle cx="84" cy="80" r="7" fill="#e11d2a"/><circle cx="118" cy="98" r="7" fill="#3d7bff"/><circle cx="70" cy="132" r="8" fill="#ffd24d"/>
    <circle cx="108" cy="150" r="8" fill="#e11d2a"/><circle cx="138" cy="134" r="7" fill="#ff5fa2"/><circle cx="56" cy="186" r="8" fill="#3d7bff"/>
    <circle cx="96" cy="200" r="8" fill="#ff5fa2"/><circle cx="134" cy="192" r="8" fill="#ffd24d"/><circle cx="160" cy="200" r="7" fill="#e11d2a"/></g>
    <path d="M100 4 L107 22 L126 23 L111 35 L116 54 L100 43 L84 54 L89 35 L74 23 L93 22 z" fill="#ffd24d" stroke="#b8860b" stroke-width="4" stroke-linejoin="round"/></svg>`,
  'Snowman': `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 250" width="400" height="500"><defs>
    <radialGradient id="s" cx=".38" cy=".32" r=".8"><stop offset="0" stop-color="#ffffff"/><stop offset="1" stop-color="#cfdcec"/></radialGradient></defs>
    <g fill="none" stroke="#6b4423" stroke-width="6" stroke-linecap="round"><path d="M52 138 L14 108 M26 118 L16 132 M30 121 L30 102"/><path d="M148 138 L186 108 M174 118 L184 132 M170 121 L170 102"/></g>
    <g fill="url(#s)" stroke="#7f93ad" stroke-width="5"><circle cx="100" cy="186" r="58"/><circle cx="100" cy="92" r="42"/></g>
    <path d="M62 118 q38 22 76 0 l4 14 q-42 24 -84 0 z" fill="#e11d2a" stroke="#8a1010" stroke-width="4" stroke-linejoin="round"/>
    <path d="M118 130 l10 44 l-18 2 l-6 -42 z" fill="#e11d2a" stroke="#8a1010" stroke-width="4" stroke-linejoin="round"/>
    <path d="M56 54 h88" stroke="#1c1c1c" stroke-width="10" stroke-linecap="round"/>
    <path d="M70 52 V14 q0 -6 6 -6 h48 q6 0 6 6 V52 z" fill="#2a2a2a" stroke="#000000" stroke-width="4" stroke-linejoin="round"/><path d="M70 40 h60 v10 h-60 z" fill="#e11d2a"/>
    <g fill="#1c1c1c"><circle cx="85" cy="82" r="5.5"/><circle cx="115" cy="82" r="5.5"/>
    <circle cx="80" cy="104" r="3"/><circle cx="90" cy="110" r="3"/><circle cx="100" cy="112" r="3"/><circle cx="110" cy="110" r="3"/><circle cx="120" cy="104" r="3"/>
    <circle cx="100" cy="160" r="6"/><circle cx="100" cy="186" r="6"/><circle cx="100" cy="212" r="6"/></g>
    <path d="M100 90 L140 98 L100 102 z" fill="#ff8a1e" stroke="#b4540a" stroke-width="3" stroke-linejoin="round"/></svg>`,
  'Gingerbread man': `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 240" width="400" height="480">
    <g fill="none" stroke-linecap="round" stroke-linejoin="round">
    <g stroke="#7a431a" stroke-width="52"><path d="M100 96 V150 M36 108 H164 M100 150 L64 208 M100 150 L136 208"/></g><circle cx="100" cy="50" r="42" fill="#7a431a"/>
    <g stroke="#c47a3a" stroke-width="42"><path d="M100 96 V150 M36 108 H164 M100 150 L64 208 M100 150 L136 208"/></g><circle cx="100" cy="50" r="37" fill="#c47a3a"/>
    <g stroke="#ffffff" stroke-width="5"><path d="M24 96 q6 12 0 24 M176 96 q-6 12 0 24"/><path d="M48 196 q12 -4 22 6 M152 196 q-12 -4 -22 6"/>
    <path d="M80 58 q20 18 40 0"/></g></g>
    <g fill="#3a2010"><circle cx="85" cy="42" r="5.5"/><circle cx="115" cy="42" r="5.5"/></g>
    <g fill="#ff6fa5"><circle cx="72" cy="56" r="6" fill-opacity=".7"/><circle cx="128" cy="56" r="6" fill-opacity=".7"/></g>
    <path d="M100 86 l-16 -8 v16 z M100 86 l16 -8 v16 z" fill="#e11d2a" stroke="#8a1010" stroke-width="3" stroke-linejoin="round"/>
    <g stroke="#00000040" stroke-width="2"><circle cx="100" cy="114" r="7" fill="#e11d2a"/><circle cx="100" cy="138" r="7" fill="#17a34a"/></g></svg>`,
  'Popsicle (cherry)': popsicle(['#ff4d5e']),
  'Popsicle (orange)': popsicle(['#ff9a2e']),
  'Popsicle (grape)': popsicle(['#9b5cf0']),
  'Popsicle (blue)': popsicle(['#35b6ff']),
  'Popsicle (red, white, blue)': popsicle(['#ff4d5e', '#ffffff', '#3d7bff']),
  Ruler: ruler('#ffe27a', '#f2b632', '#5c4306'),
  'Baseball bat': `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 200" width="400" height="400"><defs>
    <linearGradient id="w" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#f0c27e"/><stop offset=".55" stop-color="#d89b52"/><stop offset="1" stop-color="#a86a2c"/></linearGradient></defs>
    <g transform="rotate(-45 100 100)" stroke="#5b3413" stroke-width="5" stroke-linejoin="round">
    <path d="M2 100 q0 -11 8 -11 q5 0 5 5 L104 90 Q150 80 184 82 q14 2 14 18 q0 16 -14 18 Q150 120 104 110 L15 106 q0 5 -5 5 q-8 0 -8 -11 z" fill="url(#w)"/>
    <path d="M26 93.5 v13 M36 93 v14 M46 92.5 v15 M56 92 v16" stroke="#3a3a3a" stroke-width="4" fill="none"/>
    <path d="M150 90 h26" stroke="#5b3413" stroke-width="3" stroke-linecap="round" fill="none" opacity=".6"/></g></svg>`,
  Megaphone: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 200" width="400" height="400">
    <g transform="rotate(-18 100 100)" stroke="#6d0d14" stroke-width="5" stroke-linejoin="round">
    <path d="M58 118 q-4 34 14 40 q12 2 12 -10 l-2 -28 z" fill="#3a3a3a" stroke="#1c1c1c"/>
    <path d="M30 84 L150 40 L150 160 L30 116 z" fill="#e11d2a"/>
    <path d="M88 63 L112 54 L112 146 L88 137 z" fill="#ffffff" stroke="none"/>
    <path d="M30 84 L150 40 L150 160 L30 116 z" fill="none"/>
    <rect x="18" y="82" width="16" height="36" rx="6" fill="#ffffff" stroke="#8a8a96"/>
    <ellipse cx="152" cy="100" rx="17" ry="61" fill="#ffffff" stroke="#8a8a96"/>
    <ellipse cx="152" cy="100" rx="9" ry="46" fill="#8f1019" stroke="none"/></g></svg>`,
  'Hockey stick': `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 200" width="400" height="400"><g fill="none" stroke-linecap="round" stroke-linejoin="round">
    <path d="M158 14 L84 160 Q78 172 64 174 L22 180" stroke="#4a2b10" stroke-width="19"/>
    <path d="M158 14 L84 160 Q78 172 64 174 L22 180" stroke="#e0aa5e" stroke-width="12"/>
    <path d="M78 168 Q72 173 64 174 L22 180" stroke="#1d1d1d" stroke-width="13"/>
    <path d="M158 14 L146 38" stroke="#1d1d1d" stroke-width="13"/>
    <path d="M126 78 L112 105" stroke="#d81e2c" stroke-width="12" stroke-linecap="butt"/></g>
    <ellipse cx="150" cy="176" rx="28" ry="11" fill="#1d1d1d" stroke="#000" stroke-width="3"/>
    <ellipse cx="150" cy="170" rx="28" ry="11" fill="#3b3b3b" stroke="#000" stroke-width="3"/></svg>`,
  'Santa hat': `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 210 190" width="420" height="380">
    <path d="M32 140 C40 78 80 24 128 24 C170 24 190 60 186 104 C176 88 160 84 148 90 C160 106 164 124 166 140 Z" fill="#d81e2c" stroke="#7d0f17" stroke-width="5" stroke-linejoin="round"/>
    <path d="M60 120 C70 80 96 50 126 44" fill="none" stroke="#ff6b74" stroke-width="6" stroke-linecap="round" opacity=".7"/>
    <rect x="14" y="130" width="172" height="42" rx="21" fill="#ffffff" stroke="#b9bccb" stroke-width="5"/>
    <circle cx="186" cy="112" r="19" fill="#ffffff" stroke="#b9bccb" stroke-width="5"/></svg>`,
  'Merry Christmas': greeting('Merry', 'CHRISTMAS', '#ff4a4a', '#c4161f', '#0b5327', HOLLY),
  'Happy New Year': greeting('Happy', 'NEW YEAR', '#ffe27a', '#f2a50c', '#1b2a6b', SPARKS),
  'Pom pom (red)': pomPom('#e11d2a', '#ffffff'),
  'Pom pom (blue)': pomPom('#1f5fd6', '#ffd23f'),
  'Pom pom (pink)': pomPom('#ff4fa8', '#ffffff'),
  'Pom pom (gold)': pomPom('#f5b301', '#1b1b1b'),
};
// Comic-book sound effects: a word in heavy slanted lettering on a spiky two-tone burst.
function comicBurst(word, text, burst, back) {
  let pts = '';
  for (let i = 0; i < 28; i++) {
    const a = Math.PI * i / 14 - Math.PI / 2, j = ((i * 7919 + word.length * 31) % 17) / 17; // uneven spikes, the same every time
    const r = i % 2 ? 0.6 + j * 0.1 : 0.86 + j * 0.14;
    pts += `${(200 + Math.cos(a) * 192 * r).toFixed(1)},${(150 + Math.sin(a) * 142 * r).toFixed(1)} `;
  }
  const size = Math.min(120, 335 / (0.56 * word.length));
  const letters = `x="200" y="150" text-anchor="middle" dominant-baseline="central" font-family="Impact, 'Arial Black', sans-serif" font-style="italic" font-size="${size.toFixed(0)}"`;
  const inner = 'transform="translate(200 150) scale(.8) translate(-200 -150)"';
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 300" width="800" height="600"><defs>
    <pattern id="d" width="12" height="12" patternUnits="userSpaceOnUse" patternTransform="rotate(30)"><circle cx="6" cy="6" r="2.7" fill="#000" opacity=".17"/></pattern></defs>
    <polygon points="${pts}" transform="translate(9 10)" fill="#000"/>
    <polygon points="${pts}" fill="${back}" stroke="#000" stroke-width="7" stroke-linejoin="round"/>
    <polygon points="${pts}" ${inner} fill="${burst}" stroke="#000" stroke-width="5" stroke-linejoin="round"/>
    <polygon points="${pts}" ${inner} fill="url(#d)"/>
    <g transform="rotate(-8 200 150)"><text ${letters} fill="#000" transform="translate(6 7)" stroke="#000" stroke-width="7" stroke-linejoin="round">${word}</text>
    <text ${letters} fill="${text}" stroke="#000" stroke-width="7" stroke-linejoin="round" paint-order="stroke">${word}</text></g></svg>`;
}
for (const [word, text, burst, back] of [
  ['KAPOW!', '#ffe14d', '#ff3b3b', '#ffffff'], ['POW!', '#ffffff', '#ff3b3b', '#ffe14d'], ['BAM!', '#ffe14d', '#2f6bff', '#ffffff'],
  ['KA!', '#ff3b3b', '#ffe14d', '#ff8a1f'], ['BOOM!', '#ff3b3b', '#ffe14d', '#ff8a1f'], ['ZAP!', '#ffe14d', '#8b3dff', '#4dd2ff'], ['WHAM!', '#ffffff', '#ff8a1f', '#ffe14d'],
  ['SMACK!', '#ff4fa8', '#ffe14d', '#ffffff'], ['SPLAT!', '#c6f24e', '#17a34a', '#ffffff'], ['CRASH!', '#ffffff', '#2f6bff', '#ff3b3b'],
  ['BANG!', '#ff8a1f', '#ffffff', '#ff3b3b'], ['WOW!', '#4dd2ff', '#ff4fa8', '#ffe14d'], ['OOF!', '#ffffff', '#555d6b', '#ffe14d'],
  ['OMG!', '#ffffff', '#ff4fa8', '#8b3dff'], ['OUCH!', '#ffe14d', '#ff3b3b', '#2f2f2f'],
  ['THWACK!', '#ffffff', '#8b3dff', '#ffe14d'], ['BONK!', '#ffe14d', '#17a34a', '#ffffff'], ['SLAP!', '#ffffff', '#ff3b3b', '#ff4fa8'],
  ['OOPS!', '#ffe14d', '#ff4fa8', '#ffffff'], ['SORRY!', '#ffffff', '#2f6bff', '#4dd2ff'],
  ['LOL!', '#ffe14d', '#8b3dff', '#ffffff'], ['YIKES!', '#ffffff', '#ff7a1a', '#ffe14d'], ['NOPE!', '#ffffff', '#2f2f2f', '#ff3b3b'],
]) DRAWN[word] = comicBurst(word, text, burst, back);
// Censoring: bars, a stamp, tape and a block of mosaic to put over whatever should not be seen.
const CENSOR_FONT = `font-family="Impact, 'Arial Black', sans-serif" text-anchor="middle" dominant-baseline="central"`;
function censorMosaic() { // a block of big blurry "pixels", the same every time
  const tones = ['#e8b796', '#d9a07c', '#c98a68', '#f1c9ad', '#b97a5c', '#dcae90', '#a86a50', '#efd2bd'];
  let cells = '';
  for (let j = 0; j < 5; j++) for (let i = 0; i < 8; i++) cells += `<rect x="${i * 50}" y="${j * 50}" width="50.5" height="50.5" fill="${tones[(i * 5 + j * 3 + ((i * j) % 4)) % tones.length]}"/>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 250" width="800" height="500">${cells}</svg>`;
}
function censorTape() { // hazard tape: black lettering on yellow, with slanted stripes along both edges
  let stripes = '';
  for (let x = -40; x < 640; x += 44) stripes += `<path d="M${x} 0 l22 0 l-26 26 l-22 0 Z M${x} 114 l22 0 l-26 26 l-22 0 Z"/>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 140" width="900" height="210"><defs><clipPath id="t"><rect width="600" height="140"/></clipPath></defs>
    <g clip-path="url(#t)"><rect width="600" height="140" fill="#ffd21f"/><g fill="#111">${stripes}</g>
    <text x="300" y="72" ${CENSOR_FONT} font-size="76" letter-spacing="6" fill="#111">CENSORED</text></g></svg>`;
}
Object.assign(DRAWN, {
  'Censored': `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 150" width="900" height="225">
    <rect width="600" height="150" fill="#0a0a0a"/>
    <text x="300" y="78" ${CENSOR_FONT} font-size="104" letter-spacing="8" fill="#ffffff">CENSORED</text></svg>`,
  'Censored (red)': `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 150" width="900" height="225">
    <rect width="600" height="150" fill="#d7141f"/><rect x="9" y="9" width="582" height="132" fill="none" stroke="#ffffff" stroke-width="5"/>
    <text x="300" y="78" ${CENSOR_FONT} font-size="96" letter-spacing="8" fill="#ffffff">CENSORED</text></svg>`,
  'Censored (stamp)': `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 620 300" width="930" height="450"><defs>
    <filter id="w" x="-5%" y="-5%" width="110%" height="110%"><feTurbulence type="fractalNoise" baseFrequency=".9" numOctaves="2" seed="7" result="n"/>
    <feColorMatrix in="n" type="matrix" values="0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 -2.6 1.75" result="m"/><feComposite in="SourceGraphic" in2="m" operator="in"/></filter></defs>
    <g transform="rotate(-9 310 150)" filter="url(#w)" fill="none" stroke="#d7141f">
    <rect x="34" y="62" width="552" height="176" rx="18" stroke-width="16"/><rect x="56" y="84" width="508" height="132" rx="8" stroke-width="5"/>
    <text x="310" y="153" ${CENSOR_FONT} font-size="108" letter-spacing="7" fill="#d7141f" stroke="none">CENSORED</text></g></svg>`,
  'Censored (tape)': censorTape(),
  'Censor bar': `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 120" width="900" height="180"><rect width="600" height="120" fill="#0a0a0a"/></svg>`,
  'Censor mosaic': censorMosaic(),
  'Bleep': `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 520 240" width="780" height="360">
    <path d="M40 12 H480 Q508 12 508 40 V150 Q508 178 480 178 H210 L150 230 L160 178 H40 Q12 178 12 150 V40 Q12 12 40 12 Z" fill="#ffffff" stroke="#0a0a0a" stroke-width="10" stroke-linejoin="round"/>
    <text x="260" y="98" ${CENSOR_FONT} font-size="104" letter-spacing="4" fill="#0a0a0a">#$@&amp;%!</text></svg>`,
  '18+': `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 300" width="600" height="600">
    <circle cx="150" cy="150" r="132" fill="#ffffff" stroke="#d7141f" stroke-width="26"/>
    <text x="150" y="156" ${CENSOR_FONT} font-size="128" fill="#0a0a0a">18+</text></svg>`,
});
const drawnUrl = (name) => 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(DRAWN[name]);
let ovSeq = 0;
let ovPaintedT = -1;
let ovTracking = null; // { id, progress, tok } while a point is being followed
let trackSeq = 0;
const spriteCache = new Map();

// A followed item moves by however far its tracked point has moved since the frame it was set on.
function trackAt(tr, t) {
  const n = tr.pts.length;
  if (n < 2) return tr.pts[0];
  const f = clamp((t - tr.start) * tr.fps, 0, n - 1), i = Math.min(Math.floor(f), n - 2), u = f - i;
  const a = tr.pts[i], b = tr.pts[i + 1];
  return [a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u];
}
// Keyframes: `it.keys` is a list of {t, x, y, size, rot} in source time. With none, the item's own
// values apply; otherwise values run in straight lines between keys and hold outside them.
function keyVal(it, t, p) {
  const ks = it.keys;
  if (!ks.length) return it[p];
  if (t <= ks[0].t) return ks[0][p];
  for (let i = 1; i < ks.length; i++) {
    if (t <= ks[i].t) {
      const a = ks[i - 1], b = ks[i];
      return a[p] + (b[p] - a[p]) * (t - a.t) / (b.t - a.t || 1);
    }
  }
  return ks[ks.length - 1][p];
}
const sizeAt = (it, t) => keyVal(it, t, 'size');
const rotAt = (it, t) => keyVal(it, t, 'rot');
// Mask: how much of the item is hidden from each side (left, top, right, bottom), as fractions of
// its width and height. It can change between keyframes like size and angle do.
const MASK = ['cl', 'ct', 'cr', 'cb'];
const maskAt = (it, t) => Object.fromEntries(MASK.map((p) => [p, keyVal(it, t, p)]));
const masked = (m) => MASK.some((p) => m[p] > 0);
// With "Fade mask" on, the mask does not slide between two keyframes: the part that differs fades
// in or out. Gives the two keyframes around t and how far along it is, or null when nothing fades.
function maskFade(it, t) {
  if (!it.mfade) return null;
  const ks = it.keys;
  for (let i = 1; i < ks.length; i++) {
    const a = ks[i - 1], b = ks[i];
    if (t > a.t && t < b.t) return MASK.every((p) => (a[p] || 0) === (b[p] || 0)) ? null : { a, b, u: (t - a.t) / (b.t - a.t) };
  }
  return null;
}
// The part of an item a mask leaves showing, as [x, y, w, h] around its centre; a side that is not masked is left open.
function maskRect(b, m) {
  const far = 1e5;
  const x0 = m.cl > 0 ? -b.w / 2 + m.cl * b.w : -far, x1 = m.cr > 0 ? b.w / 2 - m.cr * b.w : far;
  const y0 = m.ct > 0 ? -b.h / 2 + m.ct * b.h : -far, y1 = m.cb > 0 ? b.h / 2 - m.cb * b.h : far;
  return [x0, y0, Math.max(0, x1 - x0), Math.max(0, y1 - y0)];
}
// The keyframe on this frame; made from how the item looks right now if there is none yet.
function keyAt(it, t) {
  let k = it.keys.find((q) => Math.abs(q.t - t) < 0.02);
  if (!k) {
    k = { t, x: keyVal(it, t, 'x'), y: keyVal(it, t, 'y'), size: sizeAt(it, t), rot: rotAt(it, t), ...maskAt(it, t) };
    it.keys.push(k);
    it.keys.sort((a, b) => a.t - b.t);
  }
  return k;
}
// How solid the item is at source time t (0 hidden … 1 fully shown), fades included.
function itemAlpha(it, t) {
  for (const r of shownRanges(it, S.sel.start, S.sel.end)) {
    if (t < r[0] - 1e-3 || t > r[1] + 1e-3) continue;
    const len = r[1] - r[0], fi = Math.min(it.fadeIn * S.speed, len / 2), fo = Math.min(it.fadeOut * S.speed, len / 2);
    let a = 1;
    if (fi > 0) a = Math.min(a, (t - r[0]) / fi);
    if (fo > 0) a = Math.min(a, (r[1] - t) / fo);
    return clamp(a, 0, 1);
  }
  return t < S.sel.start || t > S.sel.end ? (itemShown(it, t) ? 1 : 0) : 0;
}

// Following starts on the frame it was set on (the earliest fix point). Before that frame the item
// stays where it was put, as if it were not followed at all.
const tracked = (it, t) => !!it.track && t >= it.track.start - 1e-3;
function itemPos(it, t) {
  if (!tracked(it, t)) return { x: keyVal(it, t, 'x'), y: keyVal(it, t, 'y') };
  const p = trackAt(it.track, t); // where the target is, plus how far the item sits from it
  return { x: p[0] + it.off.x, y: p[1] + it.off.y };
}
const trackEnd = (tr) => tr.start + (tr.pts.length - 1) / tr.fps;

// When an item is on screen: `it.sw` is a list of switch points ({t, on}) in source time. With no
// switches it is always shown; before the first switch it is in the opposite state to that switch.
function itemShown(it, t) {
  const sw = it.sw;
  if (!sw.length) return true;
  let on = !sw[0].on;
  for (const k of sw) {
    if (k.t > t + 1e-3) break;
    on = k.on;
  }
  return on;
}
function shownRanges(it, lo, hi) {
  const out = [];
  let on = itemShown(it, lo), a = lo;
  for (const k of it.sw) {
    if (k.t <= lo + 1e-3 || k.t >= hi || k.on === on) continue;
    if (on) out.push([a, k.t]); else a = k.t;
    on = k.on;
  }
  if (on) out.push([a, hi]);
  return out;
}
function tidySwitches(it) {
  it.sw.sort((a, b) => a.t - b.t);
  it.sw = it.sw.filter((k, i, all) => i === 0 || k.on !== all[i - 1].on); // a switch that changes nothing goes
}
function addSwitch(it, t, on) {
  it.sw = it.sw.filter((k) => Math.abs(k.t - t) > 0.03);
  it.sw.push({ t, on });
  tidySwitches(it);
}
// Stretches of the followed path where the target was not found, as [from, to] source times.
function lostRuns(tr, minFrames = 1) {
  const out = [];
  for (let i = 0; i < tr.ok.length; i++) {
    if (tr.ok[i] !== '0') continue;
    let j = i;
    while (j + 1 < tr.ok.length && tr.ok[j + 1] === '0') j++;
    if (j - i + 1 >= minFrames) out.push([tr.start + (i - 0.5) / tr.fps, tr.start + (j + 0.5) / tr.fps]);
    i = j;
  }
  return out;
}

const selItem = () => S.items.find((it) => it.id === S.selItem) || null;
const fontOf = (it, px) => (it.type === 'emoji' ? `${px}px ${EMOJI_FONT}` : (FONTS[it.font] || FONTS.impact)(px));
const isDark = (hex) => {
  const n = parseInt(hex.slice(1), 16);
  return ((n >> 16) * 0.299 + ((n >> 8) & 255) * 0.587 + (n & 255) * 0.114) < 110;
};

// Unrotated size of an item in source pixels, plus what is needed to draw it.
// The item's outline: its content stretched by its own width and height factors (free transform).
function itemBox(it, size) {
  const c = contentBox(it, size);
  const w = c.w * it.sx, h = c.h * it.sy;
  let ex = w / 2, ey = h / 2; // how far the picture reaches from its centre (more when its corners are pulled out)
  if (bent(it)) {
    ex = Math.max(...QUAD.map((q, i) => Math.abs(q[0] + it.quad[i][0]) * w));
    ey = Math.max(...QUAD.map((q, i) => Math.abs(q[1] + it.quad[i][1]) * h));
  }
  return { ...c, cw: c.w, ch: c.h, sx: it.sx, sy: it.sy, w, h, ex, ey };
}

// --- distort: each corner of the item can be dragged on its own ---
// `it.quad` holds how far each corner (top-left, top-right, bottom-right, bottom-left) has been
// moved, as fractions of the item's width and height.
const QUAD = [[-0.5, -0.5], [0.5, -0.5], [0.5, 0.5], [-0.5, 0.5]];
const bent = (it) => !!it.quad && it.quad.some((q) => q[0] || q[1]);

// The perspective mapping that carries four points onto four others.
function homography(src, dst) {
  const m = [];
  for (let i = 0; i < 4; i++) {
    const [x, y] = src[i], [X, Y] = dst[i];
    m.push([x, y, 1, 0, 0, 0, -x * X, -y * X, X], [0, 0, 0, x, y, 1, -x * Y, -y * Y, Y]);
  }
  for (let c = 0; c < 8; c++) { // Gaussian elimination
    let p = c;
    for (let r = c + 1; r < 8; r++) if (Math.abs(m[r][c]) > Math.abs(m[p][c])) p = r;
    [m[c], m[p]] = [m[p], m[c]];
    const d = m[c][c] || 1e-12;
    for (let k = c; k < 9; k++) m[c][k] /= d;
    for (let r = 0; r < 8; r++) {
      if (r === c) continue;
      const f = m[r][c];
      if (f) for (let k = c; k < 9; k++) m[r][k] -= f * m[c][k];
    }
  }
  const h = m.map((r) => r[8]);
  return (x, y) => {
    let w = h[6] * x + h[7] * y + 1;
    if (Math.abs(w) < 0.02) w = w < 0 ? -0.02 : 0.02;
    return [(h[0] * x + h[1] * y + h[2]) / w, (h[3] * x + h[4] * y + h[5]) / w];
  };
}

// The distorted picture of an item, drawn once and kept until the item changes. The flat picture
// is cut into a grid of small triangles and each is placed where the perspective mapping puts it.
function warped(it, b) {
  const key = JSON.stringify([it.type, it.text, it.font, it.color, it.style, b.px, it.sx, it.sy, it.flipX, it.flipY, it.src, it.quad]);
  if (it.warp && it.warp.key === key) return it.warp;
  const mx = b.px * 0.15 * b.sx, my = b.px * 0.15 * b.sy; // margin for outlines and glyph overhang
  const fw = b.w + 2 * mx, fh = b.h + 2 * my;
  const H = homography(QUAD.map((q) => [q[0] * b.w, q[1] * b.h]), QUAD.map((q, i) => [(q[0] + it.quad[i][0]) * b.w, (q[1] + it.quad[i][1]) * b.h]));
  const N = 16, pts = [];
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let j = 0; j <= N; j++) {
    for (let i = 0; i <= N; i++) {
      const p = H(-fw / 2 + fw * i / N, -fh / 2 + fh * j / N);
      pts.push(p);
      x0 = Math.min(x0, p[0]); y0 = Math.min(y0, p[1]); x1 = Math.max(x1, p[0]); y1 = Math.max(y1, p[1]);
    }
  }
  const r = Math.min(2, 2048 / Math.max(fw, fh, x1 - x0, y1 - y0));
  const flat = document.createElement('canvas');
  flat.width = Math.max(2, Math.ceil(fw * r));
  flat.height = Math.max(2, Math.ceil(fh * r));
  const fc = flat.getContext('2d');
  fc.setTransform(r, 0, 0, r, flat.width / 2, flat.height / 2);
  drawFlat(fc, it, b);
  const out = document.createElement('canvas');
  out.width = Math.max(2, Math.ceil((x1 - x0) * r) + 2);
  out.height = Math.max(2, Math.ceil((y1 - y0) * r) + 2);
  const oc = out.getContext('2d');
  oc.imageSmoothingQuality = 'high';
  const tri = (s, d) => { // paints one triangle of the flat picture into its place
    const cx = (d[0][0] + d[1][0] + d[2][0]) / 3, cy = (d[0][1] + d[1][1] + d[2][1]) / 3;
    oc.save();
    oc.beginPath();
    d.forEach((p, i) => { // grown by a fraction of a pixel so no seams show between neighbours
      const l = Math.hypot(p[0] - cx, p[1] - cy) || 1;
      oc[i ? 'lineTo' : 'moveTo'](p[0] + (p[0] - cx) / l * 1.1, p[1] + (p[1] - cy) / l * 1.1);
    });
    oc.closePath();
    oc.clip();
    const [[ax, ay], [bx, by], [qx, qy]] = s;
    const den = ax * (by - qy) + bx * (qy - ay) + qx * (ay - by);
    const co = (k) => [(d[0][k] * (by - qy) + d[1][k] * (qy - ay) + d[2][k] * (ay - by)) / den,
      (d[0][k] * (qx - bx) + d[1][k] * (ax - qx) + d[2][k] * (bx - ax)) / den,
      (d[0][k] * (bx * qy - qx * by) + d[1][k] * (qx * ay - ax * qy) + d[2][k] * (ax * by - bx * ay)) / den];
    const X = co(0), Y = co(1);
    oc.setTransform(X[0], Y[0], X[1], Y[1], X[2], Y[2]);
    oc.drawImage(flat, 0, 0);
    oc.restore();
  };
  const sp = (i, j) => [flat.width * i / N, flat.height * j / N];
  const dp = (i, j) => { const p = pts[j * (N + 1) + i]; return [(p[0] - x0) * r + 1, (p[1] - y0) * r + 1]; };
  for (let j = 0; j < N; j++) {
    for (let i = 0; i < N; i++) {
      tri([sp(i, j), sp(i + 1, j), sp(i, j + 1)], [dp(i, j), dp(i + 1, j), dp(i, j + 1)]);
      tri([sp(i + 1, j), sp(i + 1, j + 1), sp(i, j + 1)], [dp(i + 1, j), dp(i + 1, j + 1), dp(i, j + 1)]);
    }
  }
  it.warp = { key, canvas: out, x: x0 - 1 / r, y: y0 - 1 / r, w: out.width / r, h: out.height / r };
  return it.warp;
}
function contentBox(it, size) {
  const px = (size ?? sizeAt(it, vid.currentTime)) * S.info.height;
  if (it.type === 'image' || it.type === 'blur') return { w: px * it.aspect, h: px, px };
  mctx.font = fontOf(it, px);
  const lines = it.type === 'emoji' ? [it.text] : (it.text || ' ').split('\n');
  const tw = Math.max(px * 0.3, ...lines.map((l) => mctx.measureText(l).width));
  const lh = px * 1.18;
  const pad = it.type === 'emoji' ? 0 : px * (it.style === 'box' ? 0.32 : 0.12);
  return { w: tw + pad * 2, h: lines.length * lh + pad * (it.style === 'box' ? 1.2 : 2), px, lines, lh };
}

// Paints one item centred on the origin; `ctx` is already moved, rotated and scaled to source pixels.
function drawBody(ctx, it, b) {
  const m = b.mask;
  if (m && masked(m)) { // only the unmasked part is drawn
    ctx.beginPath();
    ctx.rect(...maskRect(b, m));
    ctx.clip();
  }
  if (bent(it)) {
    const w = warped(it, b);
    ctx.imageSmoothingQuality = 'high';
    return ctx.drawImage(w.canvas, w.x, w.y, w.w, w.h);
  }
  drawFlat(ctx, it, b);
}
// An item part-way through a mask fade: the whole item is painted on a spare canvas, then kept
// only as strongly as the two masks, weighted by how far along the fade is, let it show.
const fadeCv = [document.createElement('canvas'), document.createElement('canvas')];
function drawFading(ctx, it, b, mx) {
  const [body, wt] = fadeCv.map((cv) => {
    if (cv.width !== ctx.canvas.width || cv.height !== ctx.canvas.height) { cv.width = ctx.canvas.width; cv.height = ctx.canvas.height; }
    const c = cv.getContext('2d');
    c.globalCompositeOperation = 'source-over';
    c.globalAlpha = 1;
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.clearRect(0, 0, cv.width, cv.height);
    c.setTransform(ctx.getTransform());
    return c;
  });
  body.save();
  drawBody(body, it, b);
  body.restore();
  wt.globalCompositeOperation = 'lighter'; // the two weights add up
  wt.fillStyle = '#fff';
  for (const [m, a] of [[mx.a, 1 - mx.u], [mx.b, mx.u]]) {
    wt.globalAlpha = a;
    wt.fillRect(...(masked(m) ? maskRect(b, m) : [-1e5, -1e5, 2e5, 2e5]));
  }
  body.setTransform(1, 0, 0, 1, 0, 0);
  body.globalCompositeOperation = 'destination-in';
  body.drawImage(wt.canvas, 0, 0);
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.drawImage(body.canvas, 0, 0);
  ctx.restore();
}
function drawFlat(ctx, it, b) {
  ctx.save();
  ctx.scale(b.sx * (it.flipX ? -1 : 1), b.sy * (it.flipY ? -1 : 1)); // stretch and mirror
  drawContent(ctx, it, { ...b, w: b.cw, h: b.ch });
  ctx.restore();
}
// A lasso blur (type 'blur') has no picture of its own. On the player it blurs the frame showing under
// its outline (`blurLive`, set while the player's layer is painted). Anywhere else it is drawn as its
// outline filled in white, which is the picture the server cuts the blurred frame out with.
let blurLive = null; // { img, x, y, w, h, k }: the frame, where it sits on the layer's canvas, and canvas pixels per source pixel
const hasBlur = () => S.items.some((it) => it.type === 'blur');
function drawContent(ctx, it, b) {
  ctx.imageSmoothingQuality = 'high';
  if (it.type === 'blur') {
    if (!blurLive) return Lasso.fill(ctx, it.poly, b.w, b.h);
    if (blurLive.img) Lasso.blur(ctx, it.poly, b.w, b.h, Lasso.frac(it.blur) * S.info.height * blurLive.k, blurLive);
    return;
  }
  if (it.type === 'image') return ctx.drawImage(it.img, -b.w / 2, -b.h / 2, b.w, b.h);
  const contrast = isDark(it.color || '#ffffff') ? '#ffffff' : '#000000';
  ctx.font = fontOf(it, b.px);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  if (it.type === 'text' && it.style === 'box') {
    ctx.fillStyle = contrast === '#000000' ? '#000000d0' : '#ffffffe0';
    ctx.beginPath();
    ctx.roundRect(-b.w / 2, -b.h / 2, b.w, b.h, b.px * 0.2);
    ctx.fill();
  }
  b.lines.forEach((line, i) => {
    const y = (i - (b.lines.length - 1) / 2) * b.lh + b.px * 0.04;
    if (it.type === 'text' && it.style === 'outline') {
      ctx.lineJoin = 'round';
      ctx.lineWidth = b.px * 0.16;
      ctx.strokeStyle = contrast;
      ctx.strokeText(line, 0, y);
    }
    ctx.fillStyle = it.color || '#ffffff';
    ctx.fillText(line, 0, y);
  });
}

// Draws the items where they are at the playhead. Items outside their time window are ghosted
// rather than hidden, so they can still be picked up and edited.
function paintOverlay() {
  if (!S.info) return;
  const r = ovLayer.getBoundingClientRect();
  if (!(r.width > 0)) return;
  const t = vid.currentTime, W = S.info.width, H = S.info.height;
  ovPaintedT = t;
  const dpr = window.devicePixelRatio || 1;
  const fitK = Math.min(1, 4096 / (Math.max(r.width, r.height) * dpr)); // zoomed in on a small crop, the layer is far larger than the player
  const cw = Math.round(r.width * dpr * fitK), ch = Math.round(r.height * dpr * fitK);
  if (ovCanvas.width !== cw || ovCanvas.height !== ch) { ovCanvas.width = cw; ovCanvas.height = ch; }
  const ctx = ovCanvas.getContext('2d');
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, cw, ch);
  ctx.setTransform(cw / W, 0, 0, ch / H, 0, 0);
  const cur = selItem();
  if (cur && cur.track) { // the route the selected item takes: green where the target was found, red where it was lost
    const tr = cur.track, px = W / cw;
    ctx.lineWidth = 2 * px;
    ctx.lineCap = 'round';
    for (let i = 1; i < tr.pts.length; i++) {
      ctx.strokeStyle = tr.ok[i] === '0' ? '#ff5a5acc' : '#c6f24ecc';
      ctx.beginPath();
      ctx.moveTo((tr.pts[i - 1][0] + cur.off.x) * W, (tr.pts[i - 1][1] + cur.off.y) * H);
      ctx.lineTo((tr.pts[i][0] + cur.off.x) * W, (tr.pts[i][1] + cur.off.y) * H);
      ctx.stroke();
    }
    for (const a of cur.anchors) { // fix points
      const p = itemPos(cur, a.t);
      ctx.fillStyle = '#ffffff';
      ctx.strokeStyle = '#000000';
      ctx.lineWidth = px;
      ctx.beginPath();
      ctx.rect(p.x * W - 4 * px, p.y * H - 4 * px, 8 * px, 8 * px);
      ctx.fill();
      ctx.stroke();
    }
  }
  // What a blur is made from: the filtered picture when filters are on (it covers the cropped part), else the video itself.
  const fxc = $('#fxCanvas'), crop = S.crop || { x: 0, y: 0, w: W, h: H }, ready = vid.readyState >= 2 && vid.videoWidth > 0;
  blurLive = !fxc.hidden && fxc.width > 1 ? { img: fxc, x: crop.x * cw / W, y: crop.y * ch / H, w: crop.w * cw / W, h: crop.h * ch / H, k: cw / W }
    : { img: ready ? vid : null, x: 0, y: 0, w: cw, h: ch, k: cw / W };
  for (const it of S.items) {
    const p = itemPos(it, t);
    ctx.save();
    const al = itemAlpha(it, t); // while paused, hidden items stay faintly visible so they can be picked up
    ctx.globalAlpha = vid.paused ? 0.25 + 0.75 * al : al;
    ctx.translate(p.x * W, p.y * H);
    ctx.rotate(rotAt(it, t) * Math.PI / 180);
    const box = itemBox(it, sizeAt(it, t));
    if (S.masking && it === cur && vid.paused) { // while masking, the hidden part stays faintly visible
      ctx.save();
      ctx.globalAlpha *= 0.25;
      drawBody(ctx, it, box);
      ctx.restore();
    }
    const mx = maskFade(it, t);
    if (mx) drawFading(ctx, it, box, mx);
    else drawBody(ctx, it, { ...box, mask: maskAt(it, t) });
    if (it === cur && it.type === 'blur' && vid.paused) { // a blur's outline shows while it is selected
      ctx.scale(box.sx * (it.flipX ? -1 : 1), box.sy * (it.flipY ? -1 : 1));
      Lasso.outline(ctx, it.poly, box.cw, box.ch, W / cw / Math.min(box.sx, box.sy));
    }
    ctx.restore();
  }
  blurLive = null;
  if (S.draft) Lasso.draft(ctx, S.draft.map((q) => [q[0] * W, q[1] * H]), W / cw); // the loop being drawn
  const it = selItem();
  ovSel.hidden = !it;
  if (it) {
    const b = itemBox(it), k = r.width / W, p = itemPos(it, t);
    ovSel.style.width = (b.w * k) + 'px';
    ovSel.style.height = (b.h * k) + 'px';
    ovSel.style.left = (p.x * r.width - b.w * k / 2) + 'px';
    ovSel.style.top = (p.y * r.height - b.h * k / 2) + 'px';
    ovSel.style.transform = `rotate(${rotAt(it, t)}deg)`;
    const pulling = !!S.distort && !!it.quad; // corner handles sit where each corner has been dragged to
    ovSel.classList.toggle('distort', pulling);
    ovSel.classList.toggle('mask', !!S.masking); // side handles sit on the mask's edges
    const mk = S.masking ? maskAt(it, t) : null;
    for (const [o, prop, v] of [['w', 'left', mk && mk.cl], ['e', 'left', mk && 1 - mk.cr], ['n', 'top', mk && mk.ct], ['s', 'top', mk && 1 - mk.cb]]) {
      $(`#ovSel [data-o="${o}"]`).style[prop] = mk ? `calc(${v * 100}% - 6px)` : '';
    }
    if (pulling) {
      document.querySelectorAll('#ovSel [data-o^="q"]').forEach((h, i) => {
        h.style.left = `calc(${(QUAD[i][0] + 0.5 + it.quad[i][0]) * 100}% - 7px)`;
        h.style.top = `calc(${(QUAD[i][1] + 0.5 + it.quad[i][1]) * 100}% - 7px)`;
      });
    }
  }
}

function renderOverlay() {
  if (!S.info) return;
  paintOverlay();
  const it = selItem();
  $('#ovEdit').hidden = $('#ovTimeRow').hidden = $('#ovFollowRow').hidden = $('#ovFadeRow').hidden = $('#ovAnimRow').hidden = !it;
  if (it) {
    const blur = it.type === 'blur';
    if (blur) S.distort = false; // a blur cannot be distorted
    $('#ovDistort').hidden = blur;
    $('#ovBlurTools').hidden = !blur;
    if (blur) { $('#ovBlur').value = it.blur; $('#ovBlur').nextElementSibling.textContent = it.blur; }
    $('#ovShapeReset').hidden = it.sx === 1 && it.sy === 1 && !it.flipX && !it.flipY && !bent(it);
    if (S.distort && !it.quad) it.quad = QUAD.map(() => [0, 0]); // distort mode carries over to whatever is selected
    $('#ovDistort').classList.toggle('on', !!S.distort);
    $('#ovDistort').textContent = S.distort ? 'Done distorting' : 'Distort';
    $('#ovMask').classList.toggle('on', !!S.masking);
    $('#ovMask').textContent = S.masking ? 'Done masking' : 'Mask';
    $('#ovMaskClear').hidden = !masked(it) && !it.keys.some(masked);
    $('#ovMaskFade').hidden = !S.masking && $('#ovMaskClear').hidden;
    $('#ovMaskFade').classList.toggle('on', !!it.mfade);
    $('#ovFlipH').classList.toggle('on', it.flipX);
    $('#ovFlipV').classList.toggle('on', it.flipY);
    const text = it.type === 'text';
    $('#ovEditLabel').textContent = text ? 'Caption' : blur ? 'Blur' : 'Sticker';
    $('#ovTextTools').hidden = !text;
    if (text) {
      if (document.activeElement !== $('#ovText')) $('#ovText').value = it.text;
      $('#ovFont').value = it.font;
      $('#ovColor').value = it.color;
      for (const b of document.querySelectorAll('#ovStyle button')) b.classList.toggle('on', b.dataset.style === it.style);
      for (const b of document.querySelectorAll('#ovColors button')) b.classList.toggle('on', b.dataset.color === it.color);
    }
    // when it is shown
    const shown = shownRanges(it, S.sel.start, S.sel.end);
    $('#ovAlways').hidden = !it.sw.length;
    $('#ovTimeInfo').textContent = !it.sw.length ? 'For the whole GIF'
      : !shown.length ? 'Never during this selection, so it will not appear'
        : shown.map((r) => `${fmtTime(r[0])} → ${fmtTime(r[1])}`).join(' · ');
    for (const b of document.querySelectorAll('#fadeInChips button')) b.classList.toggle('on', Number(b.dataset.v) === it.fadeIn);
    for (const b of document.querySelectorAll('#fadeOutChips button')) b.classList.toggle('on', Number(b.dataset.v) === it.fadeOut);
    // keyframes
    const nk = it.keys.length;
    $('#ovKeyClear').hidden = !nk;
    $('#ovKeyInfo').textContent = !nk ? 'To change size, angle or position over time: set a keyframe, go to another frame, then resize, rotate or move it.'
      : `${nk} keyframe${nk > 1 ? 's' : ''} (diamonds on the timeline). Resize, rotate or move it on any other frame to add one.`;
    // following
    const busy = ovTracking && ovTracking.id === it.id;
    $('#ovFollow').textContent = it.track ? 'Follow again' : 'Follow motion from this frame';
    $('#ovUnfollow').hidden = !it.track && !busy;
    const lost = it.track ? lostRuns(it.track, 3) : [];
    $('#ovHideLost').hidden = !lost.length || busy;
    let msg = blur ? 'Pause on a frame where it covers what to blur, then press the button.' : 'Pause on a frame, put it on the thing to follow, then press the button.';
    if (busy) msg = `Following… ${Math.round(ovTracking.progress * 100)}%`;
    else if (it.trackError) msg = it.trackError;
    else if (it.track) {
      const fixes = it.anchors.length > 1 ? ` · ${it.anchors.length} fix points` : '';
      if (S.sel.end > trackEnd(it.track) + 0.1) msg = `The selection now runs beyond what was followed — press Follow again.`;
      else if (lost.length) msg = `Lost the target for ${lost.reduce((a, r) => a + r[1] - r[0], 0).toFixed(1)} s (red on the timeline)${fixes}. Scrub there and drag the item back onto the target to correct it, or hide it for those stretches.`;
      else if (blur) msg = `Following through the whole selection${fixes}. If it slips, scrub to that frame and drag the blur back over the target. Alt+drag shifts it relative to the target.`;
      else msg = `Following from ${fmtTime(it.track.start)}${fixes}; before that it stays put. If it slips, scrub to that frame and drag the item back onto the target. Alt+drag shifts it relative to the target.`;
    }
    $('#ovFollowInfo').textContent = msg;
  }
  renderLanes();
  const n = S.items.length;
  $('#ovInfo').textContent = S.lasso ? 'Draw a loop on the video around what to blur · Esc cancels' : !n ? '' : it ? (S.masking ? 'Shape and position are locked · drag a side handle inward to hide that part · set keyframes to change it over time'
      : (S.distort ? 'Drag each corner handle to distort · drag the item to move it' : 'Drag to move · corner resizes · side handles stretch · round handle rotates'))
    : `${n} item${n > 1 ? 's' : ''} on the video — click one to edit`;
}

// Anything that changes how the overlay looks makes an open loop preview out of date.
function itemsChanged() {
  closePreview();
  renderOverlay();
}

function addItem(props, at = 0.5) {
  const W = S.info.width, H = S.info.height;
  const c = S.crop || { x: 0, y: 0, w: W, h: H };
  const it = { id: ++ovSeq, x: (c.x + c.w / 2) / W, y: (c.y + c.h * at) / H, rot: 0, sw: [], anchors: [], off: { x: 0, y: 0 }, track: null, keys: [], fadeIn: 0, fadeOut: 0, cl: 0, ct: 0, cr: 0, cb: 0, sx: 1, sy: 1, flipX: false, flipY: false,
    ...props, size: props.size * c.h / H };
  S.items.push(it);
  S.selItem = it.id;
  itemsChanged();
  return it;
}

function removeItem(it) {
  S.items = S.items.filter((x) => x !== it);
  S.selItem = null;
  itemsChanged();
}

// The item under the pointer (topmost first), allowing for rotation.
function hitItem(e, r) {
  const px = (e.clientX - r.left) / r.width * S.info.width, py = (e.clientY - r.top) / r.height * S.info.height;
  const slack = 6 / r.width * S.info.width;
  for (let i = S.items.length - 1; i >= 0; i--) {
    const it = S.items[i], b = itemBox(it), a = -rotAt(it, vid.currentTime) * Math.PI / 180;
    const p = itemPos(it, vid.currentTime);
    const dx = px - p.x * S.info.width, dy = py - p.y * S.info.height;
    const lx = dx * Math.cos(a) - dy * Math.sin(a), ly = dx * Math.sin(a) + dy * Math.cos(a);
    if (Math.abs(lx) <= b.w / 2 + slack && Math.abs(ly) <= b.h / 2 + slack) return it;
  }
  return null;
}

let ovDrag = null, ovMissed = false;
ovLayer.addEventListener('pointerdown', (e) => {
  if (!S.info || e.button !== 0) return;
  const r = ovLayer.getBoundingClientRect();
  const handle = e.target.dataset.o;
  const it = handle ? selItem() : hitItem(e, r);
  ovMissed = !it;
  if (!it) return;
  e.preventDefault();
  if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur();
  ovLayer.setPointerCapture(e.pointerId);
  const t = vid.currentTime, at = itemPos(it, t);
  const cx = r.left + at.x * r.width, cy = r.top + at.y * r.height;
  ovDrag = { mode: handle || 'move', it, r, cx, cy, t, x0: e.clientX, y0: e.clientY, hold: null, ix: 0, iy: 0, alt: e.altKey, moved: false,
    size0: sizeAt(it, t), rot0: rotAt(it, t), sx0: it.sx, sy0: it.sy,
    d0: Math.max(4, Math.hypot(e.clientX - cx, e.clientY - cy)), a0: Math.atan2(e.clientY - cy, e.clientX - cx) };
  S.selItem = it.id;
  renderOverlay();
});
ovLayer.addEventListener('pointermove', (e) => {
  if (!ovDrag) return;
  const d = ovDrag, it = d.it;
  // What this drag changes: the offset from a followed target, the keyframe on this frame (made
  // now if the item is animated and has none here), or simply the item.
  const grab = () => {
    if (!d.hold) {
      d.hold = d.mode === 'move' && tracked(it, d.t) ? it.off : it.keys.length ? keyAt(it, d.t) : it;
      d.ix = d.hold.x; d.iy = d.hold.y;
    }
    return d.hold;
  };
  if (S.masking && !'nsew'.includes(d.mode)) return; // everything but the mask is locked
  if (d.mode === 'move') {
    if (!d.moved && Math.hypot(e.clientX - d.x0, e.clientY - d.y0) <= 2) return;
    d.moved = true;
    const h = grab();
    h.x = clamp(d.ix + (e.clientX - d.x0) / d.r.width, -1, 2);
    h.y = clamp(d.iy + (e.clientY - d.y0) / d.r.height, -1, 2);
  } else if (d.mode[0] === 'q') {
    // A distort handle: the corner goes where the pointer is, measured in the item's own (turned) frame.
    const a = d.rot0 * Math.PI / 180, b = itemBox(it), k = d.r.width / S.info.width, i = Number(d.mode[1]);
    const lx = ((e.clientX - d.cx) * Math.cos(a) + (e.clientY - d.cy) * Math.sin(a)) / (b.w * k);
    const ly = ((e.clientY - d.cy) * Math.cos(a) - (e.clientX - d.cx) * Math.sin(a)) / (b.h * k);
    it.quad[i] = [clamp(lx - QUAD[i][0], -4, 4), clamp(ly - QUAD[i][1], -4, 4)];
  } else if (S.masking) {
    // A side handle sets how much is hidden from that side, measured in the item's own (turned) frame.
    const a = d.rot0 * Math.PI / 180, b = itemBox(it), k = d.r.width / S.info.width, h = grab();
    const fx = ((e.clientX - d.cx) * Math.cos(a) + (e.clientY - d.cy) * Math.sin(a)) / (b.w * k) + 0.5;
    const fy = ((e.clientY - d.cy) * Math.cos(a) - (e.clientX - d.cx) * Math.sin(a)) / (b.h * k) + 0.5;
    for (const p of MASK) if (h[p] == null) h[p] = 0;
    if (d.mode === 'w') h.cl = clamp(fx, 0, 0.98 - h.cr);
    if (d.mode === 'e') h.cr = clamp(1 - fx, 0, 0.98 - h.cl);
    if (d.mode === 'n') h.ct = clamp(fy, 0, 0.98 - h.cb);
    if (d.mode === 's') h.cb = clamp(1 - fy, 0, 0.98 - h.ct);
  } else if ('nsew'.includes(d.mode)) {
    // A side handle stretches the item along its own axis (which may be turned), about its centre.
    const a = d.rot0 * Math.PI / 180, wide = d.mode === 'e' || d.mode === 'w';
    const along = (x, y) => Math.abs(wide ? (x - d.cx) * Math.cos(a) + (y - d.cy) * Math.sin(a) : (y - d.cy) * Math.cos(a) - (x - d.cx) * Math.sin(a));
    const f = Math.max(2, along(e.clientX, e.clientY)) / Math.max(4, along(d.x0, d.y0));
    if (wide) it.sx = clamp(d.sx0 * f, 0.05, 20); else it.sy = clamp(d.sy0 * f, 0.05, 20);
  } else if (d.mode === 'size') {
    grab().size = clamp(d.size0 * Math.hypot(e.clientX - d.cx, e.clientY - d.cy) / d.d0, 0.015, 3);
  } else {
    let turn = (Math.atan2(e.clientY - d.cy, e.clientX - d.cx) - d.a0) * 180 / Math.PI;
    turn = ((turn + 540) % 360) - 180;
    let rot = d.rot0 + turn;
    if (!it.keys.length) rot = ((rot + 540) % 360) - 180; // animated items may keep turning past a full circle
    const level = Math.round(rot / 360) * 360;
    grab().rot = Math.abs(rot - level) < 4 ? level : Math.round(rot); // snaps level
  }
  renderOverlay();
});
const endOvDrag = () => {
  if (!ovDrag) return;
  const d = ovDrag, it = d.it;
  ovDrag = null;
  if (d.mode === 'move' && d.moved && tracked(it, vid.currentTime) && !d.alt) {
    // Dropping a followed item says "the target is here on this frame": that becomes a fix point
    // and the path is worked out again around it.
    const t = vid.currentTime, p = itemPos(it, t);
    it.off.x = d.ix; it.off.y = d.iy;
    if (t >= it.track.start - 0.02 && t <= trackEnd(it.track) + 0.02) {
      it.anchors = it.anchors.filter((a) => Math.abs(a.t - t) > 1.5 / it.track.fps);
      it.anchors.push({ t, x: p.x - it.off.x, y: p.y - it.off.y });
      follow(it);
    }
  }
  itemsChanged();
};
ovLayer.addEventListener('pointerup', endOvDrag);
ovLayer.addEventListener('pointercancel', endOvDrag);
ovLayer.addEventListener('click', () => {
  if (!ovMissed) return;
  if (S.selItem != null) { // a click on empty video first lets go of the selected item
    S.selItem = null;
    return renderOverlay();
  }
  togglePlay();
});
new ResizeObserver(renderOverlay).observe(ovLayer);

$('#addText').onclick = () => {
  if (!S.info) return;
  addItem({ type: 'text', text: 'YOUR CAPTION', font: 'impact', color: '#ffffff', style: 'outline', size: 0.1 }, 0.86);
  $('#ovText').focus();
  $('#ovText').select();
};
$('#stickerPick').innerHTML = STICKERS.map((s) => `<button data-s="${s}">${s}</button>`).join('') +
  Object.keys(DRAWN).map((n) => `<button data-d="${n}" title="${n}"><img src="${drawnUrl(n)}" alt="${n}" draggable="false"></button>`).join('');
$('#addSticker').onclick = () => {
  $('#stickerPick').hidden = !$('#stickerPick').hidden;
  $('#addSticker').classList.toggle('on', !$('#stickerPick').hidden);
};
$('#stickerPick').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b || !S.info) return;
  if (b.dataset.d) {
    const img = new Image();
    img.onload = () => addItem({ type: 'image', img, label: b.dataset.d, src: 'drawn:' + b.dataset.d, aspect: img.naturalWidth / img.naturalHeight, size: 0.3 });
    img.src = drawnUrl(b.dataset.d);
    return;
  }
  addItem({ type: 'emoji', text: b.dataset.s, size: 0.25 });
});
$('#stickerFile').addEventListener('change', (e) => {
  const f = e.target.files[0];
  e.target.value = '';
  if (!f || !S.info) return;
  const img = new Image();
  img.onload = () => addItem({ type: 'image', img, src: ++ovSeq, aspect: img.naturalWidth / img.naturalHeight, size: 0.35 });
  img.onerror = () => { $('#ovInfo').textContent = 'That file could not be read as an image.'; };
  img.src = URL.createObjectURL(f);
});

// --- lasso blur ---
// With "+ Lasso blur" on, a loop drawn on the video blurs what is inside it. The blur is an item like a
// sticker (so it can be moved, resized, timed and keyframed) and starts following what it was drawn
// around straight away.
function setLasso(on) {
  S.lasso = on && !!S.info;
  S.draft = null;
  $('#addBlur').classList.toggle('on', S.lasso);
  ovLayer.classList.toggle('lasso', S.lasso);
  if (S.lasso) { vid.pause(); S.selItem = null; S.masking = S.distort = false; }
  renderOverlay();
}
$('#addBlur').onclick = () => setLasso(!S.lasso);
document.addEventListener('keydown', (e) => { if (S.lasso && e.key === 'Escape' && document.body.dataset.tab === 'gif') setLasso(false); });
Lasso.capture(ovLayer, (e) => {
  const r = ovLayer.getBoundingClientRect();
  return [clamp((e.clientX - r.left) / r.width, 0, 1), clamp((e.clientY - r.top) / r.height, 0, 1)];
}, () => S.lasso && !!S.info, {
  draw: (pts) => { S.draft = pts; ovMissed = false; paintOverlay(); },
  done: (pts) => {
    const W = S.info.width, H = S.info.height, u = W / ovLayer.getBoundingClientRect().width; // source pixels per screen pixel
    const sh = pts && Lasso.shape(pts.map((p) => [p[0] * W, p[1] * H]), 3 * u, 10 * u);
    setLasso(false);
    if (!sh) return;
    const it = addItem({ type: 'blur', poly: sh.poly, aspect: sh.w / sh.h, blur: Lasso.DEFAULT, src: 'blur' + (ovSeq + 1), size: 0.1 });
    Object.assign(it, { x: sh.cx / W, y: sh.cy / H, size: sh.h / H });
    const t = vid.currentTime;
    if (t >= S.sel.start - 0.02 && t <= S.sel.end + 0.02) startFollow(it); // it rides on what it was drawn around
    else itemsChanged();
  },
});
$('#ovBlur').addEventListener('input', (e) => editItem((it) => { it.blur = Number(e.target.value); }));

const editItem = (fn) => {
  const it = selItem();
  if (!it) return;
  fn(it);
  itemsChanged();
};
$('#ovText').addEventListener('input', (e) => editItem((it) => { it.text = e.target.value; }));
$('#ovFont').addEventListener('change', (e) => editItem((it) => { it.font = e.target.value; }));
$('#ovColor').addEventListener('input', (e) => editItem((it) => { it.color = e.target.value; }));
$('#ovStyle').addEventListener('click', (e) => { if (e.target.dataset.style) editItem((it) => { it.style = e.target.dataset.style; }); });
$('#ovColors').addEventListener('click', (e) => { if (e.target.dataset.color) editItem((it) => { it.color = e.target.dataset.color; }); });
for (const b of document.querySelectorAll('#ovColors button')) b.style.background = b.dataset.color;
$('#ovFlipH').onclick = () => editItem((it) => { it.flipX = !it.flipX; });
$('#ovFlipV').onclick = () => editItem((it) => { it.flipY = !it.flipY; });
$('#ovShapeReset').onclick = () => editItem((it) => Object.assign(it, { sx: 1, sy: 1, flipX: false, flipY: false, quad: null }));
$('#ovMask').onclick = () => {
  S.masking = !S.masking;
  S.distort = false;
  renderOverlay();
};
$('#ovMaskClear').onclick = () => editItem((it) => {
  for (const p of MASK) { it[p] = 0; for (const k of it.keys) k[p] = 0; }
});
$('#ovMaskFade').onclick = () => editItem((it) => { it.mfade = !it.mfade; });
$('#ovDistort').onclick = () => {
  S.distort = !S.distort;
  S.masking = false;
  editItem((it) => { if (S.distort && !it.quad) it.quad = QUAD.map(() => [0, 0]); });
};
$('#ovDel').onclick = () => { const it = selItem(); if (it) removeItem(it); };
$('#ovDup').onclick = () => {
  const it = selItem();
  if (!it) return;
  const copy = { ...it, id: ++ovSeq, x: clamp(it.x + 0.04, 0, 1), y: clamp(it.y + 0.04, 0, 1),
    keys: it.keys.map((k) => ({ ...k, x: k.x + 0.04, y: k.y + 0.04 })), quad: it.quad && it.quad.map((q) => [...q]), warp: null,
    sw: it.sw.map((k) => ({ ...k })), anchors: it.anchors.map((a) => ({ ...a })), off: { x: it.off.x + 0.04, y: it.off.y + 0.04 } };
  S.items.push(copy);
  S.selItem = copy.id;
  itemsChanged();
};

// --- when an item is shown ---
$('#ovIn').onclick = () => editItem((it) => addSwitch(it, vid.currentTime, true));
$('#ovOut').onclick = () => editItem((it) => addSwitch(it, vid.currentTime, false));
$('#ovAlways').onclick = () => editItem((it) => { it.sw = []; });

// --- fades and keyframes ---
$('#fadeInChips').addEventListener('click', (e) => { if (e.target.dataset.v) editItem((it) => { it.fadeIn = Number(e.target.dataset.v); }); });
$('#fadeOutChips').addEventListener('click', (e) => { if (e.target.dataset.v) editItem((it) => { it.fadeOut = Number(e.target.dataset.v); }); });
$('#ovKey').onclick = () => editItem((it) => { keyAt(it, vid.currentTime); });
$('#ovKeyClear').onclick = () => editItem((it) => { // keeps how it looks on this frame
  const t = vid.currentTime;
  Object.assign(it, { x: keyVal(it, t, 'x'), y: keyVal(it, t, 'y'), size: sizeAt(it, t), rot: ((rotAt(it, t) + 540) % 360) - 180, ...maskAt(it, t), keys: [] });
});
vid.addEventListener('play', paintOverlay);
vid.addEventListener('pause', paintOverlay);
// A blur is made from the frame on screen, which can arrive a moment after the playhead has moved.
if (vid.requestVideoFrameCallback) {
  const again = () => { if (hasBlur()) paintOverlay(); vid.requestVideoFrameCallback(again); };
  vid.requestVideoFrameCallback(again);
} else vid.addEventListener('seeked', () => { if (hasBlur()) paintOverlay(); });

// --- following a moving point ---
// Works out the path through every fix point the item has inside the selection.
async function follow(it) {
  const id = S.video.id, tok = ++trackSeq;
  const anchors = it.anchors.filter((a) => a.t >= S.sel.start - 0.02 && a.t <= S.sel.end + 0.02);
  it.trackError = null;
  if (!anchors.length) {
    it.trackError = 'None of its fix points are inside the selection — stop following and start again from a frame in it.';
    return renderOverlay();
  }
  // Only the part from the first fix point on is followed. A blur is followed both ways from it, through the
  // whole selection: what it hides has to stay hidden before that frame too.
  const from = it.type === 'blur' ? S.sel.start : Math.max(S.sel.start, Math.min(...anchors.map((a) => a.t)));
  if (S.sel.end - from < 0.25) {
    it.trackError = 'There is too little of the selection left after this frame to follow anything — start from an earlier frame.';
    return renderOverlay();
  }
  const b = itemBox(it);
  ovTracking = { id: it.id, progress: 0, tok };
  renderOverlay();
  const current = () => ovTracking && ovTracking.tok === tok && S.video && S.video.id === id && S.items.includes(it);
  try {
    const tr = await runJob('/api/track', { id, start: from, dur: S.sel.end - from, anchors, size: Math.min(b.w, b.h) / S.info.height }, (j) => {
      if (!current()) return;
      ovTracking.progress = j.progress;
      renderOverlay();
    }, current);
    if (!current()) return;
    it.track = tr;
  } catch (e) {
    if (e.message === 'superseded' || !current()) return;
    it.trackError = 'Could not follow: ' + e.message;
  }
  ovTracking = null;
  itemsChanged();
}

function startFollow(it) {
  if (!it || !S.info) return;
  vid.pause();
  if (!it.track) { // whatever is under the item on this frame is what gets followed
    const t = clamp(vid.currentTime, S.sel.start, S.sel.end);
    const p = itemPos(it, t);
    it.anchors = [{ t, x: clamp(p.x, 0, 1), y: clamp(p.y, 0, 1) }];
    it.off = { x: p.x - clamp(p.x, 0, 1), y: p.y - clamp(p.y, 0, 1) };
  }
  follow(it);
}
$('#ovFollow').onclick = () => startFollow(selItem());
$('#ovUnfollow').onclick = () => editItem((it) => {
  const p = itemPos(it, vid.currentTime); // stays where it is on this frame
  if (ovTracking && ovTracking.id === it.id) ovTracking = null;
  Object.assign(it, { x: p.x, y: p.y, track: null, anchors: [], off: { x: 0, y: 0 }, trackError: null });
  for (const k of it.keys) { k.x = p.x; k.y = p.y; }
});
$('#ovHideLost').onclick = () => editItem((it) => {
  const end = trackEnd(it.track);
  for (const [a, b] of lostRuns(it.track, 3)) {
    addSwitch(it, Math.max(it.track.start, a), false);
    if (b < end - 0.02) addSwitch(it, b, true);
  }
});

// --- the items' own timeline ---
// One lane per item under the main timeline: bars where it is on screen (drag an end to move it,
// double-click to remove), red where a followed target was lost, squares for its fix points.
const lanes = $('#ovLanes');
function renderLanes() {
  lanes.hidden = !S.info || !S.items.length;
  if (lanes.hidden) return;
  const span = (a, b, cls, extra = '') => {
    const l = clamp(pct(a), 0, 100), r = clamp(pct(b), 0, 100);
    return r - l <= 0 ? '' : `<i class="${cls}" style="left:${l}%;width:${r - l}%"${extra}></i>`;
  };
  const mark = (t, cls, attr) => (t < S.view.a || t > S.view.b ? '' : `<b class="${cls}" ${attr} style="left:${pct(t)}%"></b>`);
  $('#ovLaneRows').innerHTML = S.items.map((it) => {
    const name = it.type === 'blur' ? 'Blur' : it.type === 'image' ? (it.label || 'Image') : it.type === 'emoji' ? it.text : it.text.replace(/\s+/g, ' ').slice(0, 18);
    let h = shownRanges(it, 0, S.info.duration).map((r) => span(r[0], r[1], 'lane-bar')).join('');
    if (it.track) {
      h += span(it.track.start, trackEnd(it.track), 'lane-trk');
      h += lostRuns(it.track).map((r) => span(r[0], r[1], 'lane-lost')).join('');
      h += it.anchors.map((a, i) => mark(a.t, 'lane-fix', `data-fix="${i}" title="Fix point — double-click to remove"`)).join('');
    }
    h += it.sw.map((k, i) => mark(k.t, 'lane-sw', `data-sw="${i}" title="${k.on ? 'Appears' : 'Disappears'} here — drag to move, double-click to remove"`)).join('');
    h += it.keys.map((k, i) => mark(k.t, 'lane-key', `data-key="${i}" title="Keyframe — double-click to remove"`)).join('');
    h += span(S.view.a, S.sel.start, 'lane-shade') + span(S.sel.end, S.view.b, 'lane-shade');
    return `<div class="lane${it.id === S.selItem ? ' on' : ''}" data-item="${it.id}">${h}<span class="lane-name">${esc(name)}</span></div>`;
  }).join('');
}

let laneDrag = null;
const laneItem = (e) => {
  const row = e.target.closest('.lane');
  return row ? S.items.find((it) => it.id === Number(row.dataset.item)) : null;
};
lanes.addEventListener('pointerdown', (e) => {
  const it = laneItem(e);
  if (!it || e.button !== 0) return;
  e.preventDefault();
  lanes.setPointerCapture(e.pointerId);
  vid.pause();
  S.selItem = it.id;
  const sw = e.target.dataset.sw, fix = e.target.dataset.fix, key = e.target.dataset.key;
  if (sw != null) laneDrag = { it, k: it.sw[Number(sw)] };
  else laneDrag = { it };
  seek(sw != null ? laneDrag.k.t : fix != null ? it.anchors[Number(fix)].t : key != null ? it.keys[Number(key)].t : timeAt(e));
  renderOverlay();
});
lanes.addEventListener('pointermove', (e) => {
  if (!laneDrag) return;
  const t = timeAt(e);
  if (laneDrag.k) { // moving an appear/disappear point, kept between its neighbours
    const sw = laneDrag.it.sw, i = sw.indexOf(laneDrag.k);
    laneDrag.k.t = clamp(t, i > 0 ? sw[i - 1].t + 0.05 : 0, i + 1 < sw.length ? sw[i + 1].t - 0.05 : S.info.duration);
    laneDrag.moved = true;
    seek(laneDrag.k.t);
    renderOverlay();
  } else {
    seek(t);
  }
});
const endLaneDrag = () => {
  if (laneDrag && laneDrag.moved) itemsChanged();
  laneDrag = null;
};
lanes.addEventListener('pointerup', endLaneDrag);
lanes.addEventListener('pointercancel', endLaneDrag);
lanes.addEventListener('dblclick', (e) => {
  const it = laneItem(e);
  if (!it) return;
  if (e.target.dataset.sw != null) {
    it.sw.splice(Number(e.target.dataset.sw), 1);
    tidySwitches(it);
    itemsChanged();
  } else if (e.target.dataset.key != null) {
    if (it.keys.length === 1) Object.assign(it, { ...it.keys[0], t: undefined });
    it.keys.splice(Number(e.target.dataset.key), 1);
    itemsChanged();
  } else if (e.target.dataset.fix != null && it.anchors.length > 1) {
    it.anchors.splice(Number(e.target.dataset.fix), 1);
    follow(it);
  }
});

// --- handing the items to the server ---
// Each item becomes its own small transparent picture; the server scales it, moves it along its
// path and switches it on and off. A still item has its rotation drawn in. One whose size, angle
// or opacity changes is drawn upright at its largest size inside a square it can turn in.
async function spriteOf(it, k, size, rot, mask) {
  const b = { ...itemBox(it, size), mask }, m = b.px * 0.15; // margin for outlines and glyph overhang
  const pad = bent(it) ? 2.5 : 1; // a distorted outline can reach further out
  const bw = 2 * b.ex + 2 * m * b.sx * pad, bh = 2 * b.ey + 2 * m * b.sy * pad, a = (rot || 0) * Math.PI / 180;
  const rw = rot == null ? Math.hypot(bw, bh) : Math.abs(bw * Math.cos(a)) + Math.abs(bh * Math.sin(a));
  const rh = rot == null ? rw : Math.abs(bw * Math.sin(a)) + Math.abs(bh * Math.cos(a));
  k = Math.min(k, 4096 / Math.max(rw, rh));
  const key = JSON.stringify([it.type, it.text, it.font, it.color, it.style, size, rot, it.src, k, S.info.height, it.sx, it.sy, it.flipX, it.flipY, bent(it) ? it.quad : 0, mask, it.poly || 0]);
  if (spriteCache.has(key)) return spriteCache.get(key);
  const cv = document.createElement('canvas');
  cv.width = Math.max(2, Math.ceil(rw * k));
  cv.height = Math.max(2, Math.ceil(rh * k));
  const ctx = cv.getContext('2d');
  ctx.setTransform(k, 0, 0, k, cv.width / 2, cv.height / 2);
  ctx.rotate(a);
  drawBody(ctx, it, b);
  const blob = await new Promise((res) => cv.toBlob(res, 'image/png'));
  const r = await fetch('/api/overlay', { method: 'POST', body: blob });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || 'Could not send the captions and stickers to the server');
  const sp = { id: j.overlay, w: cv.width / k, h: cv.height / k, pw: cv.width, ph: cv.height }; // size in source pixels, and in its own
  spriteCache.set(key, sp);
  return sp;
}

// Positions are sent as fractions of the frame being encoded, times in seconds of finished GIF.
async function buildOverlays() {
  const W = S.info.width, H = S.info.height;
  const c = S.crop || { x: 0, y: 0, w: W, h: H };
  const start = S.sel.start, clip = selLen() / S.speed;
  const norm = (p) => [+((p.x * W - c.x) / c.w).toFixed(5), +((p.y * H - c.y) / c.h).toFixed(5)];
  const tc = (t) => +((t - start) / S.speed).toFixed(4);
  const kk = Math.min(1, 2048 / Math.max(c.w, c.h));
  const out = [];
  for (const it of S.items) {
    const o = {};
    const shown = shownRanges(it, start, S.sel.end).map((r) => [(r[0] - start) / S.speed, (r[1] - start) / S.speed]).filter((r) => r[1] - r[0] >= 0.01);
    if (!shown.length) continue; // never on screen during this selection
    const whole = shown.length === 1 && shown[0][0] < 0.005 && shown[0][1] > clip - 0.005;
    const ks = it.keys;
    const fades = it.fadeIn > 0 || it.fadeOut > 0;
    const morphs = ks.some((k) => k.size !== ks[0].size || k.rot !== ks[0].rot);
    let sp;
    const wipes = ks.some((k) => MASK.some((p) => k[p] !== ks[0][p])); // the mask moves
    if (fades || morphs || wipes) {
      const top = ks.length ? Math.max(...ks.map((k) => k.size)) : it.size;
      sp = await spriteOf(it, kk, top, null, wipes ? null : maskAt(it, start));
      if (wipes) {
        const bx = itemBox(it, top);
        o.mask = { fade: !!it.mfade, pw: sp.pw, ph: sp.ph, box: [(sp.w - bx.w) / 2 / sp.w, (sp.h - bx.h) / 2 / sp.h, bx.w / sp.w, bx.h / sp.h],
          keys: ks.map((k) => [tc(k.t), k.cl || 0, k.ct || 0, k.cr || 0, k.cb || 0]) };
      }
      Object.assign(o, { dyn: true, fadeIn: it.fadeIn, fadeOut: it.fadeOut,
        size: ks.length ? ks.map((k) => [tc(k.t), k.size / top]) : [[0, 1]],
        rot: ks.length ? ks.map((k) => [tc(k.t), k.rot]) : [[0, it.rot]] });
      if (fades || !whole) o.win = shown;
    } else {
      sp = await spriteOf(it, kk, sizeAt(it, start), rotAt(it, start), maskAt(it, start));
      if (!whole) o.win = shown;
    }
    Object.assign(o, { id: sp.id, wf: sp.w / c.w, hf: sp.h / c.h });
    if (it.type === 'blur') o.blur = +(Lasso.frac(it.blur) * H / c.h).toFixed(5); // the blur's radius as a fraction of the GIF's height
    if (it.track || ks.some((k) => k.x !== ks[0].x || k.y !== ks[0].y)) {
      const n = clamp(Math.ceil(selLen() * (it.track ? it.track.fps : 30)) + 1, 2, 121);
      const dt = clip / (n - 1);
      o.path = { dt, pts: Array.from({ length: n }, (_, i) => norm(itemPos(it, start + i * dt * S.speed))) };
    } else {
      [o.x, o.y] = norm(itemPos(it, start));
    }
    out.push(o);
  }
  return out;
}

// ---------- encoder choice ----------

function setupEncoders(list) {
  const hasGifski = list.includes('gifski');
  $('#encoderBox').hidden = !hasGifski;
  S.encoder = hasGifski ? 'gifski' : 'ffmpeg';
  renderEncoders();
}

function renderEncoders() {
  for (const b of document.querySelectorAll('#encoderChips button')) b.classList.toggle('on', b.dataset.enc === S.encoder);
}

$('#encoderChips').addEventListener('click', (e) => {
  const enc = e.target.dataset.enc;
  if (!enc || enc === S.encoder || S.encoding || !S.info) return;
  S.encoder = enc;
  S.choiceManual = false;
  renderEncoders();
  if (S.models[enc]) {
    cancelAnalysis();
    S.model = S.models[enc];
    S.stale = false; S.analyzing = false;
    renderOptions();
  } else {
    S.stale = true;
    renderOptions();
    scheduleAnalysis(0);
  }
});

// ---------- create ----------

async function createGif() {
  const picked = currentOption();
  if (!picked || S.encoding) return;
  const o = picked.cur;
  S.encoding = { progress: 0, message: '' };
  renderOptions();
  try {
    const res = await runJob('/api/encode', {
      overlays: await buildOverlays(), fx: await buildFx(), id: S.video.id, encoder: S.model.encoder, start: S.sel.start, dur: selLen(), fps: o.fps, comp: o.comp.id, width: o.w,
      targetBytes: targetBytes(), p: o.comp.p,
      crop: S.crop, speed: S.speed, loop: S.loop.mode, fade: fadeFor(selLen()), repeat: S.loop.repeat,
    }, (j) => {
      S.encoding = { progress: j.progress, message: j.message };
      renderOptions();
    });
    S.results.unshift(res);
  } catch (e) {
    S.results.unshift({ error: e.message });
  }
  S.encoding = null;
  renderOptions();
  renderResults();
  $('#results').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function renderResults() {
  $('#results').innerHTML = S.results.map((r) => {
    if (r.error) return `<div class="result"><p class="error">Could not create the GIF: ${esc(r.error)}</p></div>`;
    const adjusted = r.width !== r.requestedWidth
      ? `<dt>Fit</dt><dd>Adjusted from ${r.requestedWidth}px to ${r.width}px wide over ${r.attempts} passes</dd>`
      : `<dt>Fit</dt><dd>Landed on the first pass</dd>`;
    return `<div class="result">
      <img src="${r.url}" width="${r.width}" height="${r.height}" alt="Generated GIF">
      <div>
        <div class="size">${fmtMB(r.size)} <span>of ${fmtMB(r.targetBytes)} target</span></div>
        <dl>
          <dt>Resolution</dt><dd>${r.width}×${r.height}</dd>
          <dt>Frame rate</dt><dd>${r.fps} fps</dd>
          <dt>Length</dt><dd>${r.dur.toFixed(1)} s (from ${fmtTime(r.start)}${r.speed !== 1 ? `, ${r.speed}× speed` : ''})</dd>
          <dt>Loop</dt><dd>${r.loop === 'crossfade' ? `Crossfade ${r.fade.toFixed(2)} s` : r.loop === 'morph' ? `Morph ${r.fade.toFixed(2)} s` : r.loop === 'bounce' ? 'Bounce' : 'Straight cut'} · ${r.repeat ? 'repeats forever' : 'plays once'}</dd>
          ${r.overlay ? '<dt>Added</dt><dd>Captions / stickers</dd>' : ''}
          <dt>Compression</dt><dd>${esc(r.comp)} · ${esc(r.encoder)}</dd>
          ${adjusted}
        </dl>
        <a class="btn primary" href="${r.url}?dl=${encodeURIComponent(r.downloadName)}" download="${esc(r.downloadName)}">Download GIF</a>
      </div>
    </div>`;
  }).join('');
}

// ---------- drop zone ----------

const drop = $('#drop');
// Still photos go to the Photo animation tab (seq.js); a video or a GIF opens here.
const isStillPhoto = (f) => !/\.gif$/i.test(f.name) && f.type !== 'image/gif' && (/^image\//.test(f.type) || /\.(jpe?g|png|webp|bmp|avif)$/i.test(f.name));
function openFiles(list) {
  const files = [...(list || [])];
  if (!files.length || S.encoding) return;
  const photos = files.filter(isStillPhoto);
  if (photos.length) {
    window.setTab('anim');
    return window.seqAdd(photos);
  }
  resetToDrop();
  upload(files[0]);
}
$('#file').addEventListener('change', (e) => { openFiles(e.target.files); e.target.value = ''; });
for (const ev of ['dragenter', 'dragover']) {
  document.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('over'); });
}
for (const ev of ['dragleave', 'drop']) {
  document.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove('over'); });
}
document.addEventListener('drop', (e) => {
  if (document.body.dataset.tab !== 'gif') return; // dropped photos belong to the photo tabs
  if (e.dataTransfer) openFiles(e.dataTransfer.files);
});

function resetToDrop() {
  vid.pause();
  closePreview();
  S.analysisToken++;
  clearTimeout(analysisTimer);
  S.video = null; S.info = null; S.model = null; S.stale = false; S.analyzing = false;
  S.clips = null; S.clipBusy = ''; S.clipMsg = '';
  $('#work').hidden = true;
  $('#seqBack').hidden = true;
  $('#drop').hidden = false;
  $('#newBtn').hidden = true;
  $('#fileInfo').textContent = '';
  $('#file').value = '';
  $('#uploadBar').style.width = '0';
}
$('#newBtn').onclick = resetToDrop;
