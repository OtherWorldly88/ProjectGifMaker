'use strict';
// Photos to GIF: the GIFs tab's way in for still photos. The photos are put in order and animated here,
// as a slideshow or as a checkerboard whose squares appear and disappear, with the preview drawn in the
// browser. The animation is a list of steps: each is one finished picture (a photo, or some squares of
// one over the background) that is held, then dissolved into the next; the last dissolves back into the
// first so the GIF loops. To carry on, one picture per step goes to the server, which makes the working
// clip that the rest of the GIFs tab opens like any video.
// This file shares app.js's globals ($, clamp, esc, fmtTime, api, runJob, openVideo, resetToDrop, setSelection, S).

(() => {
const FPS = 30, MAX_SECONDS = 60, MAX_STEPS = 300, MAX_PHOTOS = 300, MAX_GRID = 16;
const SHAPES = [['Original', 0], ['1:1', 1], ['4:3', 4 / 3], ['16:9', 16 / 9], ['4:5', 0.8], ['9:16', 9 / 16]];
const SIZES = [480, 720, 1080];

const Q = {
  photos: [], nextId: 1,
  shape: 0, size: 720, fit: 'fill', bg: '#000000',
  style: 'slides', times: { slides: { hold: 1, fade: 0.5 }, checker: { hold: 0.6, fade: 0.4 } },
  cols: 4, rows: 4, rowsAuto: true, count: 4, order: 'random', seed: 1, stay: false, swap: 'round', gap: 0, ghost: 0,
  custom: [], customGrid: '', sel: 0, // the steps picked by hand: { cells, photo } where photo is a photo's id, or 0 to take them in turn
  playing: true, t: 0, busy: false, building: false, progress: 0, error: '',
};
let ST = []; // the steps as they play: { cells: null for the whole photo or a list of square numbers, photo: index }
let dirty = true;

const cvs = $('#sqCanvas'), ctx = cvs.getContext('2d');
const isOpen = () => document.body.dataset.tab === 'gif' && !$('#seq').hidden;
const isChecker = () => Q.style === 'checker';
const isCustom = () => isChecker() && Q.order === 'custom';
const picking = () => isCustom() && !Q.playing;
const even = (n) => Math.max(16, Math.round(n / 2) * 2);
const makeCanvas = (w, h) => Object.assign(document.createElement('canvas'), { width: w, height: h });

// ---------- the steps ----------

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// The steps the app works out itself. A round shows every square of the grid once.
function autoSteps(order = Q.order) {
  const n = Q.photos.length, cells = Q.cols * Q.rows;
  const all = Array.from({ length: cells }, (_, i) => i);
  let round;
  if (order === 'checker' && cells > 1) {
    round = () => [0, 1].map((odd) => all.filter((i) => (i % Q.cols + Math.floor(i / Q.cols)) % 2 === odd));
  } else {
    const k = clamp(Q.count, 1, cells), rand = rng(Q.seed);
    round = () => {
      const list = all.slice();
      if (order !== 'rows') {
        for (let i = list.length - 1; i > 0; i--) {
          const j = Math.floor(rand() * (i + 1));
          [list[i], list[j]] = [list[j], list[i]];
        }
      }
      const out = [];
      for (let i = 0; i < cells; i += k) out.push(list.slice(i, i + k));
      return out;
    };
  }
  const first = round(), per = first.length;
  const byRound = Q.swap === 'round';
  const rounds = byRound ? n : Math.ceil(Math.max(per, n) / per);
  const out = [];
  for (let r = 0; r < rounds; r++) {
    let shown = [];
    for (let set of r ? round() : first) {
      if (Q.stay) set = shown = shown.concat(set);
      out.push({ cells: set, photo: byRound ? r : out.length % n });
    }
  }
  return out;
}

function buildSteps() {
  const n = Q.photos.length;
  if (!n) return [];
  if (!isChecker()) return Q.photos.map((_, i) => ({ cells: null, photo: i }));
  if (Q.order !== 'custom') return autoSteps();
  return Q.custom.map((s, i) => {
    const at = s.photo ? Q.photos.findIndex((p) => p.id === s.photo) : -1;
    return { cells: s.cells, photo: at < 0 ? i % n : at };
  });
}

// Picking by hand starts from the random order, so there is something to change rather than a blank.
function seedCustom() {
  Q.custom = autoSteps('random').map((s) => ({ cells: s.cells.slice(), photo: Q.photos[s.photo].id }));
  Q.customGrid = `${Q.cols}x${Q.rows}`;
  Q.sel = 0;
}

// Times in whole frames, exactly as the server will lay them out.
function timing() {
  const n = ST.length, t = Q.times[Q.style];
  let holdF = Math.round(t.hold * FPS), fadeF = Math.round(t.fade * FPS);
  if (n <= 1) { fadeF = 0; holdF = Math.max(holdF, FPS); }
  const per = holdF + fadeF;
  return { holdF, fadeF, per, frames: n * per, total: n * per / FPS };
}

function problem() {
  const { per, total } = timing();
  if (!ST.length) return isCustom() ? 'Add a step to get started.' : '';
  if (ST.length > MAX_STEPS) return `That is ${ST.length} steps, and ${MAX_STEPS} is the most. Show more squares at a time or use a smaller grid.`;
  if (per < 1) return 'Give each step some time on screen or a fade.';
  if (total > MAX_SECONDS + 0.01) return `This would run for ${total.toFixed(1)} seconds, and GIFs here can be ${MAX_SECONDS} at most. Use shorter times or fewer steps.`;
  return '';
}

// ---------- drawing ----------

function dims() {
  const p = Q.photos[0];
  const ar = clamp(Q.shape || (p ? p.w / p.h : 1), 1 / 3, 3);
  return ar >= 1 ? { W: Q.size, H: even(Q.size / ar) } : { W: even(Q.size * ar), H: Q.size };
}

// One finished picture of the animation. `small` draws from the thumbnails, for the little step pictures.
function drawKey(x, W, H, step, ghost = Q.ghost / 100, small = false) {
  x.globalAlpha = 1;
  x.fillStyle = Q.bg;
  x.fillRect(0, 0, W, H);
  const p = Q.photos[step.photo];
  if (!p) return;
  const s = Q.fit === 'fill' ? Math.max(W / p.w, H / p.h) : Math.min(W / p.w, H / p.h);
  const dw = p.w * s, dh = p.h * s;
  const put = () => x.drawImage(small ? p.thumb : p.bmp, (W - dw) / 2, (H - dh) / 2, dw, dh);
  x.imageSmoothingQuality = 'high';
  if (!step.cells) return put();
  if (ghost > 0) {
    x.globalAlpha = ghost;
    put();
    x.globalAlpha = 1;
  }
  if (!step.cells.length) return;
  const g = Math.round(Q.gap / 1000 * Math.min(W, H)), g0 = g >> 1, g1 = g - g0;
  x.save();
  x.beginPath();
  for (const i of step.cells) {
    const c = i % Q.cols, r = Math.floor(i / Q.cols);
    const x0 = Math.round(c * W / Q.cols) + g0, x1 = Math.round((c + 1) * W / Q.cols) - g1;
    const y0 = Math.round(r * H / Q.rows) + g0, y1 = Math.round((r + 1) * H / Q.rows) - g1;
    if (x1 > x0 && y1 > y0) x.rect(x0, y0, x1 - x0, y1 - y0);
  }
  x.clip();
  put();
  x.restore();
}

// The pictures either side of the playhead are kept ready; a dissolve needs both whole.
const keys = new Map();
function keyFor(i, W, H) {
  let c = keys.get(i);
  if (!c) {
    if (keys.size >= 3) {
      const old = keys.keys().next().value;
      c = keys.get(old);
      keys.delete(old);
    } else c = makeCanvas(W, H);
    if (c.width !== W || c.height !== H) { c.width = W; c.height = H; }
    drawKey(c.getContext('2d'), W, H, ST[i]);
    keys.set(i, c);
  }
  return c;
}

function paint() {
  const { W, H } = dims();
  if (cvs.width !== W || cvs.height !== H) { cvs.width = W; cvs.height = H; }
  const n = ST.length;
  ctx.globalAlpha = 1;
  if (picking()) {
    // Choosing squares: the hidden ones stay faintly visible so there is something to aim at.
    drawKey(ctx, W, H, ST[Q.sel] || { cells: [], photo: 0 }, Math.max(0.3, Q.ghost / 100));
    ctx.strokeStyle = '#ffffff90';
    ctx.lineWidth = Math.max(1, Math.round(W / 500));
    ctx.beginPath();
    for (let c = 1; c < Q.cols; c++) { const v = Math.round(c * W / Q.cols); ctx.moveTo(v, 0); ctx.lineTo(v, H); }
    for (let r = 1; r < Q.rows; r++) { const v = Math.round(r * H / Q.rows); ctx.moveTo(0, v); ctx.lineTo(W, v); }
    ctx.stroke();
    $('#sqClock').textContent = n ? `Step ${Q.sel + 1} of ${n}` : '';
    return;
  }
  if (!n) {
    ctx.fillStyle = Q.bg;
    ctx.fillRect(0, 0, W, H);
    $('#sqClock').textContent = '';
    return;
  }
  const { holdF, fadeF, per, frames, total } = timing();
  if (per < 1) { ctx.drawImage(keyFor(0, W, H), 0, 0); return; }
  const f = Math.floor(Q.t * FPS) % frames, k = Math.floor(f / per), j = f - k * per;
  ctx.drawImage(keyFor(k, W, H), 0, 0);
  if (j >= holdF && n > 1) {
    ctx.globalAlpha = (j - holdF + 1) / (holdF ? fadeF + 1 : fadeF);
    ctx.drawImage(keyFor((k + 1) % n, W, H), 0, 0);
    ctx.globalAlpha = 1;
  }
  $('#sqClock').textContent = `${fmtTime(f / FPS)} / ${fmtTime(total)}`;
}

let last = 0;
function loop(now) {
  requestAnimationFrame(loop);
  const dt = Math.min(0.1, (now - last) / 1000);
  last = now;
  if (!isOpen() || !Q.photos.length) return;
  if (Q.playing && !Q.building) { Q.t += dt; dirty = true; }
  if (dirty) { dirty = false; paint(); }
}

// ---------- the panels ----------

function chips(sel, attr, value) {
  for (const b of document.querySelectorAll(`${sel} button`)) b.classList.toggle('on', b.dataset[attr] === String(value));
}

function setNum(sel, v) {
  const el = $(sel);
  if (document.activeElement !== el) el.value = String(+v.toFixed(2));
}

function render() {
  const n = Q.photos.length, { W, H } = dims(), checker = isChecker(), custom = isCustom(), cells = Q.cols * Q.rows;
  $('#seq').classList.toggle('busy', Q.building);
  $('#fileInfo').textContent = isOpen() ? `${n} photo${n === 1 ? '' : 's'}` : $('#fileInfo').textContent;

  chips('#sqShapes', 'shape', Q.shape);
  chips('#sqSizes', 'size', Q.size);
  chips('#sqFits', 'fit', Q.fit);
  chips('#sqStyles', 'style', Q.style);
  chips('#sqOrders', 'order', Q.order);
  chips('#sqSwaps', 'swap', Q.swap);
  $('#sqDims').textContent = `${W} × ${H}`;
  $('#sqBg').value = Q.bg;
  $('#sqHoldLabel').textContent = checker ? 'Show for' : 'Show each for';
  setNum('#sqHold', Q.times[Q.style].hold);
  setNum('#sqFade', Q.times[Q.style].fade);

  $('#sqChecker').hidden = !checker;
  for (const [id, v, out] of [['#sqCols', Q.cols], ['#sqRows', Q.rows], ['#sqCount', Q.count], ['#sqGap', Q.gap, Q.gap ? String(Q.gap) : 'None'], ['#sqGhost', Q.ghost, Q.ghost ? Q.ghost + '%' : 'None']]) {
    if (id === '#sqCount') $(id).max = cells;
    $(id).value = v;
    $(id + 'Out').textContent = out || v;
  }
  const picksCount = Q.order === 'random' || Q.order === 'rows';
  $('#sqCountRow').hidden = !picksCount || cells < 2;
  $('#sqShuffleRow').hidden = Q.order !== 'random';
  $('#sqStayRow').hidden = custom || Q.order === 'checker';
  $('#sqStay').checked = Q.stay;
  $('#sqSwapRow').hidden = custom || n < 2;

  const { total } = timing(), bad = problem();
  $('#sqPlay').textContent = Q.playing ? 'Pause' : 'Play';
  $('#sqInfo').textContent = ST.length ? `${ST.length} step${ST.length === 1 ? '' : 's'}  ·  ${total.toFixed(1)} s` : '';
  $('#sqMake').disabled = Q.building || Q.busy || !!bad || !n;
  $('#sqMake').textContent = Q.building ? 'Getting it ready…' : 'Continue to GIF settings';
  $('#sqBarBox').hidden = !Q.building;
  $('#sqBar').style.width = (Q.progress * 100) + '%';
  $('#sqSum').textContent = bad || !n ? '' : `${W} × ${H}  ·  ${total.toFixed(1)} seconds  ·  loops back to the start`;
  $('#sqErr').hidden = !(bad || Q.error);
  $('#sqErr').textContent = bad || Q.error;

  cvs.classList.toggle('pick', custom);
  renderSteps();
}

function renderStrip() {
  const box = $('#sqStrip');
  box.textContent = '';
  Q.photos.forEach((p, i) => {
    const b = document.createElement('button');
    b.className = 'pf-thumb';
    b.draggable = true;
    b.dataset.i = i;
    b.title = `${p.name} — drag to move it`;
    b.innerHTML = `<small>${i + 1}</small><span class="x" data-x="${i}" title="Remove">×</span>`;
    b.prepend(p.thumb);
    box.append(b);
  });
  const add = document.createElement('label');
  add.className = 'pf-thumb pf-add';
  add.title = 'Add more photos';
  add.innerHTML = '+<input type="file" id="sqMore" accept="image/*" multiple hidden>';
  box.append(add);
}

function renderSteps() {
  const custom = isCustom();
  $('#sqStepsBox').hidden = !custom;
  if (!custom) return;
  const box = $('#sqSteps'), { W, H } = dims(), k = 128 / Math.max(W, H), w = Math.round(W * k), h = Math.round(H * k);
  box.textContent = '';
  ST.forEach((s, i) => {
    const b = document.createElement('button'), c = makeCanvas(w, h);
    b.className = 'pf-thumb' + (i === Q.sel ? ' on' : '');
    b.dataset.step = i;
    drawKey(c.getContext('2d'), w, h, s, 0.25, true);
    b.innerHTML = `<small>${i + 1}</small>`;
    b.prepend(c);
    box.append(b);
  });
  const cur = Q.custom[Q.sel], pick = $('#sqStepPhoto');
  $('#sqStepPhotoBox').hidden = Q.photos.length < 2 || !cur;
  pick.innerHTML = '<option value="0">In turn</option>' + Q.photos.map((p, i) => `<option value="${p.id}">${i + 1} · ${esc(p.name)}</option>`).join('');
  pick.value = cur && Q.photos.some((p) => p.id === cur.photo) ? String(cur.photo) : '0';
  for (const id of ['#sqStepDup', '#sqStepDel', '#sqStepAll', '#sqStepNone']) $(id).disabled = !cur;
}

// Everything that changes the animation comes through here.
function changed(fn) {
  if (Q.building) return;
  if (fn) fn();
  if (Q.rowsAuto) { const { W, H } = dims(); Q.rows = clamp(Math.round(Q.cols * H / W), 1, MAX_GRID); }
  Q.count = clamp(Q.count, 1, Q.cols * Q.rows);
  if (isCustom() && Q.customGrid !== `${Q.cols}x${Q.rows}`) seedCustom(); // squares are numbered by the grid, so a new grid starts the picks again
  ST = buildSteps();
  Q.sel = clamp(Q.sel, 0, Math.max(0, ST.length - 1));
  Q.error = '';
  keys.clear();
  dirty = true;
  render();
}

// ---------- photos ----------

async function addPhotos(list) {
  if (Q.busy || Q.building) return;
  const files = [...list].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
  const fresh = $('#seq').hidden;
  const say = (t) => {
    $('#sqMsg').textContent = t;
    if (fresh) { $('#uploadBox').hidden = !t; $('#uploadMsg').textContent = t; $('#dropErr').hidden = true; }
  };
  Q.busy = true;
  if (fresh) clearPhotos();
  const failed = [];
  let skipped = 0;
  for (let i = 0; i < files.length; i++) {
    if (Q.photos.length >= MAX_PHOTOS) { skipped = files.length - i; break; }
    say(`Reading photo ${i + 1} of ${files.length}…`);
    if (fresh) $('#uploadBar').style.width = (i / files.length * 100) + '%';
    let bmp;
    try { bmp = await createImageBitmap(files[i]); } catch { failed.push(files[i].name); continue; }
    // Kept no larger than the animation can use; a long list is kept smaller still so it fits in memory.
    const k = Math.min(1, (Q.photos.length > 80 ? 800 : 1280) / Math.max(bmp.width, bmp.height));
    if (k < 1) {
      const small = await createImageBitmap(bmp, { resizeWidth: Math.round(bmp.width * k), resizeHeight: Math.round(bmp.height * k), resizeQuality: 'high' });
      bmp.close();
      bmp = small;
    }
    const tk = Math.min(1, 160 / Math.max(bmp.width, bmp.height)), thumb = makeCanvas(Math.max(1, Math.round(bmp.width * tk)), Math.max(1, Math.round(bmp.height * tk)));
    const tx = thumb.getContext('2d');
    tx.imageSmoothingQuality = 'high';
    tx.drawImage(bmp, 0, 0, thumb.width, thumb.height);
    Q.photos.push({ id: Q.nextId++, name: files[i].name, w: bmp.width, h: bmp.height, bmp, thumb });
  }
  Q.busy = false;
  const cant = failed.length ? `Could not open ${failed.length === 1 ? failed[0] : failed.length + ' files'} — this browser can't read that format (HEIC photos need converting to JPEG first).` : '';
  say('');
  if (!Q.photos.length) {
    if (fresh) { $('#dropErr').hidden = false; $('#dropErr').textContent = cant || 'No photos could be opened.'; }
    return;
  }
  $('#sqMsg').textContent = [cant, skipped ? `Only the first ${MAX_PHOTOS} photos were added.` : ''].filter(Boolean).join(' ');
  if (fresh) {
    Q.style = Q.photos.length === 1 ? 'checker' : 'slides'; // one photo has nothing to slide to
    Q.t = 0;
    Q.playing = true;
    resetToDrop(); // closes a video that was open
    show();
  }
  renderStrip();
  changed();
}
window.seqAdd = addPhotos;

function clearPhotos() {
  for (const p of Q.photos) p.bmp.close();
  Q.photos = [];
  Q.custom = [];
  Q.customGrid = '';
  ST = [];
  keys.clear();
}

function show() {
  $('#drop').hidden = true;
  $('#uploadBox').hidden = true;
  $('#uploadBar').style.width = '0';
  $('#work').hidden = true;
  $('#seq').hidden = false;
  $('#seqBack').hidden = true;
  $('#newBtn').hidden = false;
  dirty = true;
}

$('#sqStrip').addEventListener('click', (e) => {
  if (e.target.dataset.x == null) return;
  const [gone] = Q.photos.splice(Number(e.target.dataset.x), 1);
  gone.bmp.close();
  if (!Q.photos.length) { clearPhotos(); return resetToDrop(); }
  renderStrip();
  changed();
});
$('#sqStrip').addEventListener('change', (e) => {
  if (e.target.id === 'sqMore') addPhotos([...e.target.files].filter((f) => /^image\//.test(f.type)));
});

// Dragging a photo onto another moves it there.
let dragFrom = -1;
$('#sqStrip').addEventListener('dragstart', (e) => {
  const b = e.target.closest('[data-i]');
  if (!b) return;
  dragFrom = Number(b.dataset.i);
  b.classList.add('drag');
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData('text/plain', String(dragFrom));
});
$('#sqStrip').addEventListener('dragend', () => { dragFrom = -1; renderStrip(); });
$('#sqStrip').addEventListener('drop', (e) => {
  const b = e.target.closest('[data-i]');
  if (dragFrom < 0 || !b) return;
  const to = Number(b.dataset.i);
  if (to !== dragFrom) changed(() => Q.photos.splice(to, 0, Q.photos.splice(dragFrom, 1)[0]));
  dragFrom = -1;
  renderStrip();
});

// ---------- controls ----------

$('#sqShapes').innerHTML = SHAPES.map(([label, v]) => `<button data-shape="${v}">${label}</button>`).join('');
$('#sqSizes').innerHTML = SIZES.map((v) => `<button data-size="${v}" title="${v} pixels on the longer side">${v}</button>`).join('');

function onChips(sel, attr, fn) {
  $(sel).addEventListener('click', (e) => {
    const v = e.target.dataset[attr];
    if (v != null) changed(() => fn(v));
  });
}
onChips('#sqShapes', 'shape', (v) => { Q.shape = Number(v); });
onChips('#sqSizes', 'size', (v) => { Q.size = Number(v); });
onChips('#sqFits', 'fit', (v) => { Q.fit = v; });
onChips('#sqStyles', 'style', (v) => { Q.style = v; Q.t = 0; });
onChips('#sqSwaps', 'swap', (v) => { Q.swap = v; });
onChips('#sqOrders', 'order', (v) => {
  if (v === 'custom' && Q.order !== 'custom') { Q.order = v; seedCustom(); Q.playing = false; } // paused, ready for picking
  else if (v !== 'custom') Q.playing = true;
  Q.order = v;
  Q.t = 0;
});

$('#sqBg').addEventListener('input', (e) => changed(() => { Q.bg = e.target.value; }));
for (const [id, key, max] of [['#sqHold', 'hold', 30], ['#sqFade', 'fade', 10]]) {
  $(id).addEventListener('input', (e) => {
    const v = Number(e.target.value);
    if (e.target.value !== '' && Number.isFinite(v)) changed(() => { Q.times[Q.style][key] = clamp(v, 0, max); });
  });
  $(id).addEventListener('blur', render); // show what was actually taken
}
for (const [id, key] of [['#sqCols', 'cols'], ['#sqRows', 'rows'], ['#sqCount', 'count'], ['#sqGap', 'gap'], ['#sqGhost', 'ghost']]) {
  $(id).addEventListener('input', (e) => changed(() => {
    Q[key] = Number(e.target.value);
    if (key === 'rows') Q.rowsAuto = false;
  }));
}
$('#sqStay').addEventListener('change', (e) => changed(() => { Q.stay = e.target.checked; }));
$('#sqShuffle').onclick = () => changed(() => { Q.seed = (Math.random() * 2 ** 31) | 0; Q.t = 0; });
$('#sqPlay').onclick = () => {
  Q.playing = !Q.playing;
  if (Q.playing && isCustom()) Q.t = Q.sel * timing().per / FPS; // carry on from the step being looked at
  dirty = true;
  render();
};

// ---------- picking squares by hand ----------

$('#sqSteps').addEventListener('click', (e) => {
  const b = e.target.closest('[data-step]');
  if (!b) return;
  Q.sel = Number(b.dataset.step);
  Q.playing = false;
  dirty = true;
  render();
});
const curStep = () => Q.custom[Q.sel];
const editStep = (fn) => { Q.playing = false; changed(fn); };
$('#sqStepAdd').onclick = () => editStep(() => { Q.custom.splice(Q.custom.length ? Q.sel + 1 : 0, 0, { cells: [], photo: 0 }); Q.sel = Math.min(Q.sel + 1, Q.custom.length - 1); });
$('#sqStepDup').onclick = () => editStep(() => { const s = curStep(); Q.custom.splice(Q.sel + 1, 0, { cells: s.cells.slice(), photo: s.photo }); Q.sel++; });
$('#sqStepDel').onclick = () => editStep(() => { Q.custom.splice(Q.sel, 1); });
$('#sqStepAll').onclick = () => editStep(() => { curStep().cells = Array.from({ length: Q.cols * Q.rows }, (_, i) => i); });
$('#sqStepNone').onclick = () => editStep(() => { curStep().cells = []; });
$('#sqStepPhoto').addEventListener('change', (e) => editStep(() => { curStep().photo = Number(e.target.value); }));

let paintOn = null; // while dragging across the picture: true adds squares, false takes them away
function cellAt(e) {
  const r = cvs.getBoundingClientRect();
  const c = Math.floor((e.clientX - r.left) / r.width * Q.cols), row = Math.floor((e.clientY - r.top) / r.height * Q.rows);
  return c < 0 || row < 0 || c >= Q.cols || row >= Q.rows ? -1 : row * Q.cols + c;
}
function paintCell(e) {
  const i = cellAt(e), s = curStep();
  if (i < 0 || !s) return;
  const has = s.cells.includes(i);
  if (paintOn == null) paintOn = !has;
  if (has === paintOn) return;
  changed(() => { s.cells = paintOn ? [...s.cells, i] : s.cells.filter((c) => c !== i); });
}
cvs.addEventListener('pointerdown', (e) => {
  if (!isCustom() || e.button !== 0 || Q.building) return;
  if (!Q.custom.length) Q.custom.push({ cells: [], photo: 0 });
  if (Q.playing) { // the first click only stops on the step that was showing
    const { per, frames } = timing();
    if (per > 0) Q.sel = clamp(Math.floor((Math.floor(Q.t * FPS) % frames) / per), 0, Q.custom.length - 1);
    Q.playing = false;
    return changed();
  }
  cvs.setPointerCapture(e.pointerId);
  paintOn = null;
  paintCell(e);
  if (paintOn == null) paintOn = true;
});
cvs.addEventListener('pointermove', (e) => { if (paintOn != null && cvs.hasPointerCapture(e.pointerId)) paintCell(e); });
for (const ev of ['pointerup', 'pointercancel']) cvs.addEventListener(ev, () => { paintOn = null; });

document.addEventListener('keydown', (e) => {
  if (!isOpen() || e.code !== 'Space' || /^(INPUT|TEXTAREA|SELECT|BUTTON)$/.test(e.target.tagName)) return;
  e.preventDefault();
  $('#sqPlay').click();
});

// ---------- on to the GIF ----------

async function make() {
  if (Q.building || Q.busy || problem() || !Q.photos.length) return;
  const steps = ST, { W, H } = dims(), { holdF, fadeF } = timing();
  Q.building = true; Q.progress = 0; Q.error = '';
  render();
  try {
    // Steps that look the same share one picture.
    const c = makeCanvas(W, H), x = c.getContext('2d'), sent = new Map(), names = [];
    for (let i = 0; i < steps.length; i++) {
      const s = steps[i], sig = s.photo + ':' + (s.cells ? s.cells.slice().sort((a, b) => a - b).join(',') : 'all');
      if (!sent.has(sig)) {
        drawKey(x, W, H, s);
        const blob = await new Promise((res) => c.toBlob(res, 'image/png'));
        const r = await fetch('/api/overlay', { method: 'POST', body: blob });
        const j = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(j.error || 'Could not send the pictures to the server');
        sent.set(sig, j.overlay);
      }
      names.push(sent.get(sig));
      Q.progress = (i + 1) / steps.length * 0.5;
      $('#sqBar').style.width = (Q.progress * 100) + '%';
    }
    // A very short animation is run through a few times, so there is enough of it to make a GIF from.
    const once = names.slice();
    while (names.length * (holdF + fadeF) < FPS / 2) names.push(...once);
    const n = Q.photos.length;
    const r = await runJob('/api/sequence', { w: W, h: H, hold: holdF / FPS, fade: fadeF / FPS, steps: names,
      name: n === 1 ? Q.photos[0].name : `${n} photos` }, (j) => {
      Q.progress = 0.5 + j.progress * 0.5;
      $('#sqBar').style.width = (Q.progress * 100) + '%';
    });
    Q.building = false;
    if (!Q.photos.length) return render(); // started over while this was being made
    resetToDrop();
    openVideo(r, { size: r.size, lastModified: Date.now(), name: r.name });
    setSelection(0, Math.min(r.info.duration, MAX_SECONDS)); // the whole animation, since it loops as it is
    $('#seqBack').hidden = false;
  } catch (e) {
    Q.building = false;
    Q.error = 'Could not get the animation ready: ' + e.message;
  }
  render();
}
$('#sqMake').onclick = make;

$('#seqBack').onclick = () => {
  if (S.encoding || !Q.photos.length) return;
  resetToDrop();
  show();
  Q.playing = !isCustom();
  render();
};
$('#newBtn').addEventListener('click', clearPhotos);

requestAnimationFrame(loop);
})();
