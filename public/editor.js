'use strict';
// Video editor tab. Clips, pictures and sounds are arranged on layered tracks: video tracks stack
// (a higher track is drawn over a lower one), sound tracks are mixed. The preview is drawn in the
// browser from the files themselves, each clip playing through its own hidden player kept in step
// with the timeline. The server only gets involved to read what a file is and to render the result.
// Captions and stickers are clips too: they sit on a video track, drawn by the GIF maker's own caption
// code, and are sent to the server as a picture when the edit is exported. Filters (the looks, effects
// and natural fix from the Photo filters tab) go over the whole finished picture.
// This file shares app.js's globals ($, clamp, esc, fmtTime, fmtMB, runJob, openVideo, resetToDrop,
// FONTS, EMOJI_FONT, STICKERS, DRAWN, drawnUrl, fontOf, drawContent) and uses lasso.js for the lasso blur.

(() => {
const IMG_LEN = 4, TEXT_LEN = 3, MIN_DUR = 0.1, SNAP = 8, HEAD = 46;
const TEXT_PX = 160; // captions are drawn this tall per line, and are a tenth of the picture's height at normal size
const COLORS = ['#ffffff', '#111111', '#ffe14d', '#c6f24e', '#ff4d4d', '#4dd2ff', '#ff7ad9'];
const FX_SLIDERS = [['#vxStrength', 'strength'], ['#vxBright', 'bright'], ['#vxContrast', 'contrast'], ['#vxSat', 'sat'], ['#vxWarm', 'warm']];
const FX_EFFECTS = PhotoFX.EFFECTS.filter((e) => e[0] !== 'frame'); // a border would change the picture's shape
const SHAPES = [['16:9', 16 / 9], ['9:16', 9 / 16], ['1:1', 1], ['4:5', 0.8], ['4:3', 4 / 3]];
const QUALS = [[720, '720p'], [1080, '1080p']];
const BGS = ['#000000', '#ffffff', '#22252a', '#c6f24e', '#ffd9e6', '#cfe8ff'];
const FPS = 30;

const E = {
  media: [], clips: [], nextId: 1, nextTrack: 5,
  tracks: [{ id: 1, kind: 'v' }, { id: 2, kind: 'v' }, { id: 3, kind: 'a' }, { id: 4, kind: 'a' }], // video tracks bottom first
  sel: null, t: 0, playing: false, pps: 60,
  shape: 16 / 9, qual: 720, bg: '#000000',
  exporting: false, progress: 0, result: null, error: '',
  cropping: null, // the id of the clip whose crop is being edited
  masking: null, // the id of the clip whose mask is being set
  fx: PhotoFX.defaults(), fxStats: null, fxDate: Date.now(), comparing: false,
  lasso: false, draft: null, // a blur's loop is being drawn on the picture
  follow: null, // { id, progress, tok } while a blur's path is being worked out
};
const isStill = (c) => c.media.kind === 'image' || c.media.kind === 'text' || c.media.kind === 'blur';
const isBlur = (c) => c.media.kind === 'blur';

const isTab = () => document.body.dataset.tab === 'video';
const even = (n) => Math.max(2, Math.round(n / 2) * 2);
const endOf = (c) => c.start + c.dur;
const total = () => E.clips.reduce((m, c) => Math.max(m, endOf(c)), 0);
const selClip = () => E.clips.find((c) => c.id === E.sel) || null;
const vTracks = () => E.tracks.filter((t) => t.kind === 'v');
const aTracks = () => E.tracks.filter((t) => t.kind === 'a');
const onTrack = (id, except) => E.clips.filter((c) => c.track === id && c !== except).sort((a, b) => a.start - b.start);
const trackName = (t) => (t.kind === 'v' ? 'V' : 'A') + ((t.kind === 'v' ? vTracks() : aTracks()).indexOf(t) + 1);
const outSize = () => (E.shape >= 1 ? { w: even(E.qual * E.shape), h: E.qual } : { w: E.qual, h: even(E.qual / E.shape) });

// A clip's crop: how much is cut from each side of its picture, as fractions of its width and height.
// What is left is treated as the clip's whole picture, so cropping zooms in on it.
const NO_CROP = { l: 0, t: 0, r: 0, b: 0 };
const cropOf = (c) => c.crop || NO_CROP;
const isCropped = (c) => { const k = cropOf(c); return k.l + k.t + k.r + k.b > 0.0005; };
// A clip's mask: how much of it is hidden from each side, as fractions of the place it takes in the picture.
// Unlike a crop, what is left stays where it is and at the size it is.
const maskOf = (c) => c.mask || NO_CROP;
const isMasked = (c) => { const k = maskOf(c); return k.l + k.t + k.r + k.b > 0.0005; };
const MASK_MAX = 0.95; // the most that can be hidden across one direction

// Where a clip sits in the picture, as fractions of it: centre and size. "Fit" shows the whole clip
// (bars where the shapes differ); "Fill" covers the picture and trims what hangs over.
function boxOf(c) {
  if (isBlur(c)) {
    const h = c.scale * c.media.fh, p = blurPos(c, E.t);
    return { x: p.x, y: p.y, w: h * c.media.aspect / E.shape, h };
  }
  if (c.media.kind === 'text') {
    const h = c.scale * c.media.h / (TEXT_PX * 10);
    return { x: c.x, y: c.y, w: h * (c.media.w / c.media.h) / E.shape, h };
  }
  const k = cropOf(c), m = (c.media.w * (1 - k.l - k.r)) / (c.media.h * (1 - k.t - k.b));
  let w = 1, h = 1;
  if (c.mode === 'fit') { if (m > E.shape) h = E.shape / m; else w = m / E.shape; }
  return { x: c.x, y: c.y, w: w * c.scale, h: h * c.scale };
}

// ---------- adding files ----------

function waitFor(el, ok, ms = 5000) {
  return new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error('timeout')), ms);
    el.addEventListener(ok, () => { clearTimeout(t); res(); }, { once: true });
    el.addEventListener('error', () => { clearTimeout(t); rej(new Error('unreadable')); }, { once: true });
  });
}

function thumbOf(src, sw, sh) {
  const c = document.createElement('canvas');
  c.width = 96; c.height = 54;
  const k = Math.max(96 / sw, 54 / sh), x = c.getContext('2d');
  x.drawImage(src, (sw - 96 / k) / 2, (sh - 54 / k) / 2, 96 / k, 54 / k, 0, 0, 96, 54);
  return c.toDataURL('image/jpeg', 0.7);
}

async function addFiles(list) {
  const files = [...list];
  if (!files.length) return;
  const failed = [];
  const say = (t) => { $('#veMsg').textContent = t; $('#veDropMsg').textContent = t; $('#veDropMsg').hidden = !t; };
  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    say(`Adding ${files.length > 1 ? `${i + 1} of ${files.length}: ` : ''}${file.name}…`);
    try {
      const r = await fetch('/api/media?name=' + encodeURIComponent(file.name), { method: 'POST', body: file });
      const j = await r.json().catch(() => ({ error: 'Unexpected response from the server' }));
      if (!r.ok) throw new Error(j.error || r.statusText);
      const m = { id: j.id, kind: j.kind, name: j.name, dur: j.info.duration || 0, w: j.info.width || 0, h: j.info.height || 0,
        hasAudio: j.hasAudio, url: j.playUrl || URL.createObjectURL(file), thumb: null, playable: true };
      if (m.kind === 'image') {
        m.img = new Image();
        m.img.src = m.url;
        try { await m.img.decode(); m.thumb = thumbOf(m.img, m.img.naturalWidth, m.img.naturalHeight); } catch { m.playable = false; }
      } else if (m.kind === 'video') {
        const v = document.createElement('video');
        v.muted = true; v.preload = 'auto'; v.src = m.url;
        try {
          await waitFor(v, 'loadeddata');
          v.currentTime = Math.min(1, m.dur / 3);
          await waitFor(v, 'seeked');
          m.thumb = thumbOf(v, v.videoWidth, v.videoHeight);
        } catch { m.playable = false; }
        v.removeAttribute('src'); v.load();
      }
      E.media.push(m);
      $('#veDrop').hidden = true;
      $('#veWork').hidden = false;
      renderBin();
      renderTl();
    } catch (e) {
      failed.push(`${file.name} (${e.message})`);
    }
  }
  say(failed.length ? `Could not add ${failed.join(', ')}` : '');
}

function renderBin() {
  $('#veBin').innerHTML = E.media.map((m) => `
    <div class="ve-media" draggable="true" data-id="${m.id}" title="Drag onto a track, or press + to add it at the end">
      <span class="ve-thumb" ${m.thumb ? `style="background-image:url(${m.thumb})"` : ''}>${m.thumb ? '' : m.kind === 'audio' ? '♪' : '?'}</span>
      <span class="ve-mname"><b>${esc(m.name)}</b><small>${m.kind === 'image' ? 'Picture' : m.kind === 'audio' ? 'Sound' : 'Video'}${m.dur ? ' · ' + fmtTime(m.dur) : ''}${
  m.playable ? '' : ' · no preview in this browser'}</small></span>
      <button class="ghost" data-add="${m.id}" title="Add to the timeline">+</button>
      <button class="ghost" data-del="${m.id}" title="Remove this file and its clips">×</button>
    </div>`).join('') || '<p class="hint">Nothing added yet.</p>';
}

