'use strict';
// Collage & crop tab. Runs entirely in the browser: photos are never uploaded. Each photo carries a small
// set of edits (quarter turns, flips, straightening, crop); the same drawing routine produces the on-screen
// preview from a downsized copy and the saved file from the original. A collage is drawn from the edited photos.

(() => {
const $ = (s) => document.querySelector(s);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const MAX_PREVIEW = 1600, THUMB = 112, MIN_CROP = 0.04, COLLAGE_PREVIEW = 1100, ACCENT = '#c6f24e';

const ASPECTS = [['free', 'Free'], ['orig', 'Original'], ['1', '1:1'], ['1.3333', '4:3'], ['1.5', '3:2'], ['1.7778', '16:9'],
  ['0.8', '4:5'], ['0.6667', '2:3'], ['0.5625', '9:16']];
const SHAPES = [[1, '1:1'], [0.8, '4:5'], [0.5625, '9:16'], [1.3333, '4:3'], [1.5, '3:2'], [1.7778, '16:9']];
const BGS = ['#ffffff', '#111111', '#f3ede2', '#c6f24e', '#ffd9e6', '#cfe8ff'];
const SIZES = { edit: [[0, 'Full size'], [2048, '2048 px'], [1080, '1080 px']], collage: [[1080, '1080 px'], [2048, '2048 px'], [4096, '4096 px']] };
const FORMATS = { jpeg: ['image/jpeg', '.jpg'], png: ['image/png', '.png'] };

const S = { photos: [], cur: -1, mode: 'edit', nextId: 1, format: 'jpeg', busy: false, saved: 0,
  size: { edit: 0, collage: 2048 },
  col: { shape: 1, layout: 0, gap: 2, round: 0, bg: '#ffffff', slots: [], items: [], sel: null, nextItem: 1, free: false, weights: null } };
const newEdit = () => ({ k: 0, fh: false, fv: false, angle: 0, crop: { x: 0, y: 0, w: 1, h: 1 }, aspect: 'free' });
const newSlot = (id) => ({ id, z: 1, ox: 0, oy: 0 });
const cur = () => S.photos[S.cur] || null;
const byId = (id) => S.photos.find((p) => p.id === id);
const isTab = () => document.body.dataset.tab === 'edit';

function makeCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  return c;
}

// ---------- one photo's edits ----------

// Size of the photo once its quarter turns are applied.
const turned = (ed, w, h) => (ed.k % 2 ? [h, w] : [w, h]);

// Draws the photo turned, flipped and straightened. `region` (fractions of the turned photo) picks the part
// to keep; the result is that part scaled by `s`. Straightening zooms in just enough to leave no empty corners.
function drawEdited(src, sw, sh, ed, region, s) {
  const [ow, oh] = turned(ed, sw, sh);
  const r = region || { x: 0, y: 0, w: 1, h: 1 };
  const cw = r.w * ow, ch = r.h * oh;
  const c = makeCanvas(Math.max(1, Math.round(cw * s)), Math.max(1, Math.round(ch * s)));
  const ctx = c.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.scale(c.width / cw, c.height / ch);
  ctx.translate(ow / 2 - r.x * ow, oh / 2 - r.y * oh);
  const a = ed.angle * Math.PI / 180;
  if (a) {
    const z = Math.cos(Math.abs(a)) + Math.max(ow / oh, oh / ow) * Math.sin(Math.abs(a));
    ctx.rotate(a);
    ctx.scale(z, z);
  }
  ctx.scale(ed.fh ? -1 : 1, ed.fv ? -1 : 1);
  ctx.rotate(ed.k * Math.PI / 2);
  ctx.drawImage(src, -sw / 2, -sh / 2, sw, sh);
  return c;
}

// The edited photo at preview size, kept until the next edit.
const cutOf = (p) => p.cut || (p.cut = drawEdited(p.prev, p.prev.width, p.prev.height, p.ed, p.ed.crop, 1));

// Width / height of the locked crop shape, in fractions of the turned photo (0 = not locked).
function lockedRatio(p) {
  const a = p.ed.aspect;
  if (a === 'free') return 0;
  if (a === 'orig') return 1;
  const [ow, oh] = turned(p.ed, p.w, p.h);
  return Number(a) * oh / ow;
}

function setAspect(p, key) {
  p.ed.aspect = key;
  const an = lockedRatio(p);
  if (!an) return;
  const w = an >= 1 ? 1 : an, h = an >= 1 ? 1 / an : 1;
  p.ed.crop = { x: (1 - w) / 2, y: (1 - h) / 2, w, h };
}

// The buttons act on the picture as it is seen, so a turn or a flip also carries the crop along with it.
function rotate(p, dir) {
  const ed = p.ed, c = ed.crop;
  ed.k = (ed.k + dir + 4) % 4;
  [ed.fh, ed.fv] = [ed.fv, ed.fh];
  ed.crop = dir > 0 ? { x: 1 - (c.y + c.h), y: c.x, w: c.h, h: c.w } : { x: c.y, y: 1 - (c.x + c.w), w: c.h, h: c.w };
  if (ed.aspect !== 'orig' && ed.aspect !== '1') ed.aspect = 'free';
}
function flip(p, horizontal) {
  const ed = p.ed, c = ed.crop;
  if (horizontal) { ed.fh = !ed.fh; c.x = 1 - (c.x + c.w); } else { ed.fv = !ed.fv; c.y = 1 - (c.y + c.h); }
  ed.angle = -ed.angle;
}

function resizeCrop(s, m, nx, ny, an) {
  let L = s.x, T = s.y, R = s.x + s.w, B = s.y + s.h;
  if (m.includes('w')) L = clamp(nx, 0, R - MIN_CROP);
  if (m.includes('e')) R = clamp(nx, L + MIN_CROP, 1);
  if (m.includes('n')) T = clamp(ny, 0, B - MIN_CROP);
  if (m.includes('s')) B = clamp(ny, T + MIN_CROP, 1);
  if (an) {
    let w = R - L, h = B - T;
    if (m.length === 2) { // a corner: the opposite corner stays put
      if (w / h > an) w = h * an; else h = w / an;
      if (m.includes('w')) L = R - w; else R = L + w;
      if (m.includes('n')) T = B - h; else B = T + h;
    } else if (m === 'n' || m === 's') { // an edge: grows evenly either side of the middle
      const cx = s.x + s.w / 2;
      w = Math.min(h * an, 2 * Math.min(cx, 1 - cx)); h = w / an;
      L = cx - w / 2; R = cx + w / 2;
      if (m === 'n') T = B - h; else B = T + h;
    } else {
      const cy = s.y + s.h / 2;
      h = Math.min(w / an, 2 * Math.min(cy, 1 - cy)); w = h * an;
      T = cy - h / 2; B = cy + h / 2;
      if (m === 'w') L = R - w; else R = L + w;
    }
  }
  return { x: L, y: T, w: R - L, h: B - T };
}

// ---------- collage geometry ----------

// Arrangements for n photos: rows (or columns) holding the given numbers of photos, most balanced first.
function layoutsFor(n) {
  if (n < 1) return [];
  const seen = new Set(), out = [];
  const add = (dir, counts) => {
    if (counts.length > 1 && counts.every((c) => c === 1)) { dir = dir === 'rows' ? 'cols' : 'rows'; counts = [n]; } // same thing
    if (counts.every((c) => c === counts.length)) dir = 'rows'; // a square grid reads the same both ways
    const key = dir + counts.join(',');
    if (!seen.has(key)) { seen.add(key); out.push({ dir, counts }); }
  };
  const ideal = Math.max(1, Math.round(Math.sqrt(n)));
  for (const r of [ideal, ideal + 1, ideal - 1, 1, ideal + 2]) {
    if (r < 1 || r > n) continue;
    const base = Math.floor(n / r), extra = n % r;
    const part = Array.from({ length: r }, (_, i) => base + (i >= r - extra ? 1 : 0));
    for (const dir of ['rows', 'cols']) { add(dir, part); add(dir, [...part].reverse()); }
    for (let k = 1; k < r; k++) for (const dir of ['rows', 'cols']) add(dir, [...part.slice(k), ...part.slice(0, k)]); // the fuller row in each position
  }
  if (n >= 3) for (const dir of ['rows', 'cols']) { add(dir, [1, n - 1]); add(dir, [n - 1, 1]); }
  return out;
}

// The frames of a layout. `wt` gives each row (or column) and each photo within it a share of the room;
// without it everything is shared out evenly.
function cellsFor(lay, W, H, g, wt) {
  const out = [], rows = lay.dir === 'rows';
  const split = (total, w) => { // a length divided between weighted parts, with a gap before, between and after them
    const room = Math.max(w.length, total - g * (w.length + 1)), sum = w.reduce((x, y) => x + y, 0);
    let at = g;
    return w.map((v) => { const part = [at, room * v / sum]; at += part[1] + g; return part; });
  };
  split(rows ? H : W, wt ? wt.major : lay.counts.map(() => 1)).forEach(([a, major], i) => {
    for (const [b, minor] of split(rows ? W : H, wt ? wt.minor[i] : Array(lay.counts[i]).fill(1))) {
      out.push(rows ? { x: b, y: a, w: minor, h: major } : { x: a, y: b, w: major, h: minor });
    }
  });
  return out;
}

function curLayout() {
  const all = layoutsFor(S.col.slots.length);
  return all[clamp(S.col.layout, 0, all.length - 1)];
}
// The sizes the frames have been dragged to. They belong to one layout and start afresh with another.
function weights() {
  const lay = curLayout(), key = lay.dir + lay.counts.join(','), w = S.col.weights;
  if (w && w.key === key) return w;
  return (S.col.weights = { key, even: true, major: lay.counts.map(() => 1), minor: lay.counts.map((c) => Array(c).fill(1)) });
}
const collageDims = (long) => (S.col.shape >= 1 ? [long, Math.round(long / S.col.shape)] : [Math.round(long * S.col.shape), long]);
const gapPx = (W, H) => S.col.gap / 100 * Math.min(W, H);
const collageCells = (W, H) => cellsFor(curLayout(), W, H, gapPx(W, H), weights());

// The draggable gap under a point of the grid, as the pair of neighbouring shares it divides.
function dividerAt(x, y, W, H) {
  const lay = curLayout(), wt = weights(), cells = collageCells(W, H), rows = lay.dir === 'rows', g = gapPx(W, H), tol = g / 2 + 7;
  const u = rows ? y : x, v = rows ? x : y; // along the stacking direction, and across it
  const span = (c, major) => ((major ? rows : !rows) ? [c.y, c.h] : [c.x, c.w]);
  for (let i = 0, k = 0; i < lay.counts.length; k += lay.counts[i++]) {
    const [a0, size] = span(cells[k], true);
    if (i < lay.counts.length - 1 && Math.abs(u - (a0 + size + g / 2)) <= tol) {
      return { list: wt.major, i, a: size, b: span(cells[k + lay.counts[i]], true)[1], alongY: rows };
    }
    if (u < a0 || u > a0 + size) continue;
    for (let j = 0; j < lay.counts[i] - 1; j++) {
      const [b0, w] = span(cells[k + j], false);
      if (Math.abs(v - (b0 + w + g / 2)) <= tol) return { list: wt.minor[i], i: j, a: w, b: span(cells[k + j + 1], false)[1], alongY: !rows };
    }
  }
  return null;
}

function cellPath(ctx, c, round) {
  const r = round / 100 * Math.min(c.w, c.h) / 2;
  ctx.beginPath();
  if (r > 0.5 && ctx.roundRect) ctx.roundRect(c.x, c.y, c.w, c.h, r); else ctx.rect(c.x, c.y, c.w, c.h);
}
// How a picture covers its cell: drawn size, and the spare room there is to slide it around in.
function coverOf(sw, sh, c, slot) {
  const k = Math.max(c.w / sw, c.h / sh) * slot.z;
  return { dw: sw * k, dh: sh * k, slackX: sw * k - c.w, slackY: sh * k - c.h };
}
function drawCell(ctx, src, c, slot, round) {
  const v = coverOf(src.width, src.height, c, slot);
  ctx.save();
  cellPath(ctx, c, round);
  ctx.clip();
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(src, c.x - v.slackX * (0.5 + slot.ox / 2), c.y - v.slackY * (0.5 + slot.oy / 2), v.dw, v.dh);
  ctx.restore();
}

function syncSlots() {
  const col = S.col, before = col.slots.length;
  col.slots = col.slots.filter((s) => byId(s.id));
  for (const p of S.photos) if (!col.slots.some((s) => s.id === p.id)) col.slots.push(newSlot(p.id));
  if (col.slots.length !== before) col.layout = 0;
  if (col.free) placeNew();
}

// ---------- freeform arrangement ----------

// In freeform each photo has its own frame: centre and size as fractions of the collage, and a turn.
// Frames are drawn in order, so the last one is on top.
const slotBox = (slot, W, H) => ({ cx: slot.f.x * W, cy: slot.f.y * H, w: slot.f.w * W, h: slot.f.h * H, rot: slot.f.rot });

// Gives photos the frame the grid layout has for them: all of them, or only those that have none yet.
function framesFromGrid(all) {
  const [W, H] = collageDims(1000), cells = collageCells(W, H);
  S.col.slots.forEach((s, i) => {
    if (!all && s.f) return;
    const c = cells[i];
    s.f = { x: (c.x + c.w / 2) / W, y: (c.y + c.h / 2) / H, w: c.w / W, h: c.h / H, rot: 0 };
    if (all) { s.ox = 0; s.oy = 0; }
  });
}
// A photo added while in freeform starts near the middle, in its own shape.
function placeNew() {
  const [W, H] = collageDims(1000);
  S.col.slots.forEach((s, i) => {
    if (s.f) return;
    const src = cutOf(byId(s.id)), k = Math.min(0.45 * W / src.width, 0.45 * H / src.height), off = (i % 5 - 2) * 0.04;
    s.f = { x: 0.5 + off, y: 0.5 + off, w: src.width * k / W, h: src.height * k / H, rot: 0 };
  });
}
function scatter() {
  const a = S.col.slots, n = a.length, [W, H] = collageDims(1000);
  const cols = Math.max(1, Math.round(Math.sqrt(n * W / H))), rows = Math.ceil(n / cols), cw = W / cols, ch = H / rows;
  const jit = (k) => (Math.random() * 2 - 1) * k;
  for (let i = n - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  a.forEach((s, i) => {
    const src = cutOf(byId(s.id)), k = Math.min(cw * 1.1 / src.width, ch * 1.1 / src.height);
    const r = Math.floor(i / cols), inRow = r === rows - 1 ? n - r * cols : cols, c = i % cols + (cols - inRow) / 2;
    s.f = { x: (c + 0.5 + jit(0.1)) * cw / W, y: (r + 0.5 + jit(0.1)) * ch / H, w: src.width * k / W, h: src.height * k / H, rot: jit(0.2) };
    s.ox = 0; s.oy = 0;
  });
}

// One photo of the collage: in its grid frame, or in its own freeform frame with a border and a soft shadow.
function drawSlot(ctx, src, slot, cell, W, H) {
  const col = S.col;
  if (!col.free) return drawCell(ctx, src, cell, slot, col.round);
  const b = slotBox(slot, W, H), c = { x: -b.w / 2, y: -b.h / 2, w: b.w, h: b.h }, m = Math.min(W, H), bw = col.gap / 100 * m * 0.6;
  ctx.save();
  ctx.translate(b.cx, b.cy);
  ctx.rotate(b.rot);
  ctx.shadowColor = '#00000059'; ctx.shadowBlur = m * 0.018; ctx.shadowOffsetY = m * 0.005;
  ctx.fillStyle = '#ffffff';
  cellPath(ctx, { x: c.x - bw, y: c.y - bw, w: c.w + bw * 2, h: c.h + bw * 2 }, col.round);
  ctx.fill();
  ctx.shadowColor = 'transparent';
  drawCell(ctx, src, c, slot, col.round);
  ctx.restore();
}

// ---------- text and stickers on the collage ----------

// FONTS, EMOJI_FONT and STICKERS are the GIF tab's own (app.js), so both tabs offer the same choices.
// An item sits at a fraction of the collage's width and height and is sized against its shorter side,
// so it lands in the same place whatever size the collage is saved at.
const TEXT_COLORS = ['#ffffff', '#111111', '#ffe14d', '#c6f24e', '#ff4d4d', '#4dd2ff', '#ff7ad9'];
const HANDLE = 13, ROT_ARM = 46; // in preview pixels
const mctx = makeCanvas(1, 1).getContext('2d');
const selItem = () => S.col.items.find((it) => it.id === S.col.sel) || null;
const fontOf = (it, px) => (it.type === 'emoji' ? `${px}px ${EMOJI_FONT}` : (FONTS[it.font] || FONTS.impact)(px));
const isDark = (hex) => {
  const n = parseInt(hex.slice(1), 16);
  return ((n >> 16) * 0.299 + ((n >> 8) & 255) * 0.587 + (n & 255) * 0.114) < 110;
};

function itemBox(it, W, H) {
  const px = it.size * Math.min(W, H);
  if (it.type === 'image') return { w: px * it.aspect, h: px, px };
  mctx.font = fontOf(it, px);
  const lines = it.type === 'emoji' ? [it.text] : (it.text || ' ').split('\n');
  const tw = Math.max(px * 0.3, ...lines.map((l) => mctx.measureText(l).width));
  const lh = px * 1.18, pad = it.type === 'emoji' ? 0 : px * (it.style === 'box' ? 0.32 : 0.12);
  return { w: tw + pad * 2, h: lines.length * lh + pad * (it.style === 'box' ? 1.2 : 2), px, lines, lh };
}

function drawItem(ctx, it, W, H) {
  const b = itemBox(it, W, H);
  ctx.save();
  ctx.translate(it.x * W, it.y * H);
  ctx.rotate(it.rot);
  ctx.imageSmoothingQuality = 'high';
  if (it.type === 'image') ctx.drawImage(it.img, -b.w / 2, -b.h / 2, b.w, b.h);
  else {
    const contrast = isDark(it.color || '#ffffff') ? '#ffffff' : '#000000';
    ctx.font = fontOf(it, b.px);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    if (it.type === 'text' && it.style === 'box') {
      ctx.fillStyle = contrast === '#000000' ? '#000000d0' : '#ffffffe0';
      ctx.beginPath();
      if (ctx.roundRect) ctx.roundRect(-b.w / 2, -b.h / 2, b.w, b.h, b.px * 0.2); else ctx.rect(-b.w / 2, -b.h / 2, b.w, b.h);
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
  ctx.restore();
}

// A box on the preview is a centre, a size and a turn. Text, stickers and freeform photos all get the same
// frame and handles. The turn handle stands above the box, or below it when above would be off the edge.
const itemBoxAt = (it, W, H) => ({ ...itemBox(it, W, H), cx: it.x * W, cy: it.y * H, rot: it.rot });
function rotSide(b, W, H) {
  const d = b.h / 2 + ROT_ARM, x = b.cx + Math.sin(b.rot) * d, y = b.cy - Math.cos(b.rot) * d;
  return x < HANDLE || y < HANDLE || x > W - HANDLE || y > H - HANDLE ? 1 : -1;
}
function drawFrame(ctx, b, W, H) {
  ctx.save();
  ctx.translate(b.cx, b.cy);
  ctx.rotate(b.rot);
  ctx.lineWidth = 3;
  for (const [color, dash] of [['#000000a0', []], [ACCENT, [10, 8]]]) {
    ctx.strokeStyle = color; ctx.setLineDash(dash);
    ctx.strokeRect(-b.w / 2, -b.h / 2, b.w, b.h);
  }
  ctx.setLineDash([]);
  const side = rotSide(b, W, H);
  ctx.beginPath(); ctx.moveTo(0, side * b.h / 2); ctx.lineTo(0, side * (b.h / 2 + ROT_ARM)); ctx.stroke();
  ctx.fillStyle = ACCENT; ctx.strokeStyle = '#141a00';
  ctx.beginPath(); ctx.arc(0, side * (b.h / 2 + ROT_ARM), HANDLE, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
  ctx.beginPath(); ctx.rect(b.w / 2 - HANDLE, b.h / 2 - HANDLE, HANDLE * 2, HANDLE * 2); ctx.fill(); ctx.stroke();
  ctx.restore();
}
// Which part of a box a point touches: a handle (when they are showing), the body, or nothing.
function boxHit(b, x, y, W, H, handles) {
  const dx = x - b.cx, dy = y - b.cy, c = Math.cos(-b.rot), s = Math.sin(-b.rot), lx = dx * c - dy * s, ly = dx * s + dy * c;
  if (handles) {
    const reach = HANDLE * 1.8, side = rotSide(b, W, H);
    if (Math.hypot(lx, ly - side * (b.h / 2 + ROT_ARM)) <= reach) return { part: 'rot', side };
    if (Math.hypot(lx - b.w / 2, ly - b.h / 2) <= reach) return { part: 'size' };
  }
  return Math.abs(lx) <= b.w / 2 && Math.abs(ly) <= b.h / 2 ? { part: 'move' } : null;
}
// The angle that points a box's turn handle at (x, y), settling on upright and quarter turns.
function turnTo(cx, cy, x, y, side) {
  const a = Math.atan2(y - cy, x - cx) - side * Math.PI / 2, q = Math.round(a / (Math.PI / 2)) * Math.PI / 2;
  return Math.abs(a - q) < 0.06 ? q : a;
}

// What lies under a point of the preview: the selected one's handles first, then whichever is on top.
function itemAt(x, y, W, H) {
  const sel = selItem(), a = S.col.items;
  if (sel) {
    const h = boxHit(itemBoxAt(sel, W, H), x, y, W, H, true);
    if (h && h.part !== 'move') return { it: sel, ...h };
  }
  for (let i = a.length - 1; i >= 0; i--) if (boxHit(itemBoxAt(a[i], W, H), x, y, W, H, false)) return { it: a[i], part: 'move' };
  return null;
}
function slotAt(x, y, W, H) {
  const a = S.col.slots, p = cur(), sel = !selItem() && p && a.find((s) => s.id === p.id);
  if (sel) {
    const h = boxHit(slotBox(sel, W, H), x, y, W, H, true);
    if (h && h.part !== 'move') return { slot: sel, ...h };
  }
  for (let i = a.length - 1; i >= 0; i--) if (boxHit(slotBox(a[i], W, H), x, y, W, H, false)) return { slot: a[i], part: 'move' };
  return null;
}

function addItem(props) {
  const col = S.col, n = col.items.length % 5;
  const it = { x: 0.5 + n * 0.03, y: 0.5 + n * 0.03, rot: 0, ...props, id: col.nextItem++ };
  col.items.push(it);
  col.sel = it.id;
  changed();
}

// ---------- adding and removing photos ----------

const looksLikeImage = (f) => /^image\//.test(f.type) || /\.(jpe?g|png|webp|gif|bmp|avif|heic|heif)$/i.test(f.name);

async function addFiles(list) {
  const files = [...list].filter(looksLikeImage);
  if (!files.length || S.busy) return;
  const first = !S.photos.length, failed = [];
  const say = (t) => { $('#ceMsg').textContent = t; $('#ceDropMsg').textContent = t; $('#ceDropMsg').hidden = !t; };
  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    if (files.length > 1) say(`Reading photo ${i + 1} of ${files.length}…`);
    let bmp;
    try { bmp = await createImageBitmap(file); } catch { failed.push(file.name); continue; }
    const k = Math.min(1, MAX_PREVIEW / Math.max(bmp.width, bmp.height));
    const prev = makeCanvas(Math.max(1, Math.round(bmp.width * k)), Math.max(1, Math.round(bmp.height * k)));
    const px = prev.getContext('2d');
    px.imageSmoothingQuality = 'high';
    px.drawImage(bmp, 0, 0, prev.width, prev.height);
    S.photos.push({ id: S.nextId++, file, name: file.name, w: bmp.width, h: bmp.height, prev, ed: newEdit(), cut: null });
    bmp.close();
  }
  say(failed.length
    ? `Could not open ${failed.length === 1 ? failed[0] : failed.length + ' files'} — this browser can't read that format (HEIC photos need converting to JPEG first).`
    : '');
  if (S.cur < 0 && S.photos.length) S.cur = 0;
  if (first && S.photos.length > 1) S.mode = 'collage'; // a batch is most likely meant for a collage
  syncSlots();
  renderAll();
}
window.collageAdd = addFiles;

function removePhoto(i) {
  S.photos.splice(i, 1);
  if (S.cur >= S.photos.length) S.cur = S.photos.length - 1;
  else if (i < S.cur) S.cur--;
  syncSlots();
  renderAll();
}

// ---------- drawing the tab ----------

// Sizes an element to show a w x h picture as large as the stage allows.
function fitBox(el, w, h) {
  const avail = $('#ceStage').clientWidth;
  if (!avail) return; // the tab is hidden; it is fitted again when shown
  const k = Math.min(avail / w, Math.max(240, innerHeight * 0.64) / h, 2);
  el.style.width = Math.round(w * k) + 'px';
  el.style.height = Math.round(h * k) + 'px';
}

function placeCrop() {
  const p = cur();
  if (!p) return;
  const c = p.ed.crop, box = $('#ceCropBox').style;
  box.left = c.x * 100 + '%'; box.top = c.y * 100 + '%';
  box.width = c.w * 100 + '%'; box.height = c.h * 100 + '%';
  const [ow, oh] = turned(p.ed, p.w, p.h);
  const cw = Math.round(c.w * ow), ch = Math.round(c.h * oh);
  $('#ceCropInfo').textContent = cw === ow && ch === oh ? `Whole photo, ${ow} × ${oh} px. Drag the corners to crop.` : `Keeps ${cw} × ${ch} px of ${ow} × ${oh}.`;
}

let swapMark = -1; // the cell a dragged photo would land in
function drawCollage() {
  const cv = $('#ceCollage'), col = S.col, [W, H] = collageDims(COLLAGE_PREVIEW);
  cv.width = W; cv.height = H;
  const ctx = cv.getContext('2d');
  ctx.fillStyle = col.bg;
  ctx.fillRect(0, 0, W, H);
  const cells = col.free ? null : collageCells(W, H), p = cur();
  col.slots.forEach((slot, i) => drawSlot(ctx, cutOf(byId(slot.id)), slot, cells && cells[i], W, H));
  if (cells) col.slots.forEach((slot, i) => {
    const sel = p && slot.id === p.id && col.slots.length > 1 && !selItem();
    if (!sel && i !== swapMark) return;
    cellPath(ctx, cells[i], col.round);
    if (i === swapMark) { ctx.fillStyle = '#c6f24e40'; ctx.fill(); }
    ctx.lineWidth = 4; ctx.strokeStyle = ACCENT;
    ctx.setLineDash(i === swapMark ? [14, 10] : []);
    ctx.stroke();
  });
  ctx.setLineDash([]);
  for (const it of col.items) drawItem(ctx, it, W, H);
  const picked = col.free && !selItem() && p && col.slots.find((slot) => slot.id === p.id);
  if (picked) drawFrame(ctx, slotBox(picked, W, H), W, H);
  if (selItem()) drawFrame(ctx, itemBoxAt(selItem(), W, H), W, H);
  fitBox(cv, W, H);
}

function drawStage() {
  const p = cur();
  if (!p) return;
  const edit = S.mode === 'edit';
  $('#ceWrap').hidden = !edit;
  $('#ceCollage').hidden = edit;
  if (!edit) return drawCollage();
  const cv = $('#ceCanvas'), full = drawEdited(p.prev, p.prev.width, p.prev.height, p.ed, null, 1);
  cv.width = full.width; cv.height = full.height;
  cv.getContext('2d').drawImage(full, 0, 0);
  fitBox($('#ceWrap'), cv.width, cv.height);
  placeCrop();
}

function renderStrip() {
  const el = $('#ceStrip');
  el.innerHTML = S.photos.map((p, i) => `<button class="pf-thumb${i === S.cur ? ' on' : ''}" data-i="${i}" title="${esc(p.name)}">
    <canvas width="${THUMB}" height="${THUMB}"></canvas><span class="x" data-x="${i}" title="Remove">×</span></button>`).join('')
    + '<label class="pf-thumb pf-add" title="Add more photos">+<input type="file" id="ceMore" accept="image/*" multiple hidden></label>';
  el.querySelectorAll('canvas').forEach((cv, i) => {
    const src = cutOf(S.photos[i]), side = Math.min(src.width, src.height), ctx = cv.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(src, (src.width - side) / 2, (src.height - side) / 2, side, side, 0, 0, THUMB, THUMB);
  });
}

const chips = (sel, attr, value) => { for (const b of document.querySelectorAll(sel + ' button')) b.classList.toggle('on', b.dataset[attr] === String(value)); };
function slider(sel, value, text) {
  const el = $(sel);
  el.value = value;
  el.nextElementSibling.textContent = text == null ? value : text;
}

let layoutsKey = '';
function renderLayouts() {
  const col = S.col, all = layoutsFor(col.slots.length), key = col.slots.length + '|' + col.shape;
  const el = $('#ceLayouts');
  if (key !== layoutsKey) {
    layoutsKey = key;
    const [w, h] = col.shape >= 1 ? [44, Math.round(44 / col.shape)] : [Math.round(44 * col.shape), 44];
    el.innerHTML = all.map((_, i) => `<button data-layout="${i}" title="Layout ${i + 1}"><canvas width="${w * 2}" height="${h * 2}" style="width:${w}px;height:${h}px"></canvas></button>`).join('');
    el.querySelectorAll('canvas').forEach((cv, i) => {
      const ctx = cv.getContext('2d');
      ctx.fillStyle = '#9097a1';
      for (const c of cellsFor(all[i], cv.width, cv.height, 4)) ctx.fillRect(c.x, c.y, c.w, c.h);
    });
  }
  chips('#ceLayouts', 'layout', clamp(col.layout, 0, all.length - 1));
}

function renderControls() {
  const p = cur(), edit = S.mode === 'edit', col = S.col, n = S.photos.length;
  chips('#ceModes', 'mode', S.mode);
  $('#ceEditPanel').hidden = !edit;
  $('#ceColPanel').hidden = edit;
  $('#ceInfo').textContent = edit ? p.name : `${n} photo${n === 1 ? '' : 's'}`;
  $('#ceHint').textContent = edit
    ? 'Drag the box to choose what to keep. Cropping and turning a photo here also changes how it appears in the collage.'
    : col.free ? 'Drag a photo to move it. The square handle reshapes its frame and the round one turns it. Hold Shift while dragging to slide the picture inside its frame; scroll to zoom it.'
    : n > 1 ? 'Drag a photo to slide it inside its frame, or drop it on another frame to swap the two. Drag the gap between two photos to resize them. Scroll over a photo to zoom it.'
      : 'Add more photos to build a collage: use Add photos, drop them anywhere, or paste.';
  if (edit) {
    chips('#ceAspects', 'a', p.ed.aspect);
    slider('#ceAngle', p.ed.angle, p.ed.angle + '°');
  } else {
    chips('#ceShapes', 'shape', col.shape);
    chips('#ceArrange', 'free', col.free ? 1 : 0);
    $('#ceGridTools').hidden = col.free;
    $('#ceFreeTools').hidden = !col.free;
    $('#ceEven').hidden = weights().even;
    $('#ceGap').parentNode.firstChild.textContent = col.free ? 'Border ' : 'Spacing ';
    renderLayouts();
    slider('#ceGap', col.gap);
    slider('#ceRound', col.round);
    for (const b of document.querySelectorAll('#ceBgs button')) b.classList.toggle('on', b.dataset.color === col.bg);
    $('#ceBg').value = col.bg;
    const slot = col.slots.find((s) => s.id === p.id);
    slider('#ceZoom', Math.round(slot.z * 100));
    $('#ceShuffle').hidden = n < 2 || col.free;
    const it = selItem();
    $('#ceItemEdit').hidden = !it;
    if (it) {
      $('#ceTextTools').hidden = it.type !== 'text';
      if (it.type === 'text') {
        if ($('#ceText').value !== it.text) $('#ceText').value = it.text;
        $('#ceFont').value = it.font;
        chips('#ceStyle', 'style', it.style);
        for (const b of document.querySelectorAll('#ceColors button')) b.classList.toggle('on', b.dataset.color === it.color);
        $('#ceColor').value = it.color;
      }
      slider('#ceItemSize', clamp(Math.round(it.size * 100), 2, 60));
    }
  }
  $('#ceSizes').innerHTML = SIZES[S.mode].map(([v, t]) => `<button data-size="${v}">${t}</button>`).join('');
  chips('#ceSizes', 'size', S.size[S.mode]);
  chips('#ceFormat', 'fmt', S.format);
  $('#ceSave').textContent = S.busy ? 'Saving…' : edit ? 'Save photo' : 'Save collage';
  $('#ceSave').disabled = $('#ceSend').disabled = S.busy;
}

function renderAll() {
  const any = S.photos.length > 0;
  $('#ceDrop').hidden = any;
  $('#ceWork').hidden = !any;
  if (!any) return;
  renderControls();
  drawStage();
  renderStrip();
}

// Redraws after an edit: the picture on the next frame, the thumbnails once the hand has settled.
let frame = 0, stripTimer = 0;
function changed(p) {
  if (p) p.cut = null;
  renderControls();
  cancelAnimationFrame(frame);
  frame = requestAnimationFrame(drawStage);
  clearTimeout(stripTimer);
  stripTimer = setTimeout(renderStrip, 150);
}
const edit = (fn) => { const p = cur(); if (p) { fn(p); changed(p); } };

// ---------- controls ----------

$('#ceAspects').innerHTML = ASPECTS.map(([v, t]) => `<button data-a="${v}">${t}</button>`).join('');
$('#ceShapes').innerHTML = SHAPES.map(([v, t]) => `<button data-shape="${v}">${t}</button>`).join('');
$('#ceBgs').innerHTML = BGS.map((c) => `<button data-color="${c}" style="background:${c}" title="${c}"></button>`).join('')
  + '<input type="color" id="ceBg" title="Any colour">';

$('#ceModes').addEventListener('click', (e) => { if (e.target.dataset.mode) { S.mode = e.target.dataset.mode; renderAll(); } });
$('#ceAspects').addEventListener('click', (e) => { if (e.target.dataset.a) edit((p) => setAspect(p, e.target.dataset.a)); });
$('#ceRotL').onclick = () => edit((p) => rotate(p, -1));
$('#ceRotR').onclick = () => edit((p) => rotate(p, 1));
$('#ceFlipH').onclick = () => edit((p) => flip(p, true));
$('#ceFlipV').onclick = () => edit((p) => flip(p, false));
$('#ceAngle').addEventListener('input', (e) => edit((p) => { p.ed.angle = Number(e.target.value); }));
$('#ceAngle').addEventListener('dblclick', () => edit((p) => { p.ed.angle = 0; }));
$('#ceReset').onclick = () => edit((p) => { p.ed = newEdit(); });

$('#ceShapes').addEventListener('click', (e) => { if (e.target.dataset.shape) { S.col.shape = Number(e.target.dataset.shape); changed(); } });
$('#ceLayouts').addEventListener('click', (e) => {
  const b = e.target.closest('[data-layout]');
  if (!b) return;
  S.col.layout = Number(b.dataset.layout);
  for (const s of S.col.slots) { s.ox = 0; s.oy = 0; } // the frames change shape, so start each photo centred again
  changed();
});
$('#ceArrange').addEventListener('click', (e) => {
  if (e.target.dataset.free == null) return;
  S.col.free = e.target.dataset.free === '1';
  if (S.col.free) framesFromGrid(false); // start from the grid as it stands, then move things freely
  changed();
});
$('#ceEven').onclick = () => { S.col.weights = null; changed(); };
$('#ceScatter').onclick = () => { scatter(); changed(); };
$('#ceTidy').onclick = () => { framesFromGrid(true); changed(); };
$('#ceGap').addEventListener('input', (e) => { S.col.gap = Number(e.target.value); changed(); });
$('#ceRound').addEventListener('input', (e) => { S.col.round = Number(e.target.value); changed(); });
$('#ceBgs').addEventListener('click', (e) => { if (e.target.dataset.color) { S.col.bg = e.target.dataset.color; changed(); } });
$('#ceBgs').addEventListener('input', (e) => { if (e.target.id === 'ceBg') { S.col.bg = e.target.value; changed(); } });
$('#ceZoom').addEventListener('input', (e) => {
  const slot = S.col.slots.find((s) => s.id === (cur() || {}).id);
  if (slot) { slot.z = Number(e.target.value) / 100; changed(); }
});
$('#ceEditThis').onclick = () => { S.mode = 'edit'; renderAll(); };
$('#ceShuffle').onclick = () => {
  const a = S.col.slots, before = a.map((s) => s.id).join();
  for (let tries = 0; tries < 8 && a.map((s) => s.id).join() === before; tries++) {
    for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  }
  for (const s of a) { s.ox = 0; s.oy = 0; }
  changed();
};

$('#ceColors').innerHTML = TEXT_COLORS.map((c) => `<button data-color="${c}" style="background:${c}" title="${c}"></button>`).join('')
  + '<input type="color" id="ceColor" title="Any colour">';
$('#ceStickerPick').innerHTML = STICKERS.map((s) => `<button data-s="${s}">${s}</button>`).join('');
const editItem = (fn) => { const it = selItem(); if (it) { fn(it); changed(); } };
$('#ceAddText').onclick = () => {
  addItem({ type: 'text', text: 'Your text', font: 'impact', color: '#ffffff', style: 'outline', size: 0.1, y: 0.86 });
  $('#ceText').focus();
  $('#ceText').select();
};
$('#ceAddSticker').onclick = () => {
  $('#ceStickerPick').hidden = !$('#ceStickerPick').hidden;
  $('#ceAddSticker').classList.toggle('on', !$('#ceStickerPick').hidden);
};
$('#ceStickerPick').addEventListener('click', (e) => { if (e.target.dataset.s) addItem({ type: 'emoji', text: e.target.dataset.s, size: 0.18 }); });
$('#ceStickerFile').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  let bmp;
  try { bmp = await createImageBitmap(file); } catch { $('#ceMsg').textContent = `Could not open ${file.name} — this browser can't read that format.`; return; }
  const k = Math.min(1, 1400 / Math.max(bmp.width, bmp.height));
  const img = makeCanvas(Math.max(1, Math.round(bmp.width * k)), Math.max(1, Math.round(bmp.height * k)));
  const ix = img.getContext('2d');
  ix.imageSmoothingQuality = 'high';
  ix.drawImage(bmp, 0, 0, img.width, img.height);
  bmp.close();
  addItem({ type: 'image', img, aspect: img.width / img.height, size: 0.3 });
});
$('#ceText').addEventListener('input', (e) => editItem((it) => { it.text = e.target.value; }));
$('#ceFont').addEventListener('change', (e) => editItem((it) => { it.font = e.target.value; }));
$('#ceStyle').addEventListener('click', (e) => { if (e.target.dataset.style) editItem((it) => { it.style = e.target.dataset.style; }); });
$('#ceColors').addEventListener('click', (e) => { if (e.target.dataset.color) editItem((it) => { it.color = e.target.dataset.color; }); });
$('#ceColors').addEventListener('input', (e) => { if (e.target.id === 'ceColor') editItem((it) => { it.color = e.target.value; }); });
$('#ceItemSize').addEventListener('input', (e) => editItem((it) => { it.size = Number(e.target.value) / 100; }));
$('#ceItemDup').onclick = () => { const it = selItem(); if (it) addItem({ ...it, x: Math.min(0.95, it.x + 0.04), y: Math.min(0.95, it.y + 0.04) }); };
function deleteItem() {
  S.col.items = S.col.items.filter((it) => it.id !== S.col.sel);
  S.col.sel = null;
  changed();
}
$('#ceItemDel').onclick = deleteItem;
document.addEventListener('keydown', (e) => {
  if (!isTab() || S.mode !== 'collage' || !selItem() || /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)) return;
  if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); deleteItem(); }
  else if (e.key === 'Escape') { S.col.sel = null; changed(); }
});

