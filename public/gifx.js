'use strict';
// Filters in the GIF maker: the looks, effects and natural fix from the Photo filters tab, on video.
// The frame on screen is drawn through the photo renderer itself, so the preview is the real thing.
// For the GIF, the settings are turned into a recipe (PhotoFX.videoRecipe) that the server applies to
// every frame. The face work and the lenses are photo-only: faces move in a video.
// This file shares app.js's globals (S, vid, $, clamp, esc, closePreview).

const GX = { stats: null, date: Date.now(), src: document.createElement('canvas'), key: '', rev: 0, comparing: false, thumbTimer: 0 };
S.fx = PhotoFX.defaults();

const GX_SLIDERS = [['#gxStrength', 'strength'], ['#gxBright', 'bright'], ['#gxContrast', 'contrast'], ['#gxSat', 'sat'], ['#gxWarm', 'warm']];
const GX_EFFECTS = PhotoFX.EFFECTS.filter((e) => e[0] !== 'frame'); // a border would change the GIF's shape

const gxOn = () => {
  const s = S.fx;
  return !!(s.real || (s.look !== 'none' && s.strength > 0) || s.bright || s.contrast || s.sat || s.warm || Object.values(s.fx).some(Boolean));
};
const gxCrop = () => S.crop || { x: 0, y: 0, w: S.info.width, h: S.info.height };
const gxSettings = () => ({ ...S.fx, lens: null, fx: { ...S.fx.fx, frame: false } });

// Draws the part of the frame on screen that will be in the GIF, no larger than `max` on its long side.
function gxGrab(cv, max) {
  const c = gxCrop(), k = Math.min(1, max / Math.max(c.w, c.h));
  const w = Math.max(2, Math.round(c.w * k)), h = Math.max(2, Math.round(c.h * k));
  if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
  const fx = vid.videoWidth / S.info.width, fy = vid.videoHeight / S.info.height; // the player may be showing a smaller copy
  cv.getContext('2d', { willReadFrequently: true }).drawImage(vid, c.x * fx, c.y * fy, c.w * fx, c.h * fy, 0, 0, w, h);
  return cv;
}
// The natural fix is sized from measurements of one frame: the one on screen when it is first needed.
const gxMeta = () => ({ seed: 97, date: GX.date, faces: null,
  get stats() { return GX.stats || (GX.stats = PhotoFX.analyse(gxGrab(document.createElement('canvas'), 640))); } });

// ---------- live preview ----------

function gxPaint() {
  const cv = $('#fxCanvas');
  if (!S.info || !gxOn() || GX.comparing || vid.readyState < 2 || !vid.videoWidth) { cv.hidden = true; return; }
  let r;
  try {
    const src = gxGrab(GX.src, 720);
    r = PhotoFX.render(src, src.width, src.height, gxSettings(), gxMeta());
  } catch { cv.hidden = true; return; }
  if (cv.width !== r.width || cv.height !== r.height) { cv.width = r.width; cv.height = r.height; }
  cv.getContext('2d').drawImage(r, 0, 0);
  const c = gxCrop(), W = S.info.width, H = S.info.height;
  Object.assign(cv.style, { left: (c.x / W * 100) + '%', top: (c.y / H * 100) + '%', width: (c.w / W * 100) + '%', height: (c.h / H * 100) + '%' });
  cv.hidden = false;
}

// Called on every screen refresh by app.js; repaints only when the frame, the crop or the settings changed,
// and says whether it did (a lasso blur is made from this picture, so it has to be redone too).
function fxTick(t) {
  const c = S.crop, key = [t, c ? [c.x, c.y, c.w, c.h] : 0, GX.rev, GX.comparing, vid.readyState >= 2].join();
  if (key === GX.key) return false;
  GX.key = key;
  gxPaint();
  return true;
}

// ---------- the recipe for the server ----------

async function gxSend(cv) {
  const blob = await new Promise((res) => cv.toBlob(res, 'image/png'));
  const r = await fetch('/api/overlay', { method: 'POST', body: blob });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || 'Could not send the filter to the server');
  return j.overlay;
}

async function buildFx() {
  if (!S.info || !gxOn()) return null;
  const c = gxCrop(), k = Math.min(1, 1280 / Math.max(c.w, c.h));
  const rec = PhotoFX.videoRecipe(gxSettings(), Math.max(2, Math.round(c.w * k)), Math.max(2, Math.round(c.h * k)), gxMeta());
  const out = {};
  for (const key of ['tilt', 'soft', 'shift', 'glow', 'noise', 'grain']) if (rec[key] != null) out[key] = rec[key];
  for (const key of ['clut', 'screen', 'top']) if (rec[key]) out[key] = await gxSend(rec[key]);
  return out;
}

// ---------- the panel ----------