// ---------- captions + stickers ----------

const measure = document.createElement('canvas').getContext('2d');

// Draws a caption or emoji onto its own transparent canvas, with the GIF maker's caption drawing.
function paintText(media) {
  const it = media.item, px = TEXT_PX;
  measure.font = fontOf(it, px);
  const lines = it.type === 'emoji' ? [it.text] : (it.text || ' ').split('\n');
  const tw = Math.max(px * 0.3, ...lines.map((l) => measure.measureText(l).width));
  const lh = px * 1.18, pad = it.type === 'emoji' ? 0 : px * (it.style === 'box' ? 0.32 : 0.12);
  const b = { w: tw + pad * 2, h: lines.length * lh + pad * (it.style === 'box' ? 1.2 : 2), px, lines, lh };
  const edge = Math.ceil(px * 0.14); // room for the outline
  const cvs = media.img || document.createElement('canvas');
  cvs.width = Math.ceil(b.w) + edge * 2; cvs.height = Math.ceil(b.h) + edge * 2;
  const x = cvs.getContext('2d');
  x.translate(cvs.width / 2, cvs.height / 2);
  drawContent(x, it, b);
  Object.assign(media, { img: cvs, w: cvs.width, h: cvs.height, name: it.type === 'emoji' ? it.text : (lines[0] || 'Caption'), sent: null });
}

function textMedia(item) {
  const m = { id: null, kind: 'text', item, dur: 0, hasAudio: false, thumb: null, playable: true, img: null, sent: null };
  paintText(m);
  return m;
}

// Captions and stickers go on the top video track, over everything; when that is taken at the
// playhead (or from `at`), a new track is added above it.
function roomOnTop(dur, at = E.t) {
  const top = vTracks().pop();
  if (!onTrack(top.id).some((c) => c.start < at + dur && endOf(c) > at)) return top;
  const tr = { id: E.nextTrack++, kind: 'v' };
  E.tracks.splice(vTracks().length, 0, tr);
  return tr;
}

function addText(item, scale, y) {
  const media = textMedia(item);
  const c = newClip(media, roomOnTop(TEXT_LEN).id, E.t);
  c.scale = scale; c.y = y;
  E.sel = c.id;
  changed();
  return c;
}

// A drawn sticker becomes an ordinary picture: it is added to the media list and put at the playhead.
async function addDrawn(name) {
  const img = new Image();
  img.src = drawnUrl(name);
  await img.decode();
  const cvs = document.createElement('canvas');
  cvs.height = 512; cvs.width = Math.round(512 * img.naturalWidth / img.naturalHeight);
  cvs.getContext('2d').drawImage(img, 0, 0, cvs.width, cvs.height);
  const blob = await new Promise((res) => cvs.toBlob(res, 'image/png'));
  const before = E.media.length;
  await addFiles([new File([blob], `${name}.png`, { type: 'image/png' })]);
  const media = E.media[before];
  if (!media) return;
  const c = newClip(media, roomOnTop(TEXT_LEN).id, E.t);
  c.dur = TEXT_LEN; c.scale = 0.35;
  E.sel = c.id;
  changed();
}

// ---------- lasso blur ----------
// A blur is a clip as well: it sits on a video track and blurs whatever the tracks below it show inside
// its outline, which is drawn freehand on the picture. It can follow something moving in the video under
// it: the server works out that thing's path through the video's own frames, and the path is kept here in
// fractions of the picture (`c.path`), timed from the start of the blur clip.

function blurMedia(poly, aspect, fh) {
  const k = 512 / Math.max(aspect, 1), img = document.createElement('canvas'); // the outline filled in white, which is what the server gets
  img.width = Math.max(2, Math.round(k * aspect)); img.height = Math.max(2, Math.round(k));
  const x = img.getContext('2d');
  x.translate(img.width / 2, img.height / 2);
  Lasso.fill(x, poly, img.width, img.height);
  return { id: null, kind: 'blur', name: 'Blur', poly, aspect, fh, strength: Lasso.DEFAULT, dur: 0, w: img.width, h: img.height, hasAudio: false, thumb: null, playable: true, img, sent: null };
}

// Where a followed path is at a moment of the blur clip's own time.
function pathAt(path, tau) {
  const n = path.pts.length, f = clamp((tau - path.t0) * path.fps, 0, n - 1), i = Math.min(Math.floor(f), n - 2), u = f - i;
  if (n < 2) return path.pts[0];
  const a = path.pts[i], b = path.pts[i + 1];
  return [a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u];
}
// The middle of a blur at timeline time t. A followed one moves by however far its target has moved
// since the frame following was set on, where it sits at its own x and y.
function blurPos(c, t) {
  if (!c.path) return { x: c.x, y: c.y };
  const p = pathAt(c.path, c.in + (t - c.start));
  return { x: c.x + p[0] - c.path.ax, y: c.y + p[1] - c.path.ay };
}

// The topmost video clip showing at a point of the picture, among the tracks below `layer`.
function videoUnder(x, y, t, layer = Infinity) {
  return E.clips.filter((c) => c.media.kind === 'video' && activeAt(c, t) && layerOf(c) < layer).sort((a, b) => layerOf(b) - layerOf(a))
    .find((c) => { const b = boxOf(c); return Math.abs(x - b.x) <= b.w / 2 && Math.abs(y - b.y) <= b.h / 2; }) || null;
}

// How a clip's file is laid on the picture: a point of the picture as a point of the file's own frame, and back (all as fractions).
function mapper(v) {
  const { w: W, h: H } = outSize(), b = boxPx(v, W, H), q = cropOf(v), sw = v.media.w, sh = v.media.h;
  const qw = sw * (1 - q.l - q.r), qh = sh * (1 - q.t - q.b), k = Math.max(b.w / qw, b.h / qh);
  const ox = sw * q.l + (qw - b.w / k) / 2, oy = sh * q.t + (qh - b.h / k) / 2;
  return { k, to: (x, y) => [(ox + (x * W - b.x) / k) / sw, (oy + (y * H - b.y) / k) / sh], from: (u, w) => [(b.x + (u * sw - ox) * k) / W, (b.y + (w * sh - oy) * k) / H] };
}

const MAX_FOLLOW = 60; // seconds of video the server follows a point through in one go
let followSeq = 0;
// Makes a blur ride on whatever is under its middle on the frame showing now.
async function followBlur(c) {
  setPlaying(false);
  if (!activeAt(c, E.t)) E.t = c.start + Math.min(0.05, c.dur / 2); // the blur has to be on screen to say what it is on
  const t = E.t, pos = blurPos(c, t), v = videoUnder(pos.x, pos.y, t, layerOf(c)), tok = ++followSeq;
  c.followMsg = '';
  const fail = (msg) => { c.followMsg = msg; E.follow = null; renderSide(); };
  if (!v) return fail('There is no video under it on this frame to follow. Move to a frame where it covers something in a video on a lower track.');
  let a = Math.max(c.start, v.start), b = Math.min(endOf(c), endOf(v));
  if (b - a > MAX_FOLLOW) { a = Math.max(a, Math.min(t - MAX_FOLLOW / 2, b - MAX_FOLLOW)); b = a + MAX_FOLLOW; }
  if (b - a < 0.25) return fail('The blur and the video under it are together for too short a time to follow anything.');
  const map = mapper(v), { w: W, h: H } = outSize(), box = boxOf(c);
  const [ux, uy] = map.to(pos.x, pos.y);
  E.follow = { id: c.id, progress: 0, tok };
  renderSide();
  const current = () => E.follow && E.follow.tok === tok && E.clips.includes(c);
  try {
    const tr = await runJob('/api/track', { id: v.media.id, start: v.in + (a - v.start), dur: b - a,
      anchors: [{ t: v.in + (t - v.start), x: clamp(ux, 0, 1), y: clamp(uy, 0, 1) }], size: clamp(Math.min(box.w * W, box.h * H) / map.k / v.media.h, 0.01, 1) }, (j) => {
      if (!current()) return;
      E.follow.progress = j.progress;
      renderSide();
    }, current);
    if (!current()) return;
    // The blur stays where it is on this frame; the path only says how far the target is from there at other times.
    Object.assign(c, { x: pos.x, y: pos.y });
    c.path = { t0: c.in + (a - c.start), fps: tr.fps, ok: tr.ok, pts: tr.pts.map((p) => map.from(p[0], p[1])), ax: 0, ay: 0, from: a, to: b };
    [c.path.ax, c.path.ay] = pathAt(c.path, c.in + (t - c.start));
  } catch (e) {
    if (e.message === 'superseded' || !current()) return;
    c.followMsg = 'Could not follow: ' + e.message;
  }
  E.follow = null;
  changed();
}

function addBlur(sh) {
  const { w, h } = outSize(), x = sh.cx / w, y = sh.cy / h;
  const media = blurMedia(sh.poly, sh.w / sh.h, sh.h / h);
  // It covers the video it was drawn on from start to finish, and follows what it was drawn around.
  const under = videoUnder(x, y, E.t);
  const start = under ? under.start : E.t, dur = under ? under.dur : IMG_LEN;
  const c = newClip(media, roomOnTop(dur, start).id, start);
  Object.assign(c, { dur, x, y });
  E.sel = c.id;
  changed();
  if (under) followBlur(c);
}