$('#ceSizes').addEventListener('click', (e) => { if (e.target.dataset.size) { S.size[S.mode] = Number(e.target.dataset.size); renderControls(); } });
$('#ceFormat').addEventListener('click', (e) => { if (e.target.dataset.fmt) { S.format = e.target.dataset.fmt; renderControls(); } });

$('#ceStrip').addEventListener('click', (e) => {
  if (e.target.dataset.x != null) return removePhoto(Number(e.target.dataset.x));
  const b = e.target.closest('[data-i]');
  if (!b) return;
  S.cur = Number(b.dataset.i);
  renderAll();
});
$('#ceStrip').addEventListener('change', (e) => { if (e.target.id === 'ceMore') addFiles(e.target.files); });
for (const id of ['#ceFile', '#ceAdd']) $(id).addEventListener('change', (e) => { addFiles(e.target.files); e.target.value = ''; });

document.addEventListener('drop', (e) => {
  $('#ceDrop').classList.remove('over');
  if (isTab() && e.dataTransfer) addFiles(e.dataTransfer.files);
});
for (const ev of ['dragenter', 'dragover']) document.addEventListener(ev, () => $('#ceDrop').classList.add('over'));
document.addEventListener('dragleave', () => $('#ceDrop').classList.remove('over'));
document.addEventListener('paste', (e) => {
  if (isTab() && e.clipboardData && e.clipboardData.files.length) addFiles(e.clipboardData.files);
});
window.addEventListener('resize', () => { if (isTab() && S.photos.length) drawStage(); });