// The little look previews are made from the frame on screen.
function gxPaintLooks() {
  if (!$('#fxPanel').open || !S.info || vid.readyState < 2 || !vid.videoWidth) return;
  const frame = gxGrab(document.createElement('canvas'), 240), side = Math.min(frame.width, frame.height);
  const thumb = document.createElement('canvas');
  thumb.width = thumb.height = 112;
  thumb.getContext('2d').drawImage(frame, (frame.width - side) / 2, (frame.height - side) / 2, side, side, 0, 0, 112, 112);
  document.querySelectorAll('#gxLooks canvas').forEach((cv, i) => {
    const r = PhotoFX.render(thumb, 112, 112, { ...PhotoFX.defaults(), look: PhotoFX.LOOKS[i].id }, { seed: 97 });
    cv.width = cv.height = 112;
    cv.getContext('2d').drawImage(r, 0, 0);
  });
}
const gxLooksSoon = () => { clearTimeout(GX.thumbTimer); GX.thumbTimer = setTimeout(gxPaintLooks, 250); };

function gxRender() {
  const st = S.fx;
  for (const [id, key] of GX_SLIDERS) {
    const el = $(id), v = Math.round(st[key] * 100);
    el.value = v;
    el.nextElementSibling.textContent = key === 'strength' || v <= 0 ? v : '+' + v;
  }
  $('#gxStrength').disabled = st.look === 'none';
  $('#gxReal').classList.toggle('on', st.real);
  $('#gxMeasure').hidden = !st.real;
  for (const [id, key] of [['#gxRealAmt', 'realAmt'], ['#gxRealAm', 'realAm']]) {
    const el = $(id);
    el.value = Math.round(st[key] * 100);
    el.disabled = !st.real;
    el.nextElementSibling.textContent = el.value;
  }
  for (const b of document.querySelectorAll('#gxLooks button')) b.classList.toggle('on', b.dataset.look === st.look);
  for (const b of document.querySelectorAll('#gxFx button')) b.classList.toggle('on', !!st.fx[b.dataset.fx]);
  const names = [];
  if (st.real) names.push('Natural fix');
  if (st.look !== 'none' && st.strength > 0) names.push(PhotoFX.LOOKS.find((l) => l.id === st.look).name);
  for (const [id, name] of GX_EFFECTS) if (st.fx[id]) names.push(name);
  if (st.bright || st.contrast || st.sat || st.warm) names.push('Adjusted');
  $('#gxSummary').textContent = names.length ? names.join(' · ') : 'Off';
  $('#gxResetAll').disabled = !gxOn();
  let info = 'Filters go on the video, under captions and stickers, and show on the player as you set them.';
  if (st.real) info += ' Natural fix here eases colour and contrast, softens edges and adds sensor grain' + (st.realAm > 0 ? ', plus the snapshot feel (uneven light, exposure a little off, a slight tilt)' : '') + '. Its face corrections are for photos only.';
  if (st.real || st.fx.grain) info += ' Grain changes on every frame, which makes a GIF bigger, so the picture may come out smaller for the same file size.';
  $('#gxInfo').textContent = info;
}

function gxChanged() {
  GX.rev++;
  gxRender();
  closePreview(); // a loop preview that is open no longer shows these settings
}
const gxEdit = (fn) => { if (S.info) { fn(S.fx); gxChanged(); } };

// Called by app.js when a video is opened.
function fxReset(file) {
  S.fx = PhotoFX.defaults();
  GX.stats = null;
  GX.date = (file && file.lastModified) || Date.now();
  GX.rev++;
  $('#fxCanvas').hidden = true;
  gxRender();
}

$('#gxLooks').innerHTML = PhotoFX.LOOKS.map((l) => `<button class="pf-look" data-look="${l.id}"><canvas width="112" height="112"></canvas><span>${esc(l.name)}</span></button>`).join('');
$('#gxFx').innerHTML = GX_EFFECTS.map(([id, name, tip]) => `<button data-fx="${id}" title="${esc(tip)}">${name}</button>`).join('');
$('#gxLooks').addEventListener('click', (e) => {
  const b = e.target.closest('[data-look]');
  if (b) gxEdit((st) => { st.look = b.dataset.look; });
});
$('#gxFx').addEventListener('click', (e) => {
  const id = e.target.dataset.fx;
  if (id) gxEdit((st) => { st.fx[id] = !st.fx[id]; });
});
for (const [id, key] of GX_SLIDERS) {
  $(id).addEventListener('input', (e) => gxEdit((st) => { st[key] = Number(e.target.value) / 100; }));
  $(id).addEventListener('dblclick', () => gxEdit((st) => { st[key] = key === 'strength' ? 1 : 0; }));
}
$('#gxReal').onclick = () => gxEdit((st) => { st.real = !st.real; });
$('#gxRealAmt').addEventListener('input', (e) => gxEdit((st) => { st.realAmt = Number(e.target.value) / 100; }));
$('#gxRealAm').addEventListener('input', (e) => gxEdit((st) => { st.realAm = Number(e.target.value) / 100; }));
$('#gxMeasure').onclick = () => { GX.stats = null; gxChanged(); };
$('#gxResetAll').onclick = () => gxEdit((st) => Object.assign(st, PhotoFX.defaults()));
{
  const el = $('#gxCompare'), set = (on) => { GX.comparing = on; };
  el.addEventListener('pointerdown', (e) => { el.setPointerCapture(e.pointerId); set(true); });
  for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture']) el.addEventListener(ev, () => set(false));
}
$('#fxPanel').addEventListener('toggle', gxPaintLooks);
vid.addEventListener('seeked', () => { if (vid.paused) gxLooksSoon(); });
vid.addEventListener('loadeddata', gxLooksSoon);
gxRender();