function setLasso(on) {
  E.lasso = on && !$('#veWork').hidden;
  E.draft = null;
  $('#veAddBlur').classList.toggle('on', E.lasso);
  $('#veCanvas').classList.toggle('lasso', E.lasso);
  if (E.lasso) { setPlaying(false); E.sel = null; E.cropping = null; E.masking = null; $('#veCropLayer').hidden = true; renderTl(); }
  renderSide();
}

// ---------- clips ----------

function newClip(media, track, start) {
  const c = { id: E.nextId++, media, track, start, in: 0, dur: media.kind === 'image' ? IMG_LEN : media.kind === 'text' ? TEXT_LEN : media.dur,
    mode: 'fit', scale: 1, x: 0.5, y: 0.5, volume: 1, muted: false, el: null };
  E.clips.push(c);
  return c;
}

// Each video or sound clip plays through its own hidden player.
function playerOf(c) {
  if (isStill(c) || !c.media.playable) return null;
  if (!c.el) {
    c.el = document.createElement(c.media.kind === 'audio' ? 'audio' : 'video');
    c.el.preload = 'auto';
    c.el.playsInline = true;
    c.el.src = c.media.url;
  }
  return c.el;
}
function dropPlayer(c) {
  if (!c.el) return;
  c.el.pause();
  c.el.removeAttribute('src');
  c.el.load();
  c.el = null;
}

const packed = (id) => {
  let at = 0;
  for (const c of onTrack(id)) { if (Math.abs(c.start - at) > 0.02) return false; at = endOf(c); }
  return true;
};
function pack(id) {
  let at = 0;
  for (const c of onTrack(id)) { c.start = at; at = endOf(c); }
}

// Settles a clip that was dropped at c.start on its track. Dropped onto another clip it goes in
// before or after it (whichever half it landed on), and whatever is in the way moves along.
function settle(c) {
  const others = onTrack(c.track, c);
  const hit = others.find((o) => c.start >= o.start && c.start < endOf(o));
  if (hit) c.start = c.start < hit.start + hit.dur / 2 ? hit.start : endOf(hit);
  let cursor = endOf(c);
  for (const o of others) {
    if (o.start + 1e-6 < c.start) continue;
    if (o.start < cursor) o.start = cursor;
    cursor = endOf(o);
  }
}

function addToTimeline(media, trackId, at) {
  const kind = media.kind === 'audio' ? 'a' : 'v';
  let track = E.tracks.find((t) => t.id === trackId && t.kind === kind) || (kind === 'v' ? vTracks() : aTracks())[0];
  const last = onTrack(track.id).pop();
  const c = newClip(media, track.id, at == null ? (last ? endOf(last) : 0) : Math.max(0, at));
  if (at != null) settle(c);
  E.sel = c.id;
  changed();
  return c;
}

function removeClip(c) {
  dropPlayer(c);
  E.clips = E.clips.filter((x) => x !== c);
  if (E.sel === c.id) E.sel = null;
}

function splitAtPlayhead() {
  const inside = (c) => E.t > c.start + MIN_DUR && E.t < endOf(c) - MIN_DUR;
  let c = selClip();
  if (!c || !inside(c)) c = E.clips.filter(inside).sort((a, b) => layerOf(b) - layerOf(a))[0];
  if (!c) return;
  const cut = E.t - c.start;
  // Each half of a caption gets its own copy, so they can be worded differently afterwards.
  const b = newClip(c.media.kind === 'text' ? textMedia({ ...c.media.item }) : isBlur(c) ? { ...c.media } : c.media, c.track, E.t);
  if (c.path) b.path = c.path; // a followed blur's path is timed from the clip's own clock, which the second half carries on
  Object.assign(b, { crop: c.crop ? { ...c.crop } : null, mask: c.mask ? { ...c.mask } : null, in: isStill(c) && !isBlur(c) ? 0 : c.in + cut, dur: c.dur - cut, mode: c.mode, scale: c.scale, x: c.x, y: c.y, volume: c.volume, muted: c.muted });
  c.dur = cut;
  E.sel = b.id;
  changed();
}

const layerOf = (c) => Math.max(0, vTracks().findIndex((t) => t.id === c.track));

function changed() {
  E.result = null; E.error = '';
  E.t = clamp(E.t, 0, Math.max(0, total()));
  renderTl();
  renderSide();
}

// ---------- preview ----------

const cv = $('#veCanvas');

function sizeCanvas() {
  const { w, h } = outSize(), k = Math.min(1, 960 / Math.max(w, h));
  cv.width = Math.round(w * k); cv.height = Math.round(h * k);
  $('#veWrap').style.aspectRatio = `${w} / ${h}`;
  $('#veWrap').style.maxWidth = `calc(52vh * ${w / h})`;
}

const activeAt = (c, t) => t >= c.start && t < endOf(c);

// Morph transitions. A clip can morph in from the clip that ends where it starts on its track. For the
// length of the transition, centred on the cut, the outgoing clip runs on past its end and the incoming
// one starts early. The export reshapes one into the other; here they are simply faded, to show the timing.
const JOINS = [[0, 'Cut'], [0.3, 'Morph 0.3 s'], [0.6, '0.6 s'], [1, '1 s'], [1.5, '1.5 s']];
const morphable = (c) => c.media.kind === 'video' || c.media.kind === 'image';
const prevOf = (c) => (morphable(c) && E.clips.find((o) => o !== c && o.track === c.track && morphable(o) && Math.abs(endOf(o) - c.start) < 0.02)) || null;
function joinOf(c) { // { a: the clip it morphs from, half: half the transition's length }
  const a = c.morph ? prevOf(c) : null;
  return a ? { a, half: Math.min(c.morph, a.dur, c.dur) / 2 } : null;
}
// When a clip's picture is on screen: its own time, and the transitions at either end.
function shownSpan(c) {
  if (!morphable(c)) return [c.start, endOf(c)];
  const j = joinOf(c);
  let hi = endOf(c);
  for (const o of E.clips) { if (o.morph && o.track === c.track && o !== c) { const q = joinOf(o); if (q && q.a === c) hi += q.half; } }
  return [c.start - (j ? j.half : 0), hi];
}
const shownAt = (c, t) => { const s = shownSpan(c); return t >= s[0] && t < s[1]; };

// Keeps every clip's player where the timeline says it should be.
function sync() {
  for (const c of E.clips) {
    const span = shownSpan(c), live = E.t >= span[0] && E.t < span[1];
    if (!live && !c.el) continue;
    const el = playerOf(c);
    if (!el) continue;
    if (!live) {
      if (!el.paused) el.pause();
      // A clip about to start is wound to its first frame, so it begins without a hitch.
      const ahead = span[0] - E.t, first = Math.max(0, c.in - (c.start - span[0]));
      if (E.playing && ahead > 0 && ahead < 1 && Math.abs(el.currentTime - first) > 0.05 && !el.seeking) el.currentTime = first;
      continue;
    }
    const want = clamp(c.in + (E.t - c.start), 0, Math.max(0, c.media.dur - 0.04));
    el.muted = c.muted || c.volume <= 0 || !activeAt(c, E.t); // its sound keeps to its own time
    el.volume = clamp(c.volume, 0, 1);
    if (E.playing) {
      if (el.paused) { if (Math.abs(el.currentTime - want) > 0.08) el.currentTime = want; el.play().catch(() => {}); }
      else if (Math.abs(el.currentTime - want) > 0.3) el.currentTime = want;
    } else {
      if (!el.paused) el.pause();
      if (Math.abs(el.currentTime - want) > 0.02 && !el.seeking) el.currentTime = want;
    }
  }
}

function boxPx(c, W, H) {
  const b = boxOf(c), w = b.w * W, h = b.h * H;
  return { x: b.x * W - w / 2, y: b.y * H - h / 2, w, h };
}

// The picture is put together on a spare canvas first, so filters can be run over the whole of it.
const comp = document.createElement('canvas'), px = comp.getContext('2d', { willReadFrequently: true });
let fxAt = 0, fxShown = null;

// The clip whose crop is being edited, if it still is the selected one.
function cropClip() {
  if (E.cropping == null) return null;
  const c = selClip();
  if (c && c.id === E.cropping && !E.playing) return c;
  E.cropping = null;
  cropLayer.hidden = true;
  renderSide();
  return null;
}

// While a crop is edited the viewer shows that clip alone and whole, with the crop box over it.
function drawCrop(c) {
  const out = cv.getContext('2d'), W = cv.width, H = cv.height;
  out.fillStyle = '#0a0b0c';
  out.fillRect(0, 0, W, H);
  const src = isStill(c) ? c.media.img : c.el;
  const sw = src && (src.videoWidth || src.naturalWidth || src.width), sh = src && (src.videoHeight || src.naturalHeight || src.height);
  const m = c.media.w / c.media.h, w = Math.min(W, H * m), h = w / m, x = (W - w) / 2, y = (H - h) / 2;
  if (sw && sh && (isStill(c) || src.readyState >= 2)) {
    out.imageSmoothingQuality = 'high';
    out.drawImage(src, 0, 0, sw, sh, x, y, w, h);
  }
  const k = cropOf(c), pc = (v) => (v * 100) + '%';
  Object.assign(cropLayer.style, { left: pc(x / W), top: pc(y / H), width: pc(w / W), height: pc(h / H) });
  Object.assign($('#veCropBox').style, { left: pc(k.l), top: pc(k.t), width: pc(1 - k.l - k.r), height: pc(1 - k.t - k.b) });
  cropLayer.hidden = false;
}