// ---------- dragging the crop box ----------

let cropDrag = null;
const cropBox = $('#ceCropBox');
cropBox.addEventListener('pointerdown', (e) => {
  const p = cur();
  if (!p || e.button) return;
  e.preventDefault();
  cropBox.setPointerCapture(e.pointerId);
  cropDrag = { mode: e.target.dataset.c || 'move', x: e.clientX, y: e.clientY, start: { ...p.ed.crop } };
});
cropBox.addEventListener('pointermove', (e) => {
  const p = cur();
  if (!cropDrag || !p) return;
  const r = $('#ceWrap').getBoundingClientRect(), s = cropDrag.start;
  if (cropDrag.mode === 'move') {
    p.ed.crop = { ...s, x: clamp(s.x + (e.clientX - cropDrag.x) / r.width, 0, 1 - s.w), y: clamp(s.y + (e.clientY - cropDrag.y) / r.height, 0, 1 - s.h) };
  } else {
    p.ed.crop = resizeCrop(s, cropDrag.mode, (e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height, lockedRatio(p));
  }
  p.cut = null;
  placeCrop();
});
for (const ev of ['pointerup', 'pointercancel']) cropBox.addEventListener(ev, () => {
  if (!cropDrag) return;
  cropDrag = null;
  renderStrip();
});

// ---------- sliding, swapping and zooming photos in the collage ----------

const collage = $('#ceCollage');
function cellAt(e) {
  const r = collage.getBoundingClientRect();
  const x = (e.clientX - r.left) * collage.width / r.width, y = (e.clientY - r.top) * collage.height / r.height;
  if (S.col.free) return { x, y, i: S.col.slots.indexOf((slotAt(x, y, collage.width, collage.height) || {}).slot) };
  return { x, y, i: collageCells(collage.width, collage.height).findIndex((c) => x >= c.x && x <= c.x + c.w && y >= c.y && y <= c.y + c.h) };
}
let pan = null, itemDrag = null, freeDrag = null, divDrag = null;
collage.addEventListener('pointerdown', (e) => {
  const at = cellAt(e);
  if (e.button) return;
  const hit = itemAt(at.x, at.y, collage.width, collage.height);
  if (hit) { // text and stickers lie on top of the photos, so they are picked up first
    e.preventDefault();
    collage.setPointerCapture(e.pointerId);
    S.col.sel = hit.it.id;
    itemDrag = { it: hit.it, part: hit.part, side: hit.side, x: at.x, y: at.y, start: { ...hit.it } };
    renderControls();
    return drawCollage();
  }
  if (S.col.sel != null) { S.col.sel = null; renderControls(); drawCollage(); }
  if (S.col.free) {
    const got = slotAt(at.x, at.y, collage.width, collage.height), a = S.col.slots;
    if (!got) return;
    e.preventDefault();
    collage.setPointerCapture(e.pointerId);
    a.push(a.splice(a.indexOf(got.slot), 1)[0]); // the photo you touch comes to the front
    S.cur = S.photos.findIndex((p) => p.id === got.slot.id);
    freeDrag = { slot: got.slot, part: e.shiftKey && got.part === 'move' ? 'pan' : got.part, side: got.side, x: at.x, y: at.y,
      start: { ...got.slot.f }, ox: got.slot.ox, oy: got.slot.oy };
    renderControls();
    renderStrip();
    return drawCollage();
  }
  const dv = dividerAt(at.x, at.y, collage.width, collage.height);
  if (dv) {
    e.preventDefault();
    collage.setPointerCapture(e.pointerId);
    divDrag = { ...dv, x: at.x, y: at.y, wa: dv.list[dv.i], wb: dv.list[dv.i + 1] };
    return;
  }
  if (at.i < 0) return;
  e.preventDefault();
  collage.setPointerCapture(e.pointerId);
  const slot = S.col.slots[at.i];
  pan = { i: at.i, x: at.x, y: at.y, ox: slot.ox, oy: slot.oy };
  S.cur = S.photos.findIndex((p) => p.id === slot.id);
  renderControls();
  renderStrip();
  drawCollage();
});
function dragItem(at) {
  const { it, part, start } = itemDrag, W = collage.width, H = collage.height, cx = start.x * W, cy = start.y * H;
  if (part === 'move') {
    it.x = clamp(start.x + (at.x - itemDrag.x) / W, 0, 1);
    it.y = clamp(start.y + (at.y - itemDrag.y) / H, 0, 1);
  } else if (part === 'size') {
    const far = Math.hypot(itemDrag.x - cx, itemDrag.y - cy) || 1;
    it.size = clamp(start.size * Math.hypot(at.x - cx, at.y - cy) / far, 0.02, 1.5);
  } else it.rot = turnTo(cx, cy, at.x, at.y, itemDrag.side);
}
function dragFree(at) {
  const { slot, part, start } = freeDrag, f = slot.f, W = collage.width, H = collage.height, cx = start.x * W, cy = start.y * H;
  const c = Math.cos(-start.rot), s = Math.sin(-start.rot);
  const along = (dx, dy) => [dx * c - dy * s, dx * s + dy * c]; // a movement on screen, as the turned frame sees it
  if (part === 'move') {
    f.x = clamp(start.x + (at.x - freeDrag.x) / W, 0, 1);
    f.y = clamp(start.y + (at.y - freeDrag.y) / H, 0, 1);
  } else if (part === 'size') { // the frame grows and shrinks about its centre
    const [lx, ly] = along(at.x - cx, at.y - cy);
    f.w = clamp(2 * Math.abs(lx) / W, 0.06, 2);
    f.h = clamp(2 * Math.abs(ly) / H, 0.06, 2);
  } else if (part === 'rot') f.rot = turnTo(cx, cy, at.x, at.y, freeDrag.side);
  else {
    const src = cutOf(byId(slot.id)), v = coverOf(src.width, src.height, { w: f.w * W, h: f.h * H }, slot);
    const [lx, ly] = along(at.x - freeDrag.x, at.y - freeDrag.y);
    if (v.slackX > 1) slot.ox = clamp(freeDrag.ox - 2 * lx / v.slackX, -1, 1);
    if (v.slackY > 1) slot.oy = clamp(freeDrag.oy - 2 * ly / v.slackY, -1, 1);
  }
}
function dragDivider(at) {
  const d = divDrag, both = d.a + d.b, least = Math.min(70, both / 4);
  const a = clamp(d.a + (d.alongY ? at.y - d.y : at.x - d.x), least, both - least);
  d.list[d.i] = (d.wa + d.wb) * a / both;
  d.list[d.i + 1] = d.wa + d.wb - d.list[d.i];
  weights().even = false;
}
function hoverCursor(at) {
  const W = collage.width, H = collage.height;
  const hit = itemAt(at.x, at.y, W, H) || (S.col.free && slotAt(at.x, at.y, W, H));
  if (hit) return hit.part === 'size' ? 'nwse-resize' : hit.part === 'rot' ? 'grab' : 'move';
  const dv = !S.col.free && dividerAt(at.x, at.y, W, H);
  return dv ? (dv.alongY ? 'row-resize' : 'col-resize') : '';
}
collage.addEventListener('pointermove', (e) => {
  if (itemDrag) { dragItem(cellAt(e)); slider('#ceItemSize', clamp(Math.round(itemDrag.it.size * 100), 2, 60)); return drawCollage(); }
  if (freeDrag) { dragFree(cellAt(e)); return drawCollage(); }
  if (divDrag) { dragDivider(cellAt(e)); return drawCollage(); }
  if (!pan) { collage.style.cursor = hoverCursor(cellAt(e)); return; }
  const at = cellAt(e), slot = S.col.slots[pan.i];
  swapMark = at.i >= 0 && at.i !== pan.i ? at.i : -1;
  if (swapMark >= 0) { slot.ox = pan.ox; slot.oy = pan.oy; } // about to swap: leave the photo where it was
  else {
    const src = cutOf(byId(slot.id)), v = coverOf(src.width, src.height, collageCells(collage.width, collage.height)[pan.i], slot);
    if (v.slackX > 1) slot.ox = clamp(pan.ox - 2 * (at.x - pan.x) / v.slackX, -1, 1);
    if (v.slackY > 1) slot.oy = clamp(pan.oy - 2 * (at.y - pan.y) / v.slackY, -1, 1);
  }
  drawCollage();
});
for (const ev of ['pointerup', 'pointercancel']) collage.addEventListener(ev, () => {
  itemDrag = null; freeDrag = null;
  if (divDrag) { divDrag = null; renderControls(); }
  if (!pan) return;
  const a = S.col.slots, from = pan.i, to = ev === 'pointerup' ? swapMark : -1;
  pan = null; swapMark = -1;
  if (to >= 0) {
    [a[from], a[to]] = [newSlot(a[to].id), newSlot(a[from].id)];
    S.cur = S.photos.findIndex((p) => p.id === a[to].id);
    renderStrip();
  }
  renderControls();
  drawCollage();
});
collage.addEventListener('wheel', (e) => {
  const at = cellAt(e), hit = itemAt(at.x, at.y, collage.width, collage.height);
  if (hit) { // over text or a sticker the wheel resizes that instead
    e.preventDefault();
    S.col.sel = hit.it.id;
    hit.it.size = clamp(hit.it.size * Math.exp(-e.deltaY * 0.0015), 0.02, 1.5);
    return changed();
  }
  if (at.i < 0) return;
  e.preventDefault();
  const slot = S.col.slots[at.i];
  slot.z = clamp(slot.z * Math.exp(-e.deltaY * 0.0015), 1, 4);
  S.cur = S.photos.findIndex((p) => p.id === slot.id);
  changed();
}, { passive: false });

// ---------- saving ----------

// The finished picture at full quality: each original file is decoded again and drawn with the same routines.
async function exportCanvas() {
  if (S.mode === 'edit') {
    const p = cur(), bmp = await createImageBitmap(p.file);
    try {
      const [ow, oh] = turned(p.ed, bmp.width, bmp.height), long = Math.max(p.ed.crop.w * ow, p.ed.crop.h * oh);
      return drawEdited(bmp, bmp.width, bmp.height, p.ed, p.ed.crop, S.size.edit ? Math.min(1, S.size.edit / long) : 1);
    } finally { bmp.close(); }
  }
  const col = S.col, [W, H] = collageDims(S.size.collage), out = makeCanvas(W, H), ctx = out.getContext('2d');
  ctx.fillStyle = col.bg;
  ctx.fillRect(0, 0, W, H);
  const cells = col.free ? null : collageCells(W, H);
  for (let i = 0; i < col.slots.length; i++) {
    const slot = col.slots[i], p = byId(slot.id), c = cells ? cells[i] : { w: slot.f.w * W, h: slot.f.h * H }, bmp = await createImageBitmap(p.file);
    try {
      const [ow, oh] = turned(p.ed, bmp.width, bmp.height);
      const need = Math.max(c.w / (p.ed.crop.w * ow), c.h / (p.ed.crop.h * oh)) * slot.z; // no point decoding larger than it is shown
      drawSlot(ctx, drawEdited(bmp, bmp.width, bmp.height, p.ed, p.ed.crop, Math.min(1, need)), slot, cells && cells[i], W, H);
    } finally { bmp.close(); }
  }
  for (const it of col.items) drawItem(ctx, it, W, H);
  return out;
}

async function exportBlob() {
  const c = await exportCanvas();
  if (S.format === 'jpeg') { // JPEG has no transparency: put white behind see-through pictures
    const ctx = c.getContext('2d');
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalCompositeOperation = 'destination-over';
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, c.width, c.height);
  }
  const blob = await new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error('the picture is too large to save'))), FORMATS[S.format][0], 0.92));
  return { blob, w: c.width, h: c.height };
}