// The clip whose mask is being set: the selected one, while it is on screen and nothing is playing.
function maskClip() {
  const c = selClip();
  return c && E.masking === c.id && !E.playing && activeAt(c, E.t) ? c : null;
}
// Where the four mask handles sit on a clip's box (any units): [side, x, y].
function maskHandles(c, b) {
  const k = maskOf(c), mx = b.x + b.w * (k.l + (1 - k.l - k.r) / 2), my = b.y + b.h * (k.t + (1 - k.t - k.b) / 2);
  return [['l', b.x + b.w * k.l, my], ['r', b.x + b.w * (1 - k.r), my], ['t', mx, b.y + b.h * k.t], ['b', mx, b.y + b.h * (1 - k.b)]];
}

function draw(now) {
  const cropping = cropClip();
  if (cropping) return drawCrop(cropping);
  const masking = maskClip();
  const filtered = fxOn() && !E.comparing;
  const k = filtered ? Math.min(1, 640 / Math.max(cv.width, cv.height)) : 1; // filters are worked out on a smaller picture, to keep up
  const W = Math.round(cv.width * k), H = Math.round(cv.height * k);
  if (comp.width !== W || comp.height !== H) { comp.width = W; comp.height = H; }
  const cx = px;
  cx.fillStyle = E.bg;
  cx.fillRect(0, 0, W, H);
  const live = E.clips.filter((c) => c.media.kind !== 'audio' && shownAt(c, E.t)).sort((a, b) => layerOf(a) - layerOf(b) || a.start - b.start);
  for (const c of live) {
    const jn = joinOf(c), into = jn ? clamp((E.t - (c.start - jn.half)) / (2 * jn.half), 0, 1) : 1; // how far a clip that is morphing in has come
    const src = isStill(c) ? c.media.img : c.el;
    const b = boxPx(c, W, H);
    if (isBlur(c)) { // blurs what the tracks below have put inside its outline
      cx.save();
      cx.translate(b.x + b.w / 2, b.y + b.h / 2);
      Lasso.blur(cx, c.media.poly, b.w, b.h, Lasso.frac(c.media.strength) * Math.min(W, H));
      cx.restore();
      continue;
    }
    const sw = src && (src.videoWidth || src.naturalWidth || src.width), sh = src && (src.videoHeight || src.naturalHeight || src.height);
    if (sw && sh && (isStill(c) || src.readyState >= 2)) {
      cx.imageSmoothingQuality = 'high';
      const q = cropOf(c), qw = sw * (1 - q.l - q.r), qh = sh * (1 - q.t - q.b); // the part of the source that is kept
      const k = Math.max(b.w / qw, b.h / qh);
      const paint = () => cx.drawImage(src, sw * q.l + (qw - b.w / k) / 2, sh * q.t + (qh - b.h / k) / 2, b.w / k, b.h / k, b.x, b.y, b.w, b.h);
      const hid = isMasked(c), mk = maskOf(c);
      cx.save();
      if (hid && c === masking) { cx.globalAlpha = 0.25; paint(); cx.globalAlpha = 1; } // while masking, the hidden part stays faintly visible
      if (hid) { cx.beginPath(); cx.rect(b.x + b.w * mk.l, b.y + b.h * mk.t, b.w * (1 - mk.l - mk.r), b.h * (1 - mk.t - mk.b)); cx.clip(); }
      cx.globalAlpha = into * into * (3 - 2 * into);
      paint();
      cx.restore();
    } else if (!c.media.playable) {
      cx.fillStyle = '#2e3238'; cx.fillRect(b.x, b.y, b.w, b.h);
      cx.fillStyle = '#9097a1'; cx.font = '14px system-ui'; cx.textAlign = 'center';
      cx.fillText('No preview for this file — it will still be in the export', b.x + b.w / 2, b.y + b.h / 2);
    }
  }
  const out = cv.getContext('2d');
  if (filtered) {
    // While nothing is moving, the filtered picture is only refreshed a few times a second.
    if (E.playing || !fxShown || now - fxAt > 200) {
      try { fxShown = PhotoFX.render(comp, W, H, fxSettings(), fxMeta()); } catch { fxShown = null; }
      fxAt = now;
    }
    out.drawImage(fxShown || comp, 0, 0, cv.width, cv.height);
  } else {
    fxShown = null;
    out.drawImage(comp, 0, 0);
  }
  const c = selClip();
  if (c && !E.playing && c.media.kind !== 'audio' && activeAt(c, E.t)) {
    const b = boxPx(c, cv.width, cv.height);
    out.strokeStyle = '#c6f24e'; out.lineWidth = 2;
    out.strokeRect(b.x + 1, b.y + 1, b.w - 2, b.h - 2);
    if (isBlur(c)) {
      out.save();
      out.translate(b.x + b.w / 2, b.y + b.h / 2);
      Lasso.outline(out, c.media.poly, b.w, b.h, cv.width / (cv.clientWidth || cv.width));
      out.restore();
    }
    if (c === masking) { // a handle on each side, at the mask's edge
      const u = cv.width / (cv.clientWidth || cv.width), hd = 8 * u;
      out.fillStyle = '#4dd2ff'; out.strokeStyle = '#06222c'; out.lineWidth = 1.5 * u;
      for (const [, x, y] of maskHandles(c, b)) { out.fillRect(x - hd, y - hd, hd * 2, hd * 2); out.strokeRect(x - hd, y - hd, hd * 2, hd * 2); }
    }
  }
  if (E.draft) Lasso.draft(out, E.draft.map((p) => [p[0] * cv.width, p[1] * cv.height]), cv.width / (cv.clientWidth || cv.width)); // the loop being drawn
}

let last = 0;
function loop(now) {
  requestAnimationFrame(loop);
  const dt = Math.min(1, (now - last) / 1000); // real time, so a slow screen plays in jumps rather than in slow motion
  last = now;
  if (!isTab()) { if (E.playing) setPlaying(false); return; }
  if ($('#veWork').hidden) return;
  if (E.playing) {
    E.t += dt;
    if (E.t >= total()) { E.t = total(); setPlaying(false); }
  }
  sync();
  draw(now);
  $('#vePh').style.left = (HEAD + E.t * E.pps) + 'px';
  $('#veClock').textContent = `${fmtTime(E.t)} / ${fmtTime(total())}`;
  if (E.playing) {
    const tl = $('#veTl'), x = HEAD + E.t * E.pps;
    if (x > tl.scrollLeft + tl.clientWidth - 40 || x < tl.scrollLeft + HEAD) tl.scrollLeft = x - HEAD - 40;
  }
}

function setPlaying(on) {
  if (on && E.t >= total() - 0.01) E.t = 0;
  E.playing = on && total() > 0;
  if (!E.playing) for (const c of E.clips) if (c.el && !c.el.paused) c.el.pause();
  $('#vePlay').textContent = E.playing ? 'Pause' : 'Play';
}
function seek(t) {
  E.t = clamp(t, 0, Math.max(0, total()));
}

// Dragging a clip around the picture, and resizing it with the wheel.
let pvDrag = null;
const pvPoint = (e) => {
  const r = cv.getBoundingClientRect();
  return { x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height };
};
Lasso.capture(cv, (e) => { const p = pvPoint(e); return [clamp(p.x, 0, 1), clamp(p.y, 0, 1)]; }, () => E.lasso, {
  draw: (pts) => { E.draft = pts; },
  done: (pts) => {
    const { w, h } = outSize(), u = w / (cv.clientWidth || w); // picture pixels per screen pixel
    const sh = pts && Lasso.shape(pts.map((p) => [p[0] * w, p[1] * h]), 3 * u, 10 * u);
    setLasso(false);
    if (sh) addBlur(sh);
  },
});
cv.addEventListener('pointerdown', (e) => {
  if (E.cropping != null) return;
  const p = pvPoint(e);
  const m = maskClip();
  if (m) { // while masking, the clip is locked in place: only its mask handles can be dragged
    const r = cv.getBoundingClientRect(), bx = boxOf(m), b = { x: (bx.x - bx.w / 2) * r.width, y: (bx.y - bx.h / 2) * r.height, w: bx.w * r.width, h: bx.h * r.height };
    const near = maskHandles(m, b).find(([, x, y]) => Math.hypot(p.x * r.width - x, p.y * r.height - y) <= 16);
    if (near) { pvDrag = { c: m, side: near[0] }; try { cv.setPointerCapture(e.pointerId); } catch { /* a pointer that is already gone */ } return; }
    if (Math.abs(p.x - bx.x) <= bx.w / 2 && Math.abs(p.y - bx.y) <= bx.h / 2) return;
  }
  const hit = E.clips.filter((c) => c.media.kind !== 'audio' && activeAt(c, E.t)).sort((a, b) => layerOf(b) - layerOf(a))
    .find((c) => { const b = boxOf(c); return Math.abs(p.x - b.x) <= b.w / 2 && Math.abs(p.y - b.y) <= b.h / 2; });
  E.sel = hit ? hit.id : null;
  if (hit) { pvDrag = { c: hit, p, x: hit.x, y: hit.y }; try { cv.setPointerCapture(e.pointerId); } catch { /* a pointer that is already gone */ } }
  renderTl(); renderSide();
});
cv.addEventListener('pointermove', (e) => {
  if (!pvDrag) return;
  const p = pvPoint(e), c = pvDrag.c;
  if (pvDrag.side) {
    const b = boxOf(c), k = { ...maskOf(c) }, fx = (p.x - (b.x - b.w / 2)) / b.w, fy = (p.y - (b.y - b.h / 2)) / b.h;
    if (pvDrag.side === 'l') k.l = clamp(fx, 0, MASK_MAX - k.r);
    if (pvDrag.side === 'r') k.r = clamp(1 - fx, 0, MASK_MAX - k.l);
    if (pvDrag.side === 't') k.t = clamp(fy, 0, MASK_MAX - k.b);
    if (pvDrag.side === 'b') k.b = clamp(1 - fy, 0, MASK_MAX - k.t);
    c.mask = k;
    E.result = null;
    return;
  }
  let x = pvDrag.x + p.x - pvDrag.p.x, y = pvDrag.y + p.y - pvDrag.p.y;
  if (!isBlur(c)) { // the middle is sticky
    if (Math.abs(x - 0.5) < 0.015) x = 0.5;
    if (Math.abs(y - 0.5) < 0.015) y = 0.5;
  }
  c.x = clamp(x, -0.5, 1.5); c.y = clamp(y, -0.5, 1.5);
  E.result = null;
});
const endPvDrag = () => { if (pvDrag) { pvDrag = null; renderSide(); } };
cv.addEventListener('pointerup', endPvDrag);
cv.addEventListener('pointercancel', endPvDrag);
cv.addEventListener('wheel', (e) => {
  const c = selClip();
  if (!c || c.media.kind === 'audio' || E.cropping != null || E.lasso) return;
  e.preventDefault();
  if (E.masking === c.id) return; // its size is locked while its mask is being set
  c.scale = clamp(c.scale * (e.deltaY < 0 ? 1.05 : 1 / 1.05), 0.1, 4);
  E.result = null;
  renderSide();
}, { passive: false });

// Dragging the crop box: its corners and edges, or the whole box.
const cropLayer = $('#veCropLayer');
let cropDrag = null;
cropLayer.addEventListener('pointerdown', (e) => {
  const c = cropClip(), h = e.target.dataset.c || (e.target.id === 'veCropBox' ? 'move' : '');
  if (!c || !h) return;
  e.preventDefault();
  cropDrag = { c, h, x: e.clientX, y: e.clientY, k: { ...cropOf(c) }, r: cropLayer.getBoundingClientRect() };
  try { cropLayer.setPointerCapture(e.pointerId); } catch { /* a pointer that is already gone */ }
});
cropLayer.addEventListener('pointermove', (e) => {
  const d = cropDrag;
  if (!d) return;
  const dx = (e.clientX - d.x) / d.r.width, dy = (e.clientY - d.y) / d.r.height, MIN = 0.05;
  let { l, t, r, b } = d.k;
  if (d.h === 'move') {
    const mx = clamp(dx, -l, r), my = clamp(dy, -t, b);
    l += mx; r -= mx; t += my; b -= my;
  } else {
    if (d.h.includes('w')) l = clamp(l + dx, 0, 1 - r - MIN);
    if (d.h.includes('e')) r = clamp(r - dx, 0, 1 - l - MIN);
    if (d.h.includes('n')) t = clamp(t + dy, 0, 1 - b - MIN);
    if (d.h.includes('s')) b = clamp(b - dy, 0, 1 - t - MIN);
  }
  d.c.crop = { l, t, r, b };
  E.result = null;
});
const endCropDrag = () => { if (cropDrag) { cropDrag = null; renderSide(); } };
cropLayer.addEventListener('pointerup', endCropDrag);
cropLayer.addEventListener('pointercancel', endCropDrag);

// ---------- timeline ----------

function renderTl() {
  const tl = $('#veTl'), T = total();
  const W = Math.max(tl.clientWidth - HEAD - 2, (T + 6) * E.pps);
  const step = [0.5, 1, 2, 5, 10, 30, 60, 120].find((s) => s * E.pps >= 64) || 300;
  let ticks = '';
  for (let t = 0; t * E.pps <= W; t += step) ticks += `<i style="left:${t * E.pps}px">${fmtTime(t).replace(/\.0$/, '')}</i>`;
  const rows = [...vTracks().reverse(), ...aTracks()].map((tr) => `
    <div class="ve-row ${tr.kind}">
      <span class="ve-rowhead">${trackName(tr)}</span>
      <div class="ve-lane" data-track="${tr.id}" style="width:${W}px">${onTrack(tr.id).map((c) => `
        <div class="ve-clip ${c.media.kind === 'text' ? 'image text' : isBlur(c) ? 'image blur' : c.media.kind}${c.id === E.sel ? ' on' : ''}${joinOf(c) ? ' join' : ''}" data-clip="${c.id}" style="left:${c.start * E.pps}px;width:${Math.max(4, c.dur * E.pps)}px;${
  c.media.thumb ? `background-image:url(${c.media.thumb})` : ''}">
          <b data-h="l"></b><span>${esc(c.media.name)}</span><b data-h="r"></b>
        </div>`).join('')}
      </div>
    </div>`).join('');
  $('#veTlInner').style.width = (HEAD + W) + 'px';
  $('#veTlInner').innerHTML = `<div class="ve-row ruler"><span class="ve-rowhead"></span><div class="ve-ruler" style="width:${W}px">${ticks}</div></div>${rows}
    <div class="ve-ph" id="vePh" style="left:${HEAD + E.t * E.pps}px"></div>`;
  $('#veEmpty').hidden = E.clips.length > 0;
}

const tlInner = $('#veTlInner');
const timeAtX = (x) => (x - tlInner.getBoundingClientRect().left - HEAD) / E.pps;
let drag = null;

tlInner.addEventListener('pointerdown', (e) => {
  if (e.button) return;
  const el = e.target.closest('.ve-clip');
  try { tlInner.setPointerCapture(e.pointerId); } catch { /* a pointer that is already gone */ }
  if (!el) {
    if (e.target.closest('.ve-lane')) { E.sel = null; renderTl(); renderSide(); }
    drag = { type: 'scrub' };
    seek(timeAtX(e.clientX));
    return;
  }
  const c = E.clips.find((x) => x.id === Number(el.dataset.clip));
  const h = e.target.dataset.h;
  E.sel = c.id;
  drag = { type: h === 'l' ? 'trimL' : h === 'r' ? 'trimR' : 'move', c, x0: e.clientX, start: c.start, in: c.in, dur: c.dur, track: c.track,
    wasPacked: packed(c.track), moved: false };
  renderTl(); renderSide();
});

// Edges worth lining up with: the start, the playhead and the ends of every other clip.
function snap(t, c) {
  let best = t, gap = SNAP / E.pps;
  for (const s of [0, E.t, ...E.clips.filter((o) => o !== c).flatMap((o) => [o.start, endOf(o)])]) {
    if (Math.abs(s - t) < gap) { gap = Math.abs(s - t); best = s; }
  }
  return best;
}

tlInner.addEventListener('pointermove', (e) => {
  if (!drag) return;
  if (drag.type === 'scrub') return seek(timeAtX(e.clientX));
  const c = drag.c, d = (e.clientX - drag.x0) / E.pps, still = isStill(c);
  if (Math.abs(e.clientX - drag.x0) > 3) drag.moved = true;
  if (!drag.moved) return;
  if (drag.type === 'move') {
    let s = Math.max(0, drag.start + d);
    const a = snap(s, c), b = snap(s + c.dur, c) - c.dur;
    s = Math.abs(a - s) <= Math.abs(b - s) ? a : b;
    c.start = Math.max(0, s);
    const lane = document.elementsFromPoint(e.clientX, e.clientY).find((n) => n.classList && n.classList.contains('ve-lane'));
    const tr = lane && E.tracks.find((t) => t.id === Number(lane.dataset.track));
    if (tr && tr.kind === (c.media.kind === 'audio' ? 'a' : 'v')) c.track = tr.id;
  } else if (drag.type === 'trimL') {
    const before = onTrack(c.track, c).filter((o) => endOf(o) <= drag.start + 1e-6).pop();
    const lo = Math.max(before ? endOf(before) : 0, still ? 0 : drag.start - drag.in);
    const s = clamp(snap(drag.start + d, c), lo, drag.start + drag.dur - MIN_DUR);
    c.start = s; c.dur = drag.dur - (s - drag.start);
    if (!still || isBlur(c)) c.in = drag.in + (s - drag.start); // a blur keeps its own clock too, so a followed one stays on its path
  } else {
    const after = onTrack(c.track, c).find((o) => o.start >= drag.start + drag.dur - 1e-6);
    const hi = Math.min(after ? after.start : Infinity, still ? Infinity : drag.start + c.media.dur - drag.in);
    c.dur = clamp(snap(drag.start + drag.dur + d, c), drag.start + MIN_DUR, hi) - drag.start;
  }
  E.result = null;
  renderTl();
});