function outName(count) {
  const ext = FORMATS[S.format][1];
  if (S.mode === 'collage') return count ? `collage${++S.saved > 1 ? '-' + S.saved : ''}${ext}` : 'collage' + ext;
  return (cur().name.replace(/\.[^.]+$/, '').replace(/[\\/:*?"<>|]+/g, '_').trim() || 'photo') + '-edited' + ext;
}

function download(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60e3);
}

async function save(toFilters) {
  if (S.busy || !cur()) return;
  S.busy = true;
  renderControls();
  $('#ceSaveMsg').textContent = '';
  try {
    const { blob, w, h } = await exportBlob(), name = outName(!toFilters);
    if (toFilters) {
      await window.photoFiltersAdd([new File([blob], name, { type: blob.type })]);
      window.setTab('photos');
    } else {
      download(blob, name);
      $('#ceSaveMsg').textContent = `Saved ${name} — ${w} × ${h} px, ${(blob.size / 1048576).toFixed(blob.size < 1048576 ? 2 : 1)} MB.`;
    }
  } catch (e) {
    $('#ceSaveMsg').textContent = 'Could not save: ' + e.message;
  }
  S.busy = false;
  renderControls();
}
$('#ceSave').onclick = () => save(false);
$('#ceSend').onclick = () => save(true);
})();