const endDrag = () => {
  const d = drag;
  drag = null;
  if (!d || d.type === 'scrub' || !d.moved) return;
  if (d.type === 'move') {
    settle(d.c);
    // A track with no gaps stays that way, so dragging a clip along it simply reorders it.
    if (d.wasPacked) { pack(d.track); if (d.c.track === d.track) pack(d.c.track); }
  }
  changed();
};
tlInner.addEventListener('pointerup', endDrag);
tlInner.addEventListener('pointercancel', endDrag);

// Files and bin items dropped onto a track land where they are dropped.
$('#veBin').addEventListener('dragstart', (e) => {
  const m = e.target.closest('.ve-media');
  if (m) e.dataTransfer.setData('text/x-ve-media', m.dataset.id);
});
document.addEventListener('drop', (e) => {
  if (!isTab()) return;
  const id = e.dataTransfer && e.dataTransfer.getData('text/x-ve-media');
  if (id) {
    const media = E.media.find((m) => m.id === id);
    const lane = e.target.closest && e.target.closest('.ve-lane');
    if (media) addToTimeline(media, lane ? Number(lane.dataset.track) : null, lane ? timeAtX(e.clientX) : null);
    return;
  }
  if (e.dataTransfer && e.dataTransfer.files.length) addFiles(e.dataTransfer.files);
});

$('#veBin').addEventListener('click', (e) => {
  const add = e.target.dataset.add, del = e.target.dataset.del;
  if (add) addToTimeline(E.media.find((m) => m.id === add));
  if (del) {
    const m = E.media.find((x) => x.id === del);
    for (const c of E.clips.filter((x) => x.media === m)) removeClip(c);
    E.media = E.media.filter((x) => x !== m);
    if (m.url.startsWith('blob:')) URL.revokeObjectURL(m.url);
    renderBin();
    changed();
  }
});
$('#veBin').addEventListener('dblclick', (e) => {
  const m = e.target.closest('.ve-media');
  if (m && !e.target.closest('button')) addToTimeline(E.media.find((x) => x.id === m.dataset.id));
});

// ---------- side panel ----------

function chips(sel, list, cur, attr) {
  $(sel).innerHTML = list.map(([v, label]) => `<button data-${attr}="${v}" class="${String(v) === String(cur) ? 'on' : ''}">${label}</button>`).join('');
}

function renderSide() {
  chips('#veShapes', SHAPES.map(([l, v]) => [v, l]), E.shape, 'shape');
  chips('#veQuals', QUALS, E.qual, 'qual');
  $('#veBgs').innerHTML = BGS.map((c) => `<button data-bg="${c}" class="${c === E.bg ? 'on' : ''}" style="background:${c}"></button>`).join('') +
    `<input type="color" id="veBg" value="${E.bg}" title="Any colour">`;
  const { w, h } = outSize();
  $('#veSizeInfo').textContent = `${w} × ${h}, ${FPS} frames per second`;

  const c = selClip(), pic = c && c.media.kind !== 'audio';
  if (E.masking != null && (!pic || c.id !== E.masking)) E.masking = null; // masking ends when another clip is chosen
  // The panel is always there, so choosing a clip never shifts the page under the pointer.
  $('#veClipName').textContent = c ? c.media.name : 'Click a clip on the timeline or in the picture to adjust it.';
  $('#veClipName').classList.toggle('hint', !c);
  if (E.lasso) $('#veClipName').textContent = 'Draw a loop on the picture around what to blur. Esc cancels.';
  if (!c) for (const id of ['#vePicTools', '#veSoundTools', '#veLenRow', '#veTextTools', '#veBlurTools', '#veJoinTools']) $(id).hidden = true;
  $('#veClipInfo').textContent = '';
  if (c) {
    $('#vePicTools').hidden = !pic;
    const text = c.media.kind === 'text', words = text && c.media.item.type === 'text', blur = isBlur(c);
    $('#veModes').hidden = text || blur;
    $('#veCentre').hidden = $('#veMaskRow').hidden = blur;
    $('#veBlurTools').hidden = !blur;
    if (blur) {
      $('#veBlur').value = c.media.strength; $('#veBlur').nextElementSibling.value = c.media.strength;
      const busy = E.follow && E.follow.id === c.id, lost = c.path ? (c.path.ok.match(/0/g) || []).length / c.path.fps : 0;
      $('#veFollow').textContent = c.path ? 'Follow again from this frame' : 'Follow motion from this frame';
      $('#veUnfollow').hidden = !c.path && !busy;
      $('#veFollowInfo').textContent = busy ? `Following… ${Math.round(E.follow.progress * 100)}%`
        : c.followMsg ? c.followMsg
          : c.path ? `Following from ${fmtTime(c.path.from)} to ${fmtTime(c.path.to)}` + (lost >= 0.3 ? `; the target was lost for ${lost.toFixed(1)} s.` : '.') +
            ' If it slips, go to that frame and drag the blur back over the target, or split the blur there and follow again. After moving this clip or the video under it, follow again.'
            : 'It blurs everything on the tracks below it. Go to a frame where it covers what to blur, then follow to make it ride on that as it moves.';
    }
    $('#veTextTools').hidden = !words;
    if (words) {
      const it = c.media.item;
      if (document.activeElement !== $('#veText')) $('#veText').value = it.text;
      $('#veFont').value = it.font;
      chips('#veStyle', [['outline', 'Outline'], ['box', 'Box'], ['plain', 'Plain']], it.style, 'style');
      $('#veColors').innerHTML = COLORS.map((col) => `<button data-color="${col}" class="${col === it.color ? 'on' : ''}" style="background:${col}"></button>`).join('') +
        `<input type="color" id="veColor" value="${it.color}" title="Any colour">`;
    }
    const before = prevOf(c);
    $('#veJoinTools').hidden = !before;
    if (before) {
      chips('#veJoin', JOINS, c.morph || 0, 'join');
      const busy = E.finding === c.id;
      $('#veJoinFind').disabled = !!E.finding;
      $('#veJoinFind').textContent = busy ? 'Looking…' : 'Find the best spot';
      $('#veJoinInfo').textContent = busy ? 'Comparing the end of the clip before with the start of this one…' : c.joinMsg ||
        (c.morph ? 'The end of the clip before is reshaped into the start of this one. The preview shows it as a plain fade; the export has the real morph.'
          : 'Morph reshapes the end of the clip before into the start of this one. Find the best spot moves the cut to where the two look most alike.');
    }
    $('#veCropRow').hidden = !pic || text || blur;
    const cropping = E.cropping === c.id;
    $('#veCrop').textContent = cropping ? 'Done' : 'Crop';
    $('#veCrop').classList.toggle('on', cropping);
    $('#veCropReset').hidden = !isCropped(c);
    const q = cropOf(c);
    $('#veCropInfo').textContent = cropping ? 'Drag the corners or edges on the picture. What is inside the box is kept.'
      : isCropped(c) ? `${Math.round(c.media.w * (1 - q.l - q.r))}×${Math.round(c.media.h * (1 - q.t - q.b))} of ${c.media.w}×${c.media.h}` : '';
    const masking = E.masking === c.id;
    $('#veMask').textContent = masking ? 'Done masking' : 'Mask';
    $('#veMask').classList.toggle('on', masking);
    $('#veMaskReset').hidden = !isMasked(c);
    $('#veMaskInfo').textContent = masking ? 'Size and position are locked. Drag a blue handle inward to hide that side.' : '';
    $('#veScale').disabled = masking;
    if (pic) {
      chips('#veModes', [['fit', 'Fit'], ['fill', 'Fill']], c.mode, 'mode');
      $('#veScale').value = Math.round(c.scale * 100); $('#veScale').nextElementSibling.value = Math.round(c.scale * 100);
    }
    const sound = c.media.kind === 'audio' || (c.media.kind === 'video' && c.media.hasAudio);
    $('#veSoundTools').hidden = !sound;
    if (sound) {
      $('#veVol').value = Math.round(c.volume * 100); $('#veVol').nextElementSibling.value = Math.round(c.volume * 100);
      $('#veMute').classList.toggle('on', c.muted);
      $('#veMute').textContent = c.muted ? 'Muted' : 'Mute';
    }
    $('#veLenRow').hidden = !isStill(c);
    if (document.activeElement !== $('#veLen')) $('#veLen').value = +c.dur.toFixed(2);
    $('#veClipInfo').textContent = `Starts at ${fmtTime(c.start)}, runs ${fmtTime(c.dur)}` + (isStill(c) ? '' : ` (from ${fmtTime(c.in)} of the file)`);
  }

  const none = !E.clips.length;
  $('#veExport').disabled = none || E.exporting;
  $('#veExport').textContent = E.exporting ? `Rendering… ${Math.round(E.progress * 100)}%` : 'Export MP4';
  $('#veBar').parentElement.hidden = !E.exporting;
  $('#veBar').style.width = (E.progress * 100) + '%';
  $('#veResult').hidden = !E.result;
  if (E.result) {
    $('#veSave').href = `${E.result.url}?dl=${encodeURIComponent('video-edit.mp4')}`;
    $('#veSaveInfo').textContent = `${fmtTime(E.result.info.duration)} · ${fmtMB(E.result.size)}`;
  }
  $('#veExportMsg').textContent = E.error || (none ? 'Add something to the timeline first.' : E.result ? '' : `The edit runs ${fmtTime(total())}.`);
  $('#veExportMsg').classList.toggle('error', !!E.error);
}

$('#veShapes').addEventListener('click', (e) => { if (e.target.dataset.shape) { E.shape = Number(e.target.dataset.shape); sizeCanvas(); changed(); } });
$('#veQuals').addEventListener('click', (e) => { if (e.target.dataset.qual) { E.qual = Number(e.target.dataset.qual); sizeCanvas(); changed(); } });
$('#veBgs').addEventListener('click', (e) => { if (e.target.dataset.bg) { E.bg = e.target.dataset.bg; changed(); } });
$('#veBgs').addEventListener('input', (e) => { if (e.target.id === 'veBg') { E.bg = e.target.value; E.result = null; } });
$('#veModes').addEventListener('click', (e) => { const c = selClip(); if (c && e.target.dataset.mode) { c.mode = e.target.dataset.mode; changed(); } });
$('#veScale').addEventListener('input', (e) => { const c = selClip(); if (c) { c.scale = e.target.value / 100; e.target.nextElementSibling.value = e.target.value; E.result = null; } });
$('#veVol').addEventListener('input', (e) => { const c = selClip(); if (c) { c.volume = e.target.value / 100; e.target.nextElementSibling.value = e.target.value; E.result = null; } });
$('#veMute').onclick = () => { const c = selClip(); if (c) { c.muted = !c.muted; changed(); } };
$('#veCrop').onclick = () => {
  const c = selClip();
  if (!c) return;
  if (E.cropping === c.id) { E.cropping = null; cropLayer.hidden = true; return changed(); }
  E.masking = null;
  setPlaying(false);
  if (!activeAt(c, E.t)) E.t = c.start + Math.min(0.05, c.dur / 2); // the clip has to be on screen to be cropped
  E.cropping = c.id;
  renderSide();
};
$('#veCropReset').onclick = () => { const c = selClip(); if (c) { c.crop = null; changed(); } };
$('#veMask').onclick = () => {
  const c = selClip();
  if (!c) return;
  if (E.masking === c.id) { E.masking = null; return renderSide(); }
  setPlaying(false);
  E.cropping = null; cropLayer.hidden = true;
  if (!activeAt(c, E.t)) E.t = c.start + Math.min(0.05, c.dur / 2); // the clip has to be on screen to be masked
  E.masking = c.id;
  renderSide();
};
$('#veMaskReset').onclick = () => { const c = selClip(); if (c) { c.mask = null; changed(); } };
$('#veBlur').addEventListener('input', (e) => { const c = selClip(); if (c && isBlur(c)) { c.media.strength = Number(e.target.value); c.media.sent = null; e.target.nextElementSibling.value = e.target.value; E.result = null; } });
$('#veFollow').onclick = () => { const c = selClip(); if (c && isBlur(c)) followBlur(c); };
$('#veUnfollow').onclick = () => {
  const c = selClip();
  if (!c || !isBlur(c)) return;
  if (E.follow && E.follow.id === c.id) E.follow = null;
  Object.assign(c, { ...blurPos(c, clamp(E.t, c.start, endOf(c))), path: null, followMsg: '' }); // stays where it is on this frame
  changed();
};
$('#veAddBlur').onclick = () => setLasso(!E.lasso);
$('#veJoin').addEventListener('click', (e) => { const c = selClip(); if (c && e.target.dataset.join != null) { c.morph = Number(e.target.dataset.join) || 0; c.joinMsg = ''; changed(); } });
// Moves the cut between the clip before and this one to where the two look most alike: the end of the
// first is trimmed back, the start of this one forward, and what follows on the track closes up.
$('#veJoinFind').onclick = async () => {
  const b = selClip(), a = b && prevOf(b);
  if (!a || E.finding) return;
  const range = (c) => ({ media: c.media.id, from: c.in, to: c.in + c.dur });
  E.finding = b.id;
  renderSide();
  try {
    const r = await runJob('/api/joinfind', { a: range(a), b: range(b) });
    if (E.clips.includes(a) && E.clips.includes(b) && prevOf(b) === a) {
      const cutA = clamp(a.in + a.dur - r.aEnd, 0, a.dur - MIN_DUR), cutB = clamp(r.bStart - b.in, 0, b.dur - MIN_DUR), was = endOf(b);
      a.dur -= cutA;
      if (b.media.kind !== 'image') b.in += cutB;
      b.dur -= cutB;
      b.start = endOf(a);
      for (const o of onTrack(b.track, b)) if (o.start >= was - 0.02) o.start -= was - endOf(b);
      E.t = b.start;
      const gone = cutA + cutB;
      b.joinMsg = (gone < 0.02 ? 'The cut was already at the best spot' : `Cut moved: ${cutA.toFixed(2)} s off the end of the clip before, ${cutB.toFixed(2)} s off the start of this one`) +
        (r.seam <= r.step * 1.5 ? ' — a close match, even a straight cut should pass.' : r.seam <= r.step * 4 ? ' — a fair match; a short Morph will hide the seam.' : ' — the closest there is, but the two differ a lot. A longer Morph will help.');
    }
  } catch (e) {
    b.joinMsg = 'Could not look for a spot: ' + e.message;
  }
  E.finding = null;
  changed();
};
$('#veCentre').onclick = () => { const c = selClip(); if (c) { c.x = c.y = 0.5; c.scale = 1; changed(); } };
$('#veLen').addEventListener('change', (e) => {
  const c = selClip();
  if (!c || !isStill(c)) return;
  const after = onTrack(c.track, c).find((o) => o.start >= c.start);
  c.dur = clamp(Number(e.target.value) || IMG_LEN, MIN_DUR, after ? Math.max(MIN_DUR, after.start - c.start) : 600);
  changed();
});

// Editing the selected caption.
const editText = (fn) => {
  const c = selClip();
  if (!c || c.media.kind !== 'text') return;
  fn(c.media.item);
  paintText(c.media);
  E.result = null;
  renderTl();
};
$('#veText').addEventListener('input', (e) => editText((it) => { it.text = e.target.value; }));
$('#veFont').addEventListener('change', (e) => editText((it) => { it.font = e.target.value; }));
$('#veStyle').addEventListener('click', (e) => { if (e.target.dataset.style) { editText((it) => { it.style = e.target.dataset.style; }); renderSide(); } });
$('#veColors').addEventListener('click', (e) => { if (e.target.dataset.color) { editText((it) => { it.color = e.target.dataset.color; }); renderSide(); } });
$('#veColors').addEventListener('input', (e) => { if (e.target.id === 'veColor') editText((it) => { it.color = e.target.value; }); });

$('#veAddText').onclick = () => {
  addText({ type: 'text', text: 'YOUR CAPTION', font: 'impact', color: '#ffffff', style: 'outline' }, 1, 0.86);
  $('#veText').focus();
  $('#veText').select();
};
$('#veStickerPick').innerHTML = STICKERS.map((s) => `<button data-s="${s}">${s}</button>`).join('') +
  Object.keys(DRAWN).map((n) => `<button data-d="${n}" title="${n}"><img src="${drawnUrl(n)}" alt="${n}" draggable="false"></button>`).join('');
$('#veAddSticker').onclick = () => {
  $('#veStickerPick').hidden = !$('#veStickerPick').hidden;
  $('#veAddSticker').classList.toggle('on', !$('#veStickerPick').hidden);
};
$('#veStickerPick').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.dataset.d) addDrawn(b.dataset.d);
  else addText({ type: 'emoji', text: b.dataset.s }, 2, 0.5);
});

// ---------- filters ----------

const fxOn = () => {
  const s = E.fx;
  return !!(s.real || (s.look !== 'none' && s.strength > 0) || s.bright || s.contrast || s.sat || s.warm || Object.values(s.fx).some(Boolean));
};
const fxSettings = () => ({ ...E.fx, lens: null, fx: { ...E.fx.fx, frame: false } });
// The natural fix is sized from measurements of one frame: the one on screen when it is first needed.
const fxMeta = () => ({ seed: 97, date: E.fxDate, faces: null,
  get stats() { return E.fxStats || (E.fxStats = PhotoFX.analyse(comp)); } });

function renderFx() {
  const st = E.fx;
  for (const [id, key] of FX_SLIDERS) {
    const el = $(id), v = Math.round(st[key] * 100);
    el.value = v;
    el.nextElementSibling.textContent = key === 'strength' || v <= 0 ? v : '+' + v;
  }
  $('#vxStrength').disabled = st.look === 'none';
  $('#vxReal').classList.toggle('on', st.real);
  for (const [id, key] of [['#vxRealAmt', 'realAmt'], ['#vxRealAm', 'realAm']]) {
    const el = $(id);
    el.value = Math.round(st[key] * 100);
    el.disabled = !st.real;
    el.nextElementSibling.textContent = el.value;
  }
  for (const b of document.querySelectorAll('#vxLooks button')) b.classList.toggle('on', b.dataset.look === st.look);
  for (const b of document.querySelectorAll('#vxFx button')) b.classList.toggle('on', !!st.fx[b.dataset.fx]);
  const names = [];
  if (st.real) names.push('Natural fix');
  if (st.look !== 'none' && st.strength > 0) names.push(PhotoFX.LOOKS.find((l) => l.id === st.look).name);
  for (const [id, name] of FX_EFFECTS) if (st.fx[id]) names.push(name);
  if (st.bright || st.contrast || st.sat || st.warm) names.push('Adjusted');
  $('#vxSummary').textContent = names.length ? names.join(' · ') : 'Off';
  $('#vxReset').disabled = !fxOn();
}
const fxEdit = (fn) => { fn(E.fx); fxShown = null; E.result = null; renderFx(); renderSide(); };

// The little look previews are made from the picture on screen, without any filter on it.
function paintLooks() {
  if (!$('#vxPanel').open || !comp.width) return;
  const side = Math.min(comp.width, comp.height), thumb = document.createElement('canvas');
  thumb.width = thumb.height = 112;
  thumb.getContext('2d').drawImage(comp, (comp.width - side) / 2, (comp.height - side) / 2, side, side, 0, 0, 112, 112);
  document.querySelectorAll('#vxLooks canvas').forEach((el, i) => {
    const r = PhotoFX.render(thumb, 112, 112, { ...PhotoFX.defaults(), look: PhotoFX.LOOKS[i].id }, { seed: 97 });
    el.width = el.height = 112;
    el.getContext('2d').drawImage(r, 0, 0);
  });
}

$('#vxLooks').innerHTML = PhotoFX.LOOKS.map((l) => `<button class="pf-look" data-look="${l.id}"><canvas width="112" height="112"></canvas><span>${esc(l.name)}</span></button>`).join('');
$('#vxFx').innerHTML = FX_EFFECTS.map(([id, name, tip]) => `<button data-fx="${id}" title="${esc(tip)}">${name}</button>`).join('');
$('#vxLooks').addEventListener('click', (e) => { const b = e.target.closest('[data-look]'); if (b) fxEdit((st) => { st.look = b.dataset.look; }); });
$('#vxFx').addEventListener('click', (e) => { const id = e.target.dataset.fx; if (id) fxEdit((st) => { st.fx[id] = !st.fx[id]; }); });
for (const [id, key] of FX_SLIDERS) {
  $(id).addEventListener('input', (e) => fxEdit((st) => { st[key] = Number(e.target.value) / 100; }));
  $(id).addEventListener('dblclick', () => fxEdit((st) => { st[key] = key === 'strength' ? 1 : 0; }));
}
$('#vxReal').onclick = () => { E.fxStats = null; fxEdit((st) => { st.real = !st.real; }); };
$('#vxRealAmt').addEventListener('input', (e) => fxEdit((st) => { st.realAmt = Number(e.target.value) / 100; }));
$('#vxRealAm').addEventListener('input', (e) => fxEdit((st) => { st.realAm = Number(e.target.value) / 100; }));
$('#vxReset').onclick = () => fxEdit((st) => Object.assign(st, PhotoFX.defaults()));
{
  const el = $('#vxCompare'), set = (on) => { E.comparing = on; };
  el.addEventListener('pointerdown', (e) => { try { el.setPointerCapture(e.pointerId); } catch { /* a pointer that is already gone */ } set(true); });
  for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture']) el.addEventListener(ev, () => set(false));
}
$('#vxPanel').addEventListener('toggle', () => {
  // The previews need the unfiltered picture, which is only on the spare canvas while filters are held off.
  E.comparing = true;
  requestAnimationFrame(() => requestAnimationFrame(() => { paintLooks(); E.comparing = false; }));
});

async function sendPicture(cvs, url, what) {
  const blob = await new Promise((res) => cvs.toBlob(res, 'image/png'));
  const r = await fetch(url, { method: 'POST', body: blob });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `Could not send ${what} to the server`);
  return j;
}

// The filter settings as the recipe the server applies to every frame.
async function buildFx() {
  if (!fxOn()) return null;
  const { w, h } = outSize(), k = Math.min(1, 1280 / Math.max(w, h));
  const rec = PhotoFX.videoRecipe(fxSettings(), Math.max(2, Math.round(w * k)), Math.max(2, Math.round(h * k)), fxMeta());
  const out = {};
  for (const key of ['tilt', 'soft', 'shift', 'glow', 'noise', 'grain']) if (rec[key] != null) out[key] = rec[key];
  for (const key of ['clut', 'screen', 'top']) if (rec[key]) out[key] = (await sendPicture(rec[key], '/api/overlay', 'the filter')).overlay;
  return out;
}

// ---------- transport + keys ----------

$('#vePlay').onclick = () => setPlaying(!E.playing);
$('#veSplit').onclick = splitAtPlayhead;
$('#veDelete').onclick = () => { const c = selClip(); if (c) { removeClip(c); changed(); } };
$('#veClose').onclick = () => { const c = selClip(); pack(c ? c.track : vTracks()[0].id); changed(); };
$('#veZoom').addEventListener('input', (e) => { E.pps = Number(e.target.value); renderTl(); });
$('#veAddV').onclick = () => { E.tracks.splice(vTracks().length, 0, { id: E.nextTrack++, kind: 'v' }); renderTl(); };
$('#veAddA').onclick = () => { E.tracks.push({ id: E.nextTrack++, kind: 'a' }); renderTl(); };
for (const id of ['#veFile', '#veAdd']) $(id).addEventListener('change', (e) => { addFiles(e.target.files); e.target.value = ''; });

document.addEventListener('keydown', (e) => {
  if (!isTab() || $('#veWork').hidden || /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)) return;
  if (E.lasso && e.key === 'Escape') return setLasso(false);
  if (e.code === 'Space') { e.preventDefault(); setPlaying(!E.playing); }
  else if (e.key === 'Delete' || e.key === 'Backspace') { const c = selClip(); if (c) { e.preventDefault(); removeClip(c); changed(); } }
  else if (e.key === 's' || e.key === 'S') splitAtPlayhead();
  else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') { e.preventDefault(); setPlaying(false); seek(E.t + (e.key === 'ArrowLeft' ? -1 : 1) * (e.shiftKey ? 1 : 1 / FPS)); }
});
window.addEventListener('resize', () => { if (isTab() && !$('#veWork').hidden) renderTl(); });

// ---------- export ----------

async function project() {
  const { w, h } = outSize();
  // Captions go to the server as pictures; one that has not changed since last time is not sent again.
  for (const c of E.clips) {
    const m = c.media;
    if (m.kind === 'blur' && !m.id) m.id = (await sendPicture(m.img, '/api/media?name=blur.png', 'a blur')).id; // the outline of a blur, filled in
    if (m.kind !== 'text') continue;
    const key = JSON.stringify(m.item);
    if (m.sent !== key || !m.id) { m.id = (await sendPicture(m.img, '/api/media?name=caption.png', 'a caption')).id; m.sent = key; }
  }
  // A blur goes as the place it starts in, how strong it is, and (when it follows something) where it is at even steps through the clip.
  const blurOf = (c) => {
    const p = blurPos(c, c.start), o = { box: { ...boxOf(c), x: p.x, y: p.y }, blur: Lasso.frac(c.media.strength), in: 0 };
    if (c.path) {
      const n = clamp(Math.ceil(c.dur * 15) + 1, 2, 200), dt = c.dur / (n - 1);
      o.path = { dt, pts: Array.from({ length: n }, (_, i) => { const q = blurPos(c, c.start + i * dt); return [+q.x.toFixed(5), +q.y.toFixed(5)]; }) };
    }
    return o;
  };
  return { w, h, fps: FPS, bg: E.bg, fx: await buildFx(), clips: E.clips.map((c) => ({ media: c.media.id, start: c.start, in: c.in, dur: c.dur, layer: layerOf(c),
    volume: c.volume, muted: c.muted, morph: joinOf(c) ? c.morph : undefined, box: c.media.kind === 'audio' ? undefined : boxOf(c), crop: isCropped(c) ? c.crop : undefined, mask: isMasked(c) ? c.mask : undefined,
    ...(isBlur(c) ? blurOf(c) : null) })) };
}

$('#veExport').onclick = async () => {
  if (E.exporting || !E.clips.length) return;
  setPlaying(false);
  E.exporting = true; E.progress = 0; E.result = null; E.error = '';
  renderSide();
  try {
    const result = await runJob('/api/edit/render', await project(), (j) => { E.progress = j.progress; renderSide(); });
    E.result = result;
  } catch (e) {
    E.error = 'Export failed: ' + e.message;
  }
  E.exporting = false;
  renderSide();
};

// Carries the finished edit over to the GIFs tab, where it opens like any other video.
$('#veSend').onclick = () => {
  if (!E.result) return;
  const r = E.result;
  setTab('gif');
  resetToDrop();
  openVideo({ id: r.id, name: r.name, info: r.info, encoders: r.encoders, playUrl: r.playUrl }, { size: r.size, lastModified: Date.now(), name: r.name });
};

sizeCanvas();
renderFx();
renderBin();
renderTl();
renderSide();
requestAnimationFrame(loop);
})();
