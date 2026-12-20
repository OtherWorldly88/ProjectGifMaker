'use strict';
// Lasso blur, shared by the GIFs, Photo filters and Video editor tabs. The user draws a loop freehand
// around something; what is inside is blurred. A finished loop is kept as a box (centre and size, which
// each tab stores in its own units) and the outline as fractions of that box, from -0.5 to 0.5 each way,
// so it can be moved, resized and turned like any sticker.

window.Lasso = (() => {
const MAX_POINTS = 160;

// How strong a blur is: the setting runs from 5 to 100, and the blur's radius is this fraction of the picture's short side.
const DEFAULT = 40;
const frac = (strength) => (strength || DEFAULT) * 0.0008;

// A drawn loop as a shape: points closer together than `gap` are dropped and a very long loop is thinned.
// Gives null for a loop too small (under `min` across) to be anything but a slip of the hand.
function shape(pts, gap, min) {
  let out = [];
  for (const p of pts) {
    const q = out[out.length - 1];
    if (!q || Math.hypot(p[0] - q[0], p[1] - q[1]) >= gap) out.push(p);
  }
  if (out.length > MAX_POINTS) {
    const step = out.length / MAX_POINTS;
    out = Array.from({ length: MAX_POINTS }, (_, i) => out[Math.floor(i * step)]);
  }
  if (out.length < 3) return null;
  const xs = out.map((p) => p[0]), ys = out.map((p) => p[1]);
  const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
  const w = x1 - x0, h = y1 - y0;
  let area = 0; // a stroke that never opens into a loop encloses next to nothing
  out.forEach((p, i) => { const q = out[(i + 1) % out.length]; area += p[0] * q[1] - q[0] * p[1]; });
  if (w < min || h < min || Math.abs(area) / 2 < 0.06 * w * h) return null;
  const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
  return { cx, cy, w, h, poly: out.map((p) => [+((p[0] - cx) / w).toFixed(4), +((p[1] - cy) / h).toFixed(4)]) };
}

// The outline as a path around the origin, for a box w by h.
function trace(ctx, poly, w, h) {
  ctx.beginPath();
  poly.forEach((p, i) => ctx[i ? 'lineTo' : 'moveTo'](p[0] * w, p[1] * h));
  ctx.closePath();
}

// The shape filled in white: the picture of a blur that the server cuts the blurred frame out with.
function fill(ctx, poly, w, h) {
  trace(ctx, poly, w, h);
  ctx.fillStyle = '#fff';
  ctx.fill();
}

// A dashed line around the shape, so a selected blur can be told from the picture. `u` is the width of one screen pixel.
function outline(ctx, poly, w, h, u) {
  ctx.save();
  trace(ctx, poly, w, h);
  ctx.lineWidth = 1.5 * u;
  ctx.lineJoin = 'round';
  ctx.strokeStyle = '#000000b0'; ctx.setLineDash([]); ctx.stroke();
  ctx.strokeStyle = '#ffffff'; ctx.setLineDash([6 * u, 5 * u]); ctx.stroke();
  ctx.restore();
}

// The loop while it is being drawn, in whatever units `pts` are in.
function draft(ctx, pts, u) {
  if (pts.length < 2) return;
  ctx.save();
  ctx.beginPath();
  pts.forEach((p, i) => ctx[i ? 'lineTo' : 'moveTo'](p[0], p[1]));
  ctx.lineJoin = ctx.lineCap = 'round';
  ctx.fillStyle = '#4dd2ff30'; ctx.fill();
  ctx.lineWidth = 3 * u; ctx.strokeStyle = '#000000b0'; ctx.stroke();
  ctx.lineWidth = 1.5 * u; ctx.strokeStyle = '#4dd2ff'; ctx.setLineDash([6 * u, 5 * u]); ctx.stroke();
  ctx.restore();
}

// Blurs what lies inside the shape. `ctx` is already moved and turned to the shape's own frame; `sigma`
// is the blur's radius in the canvas's own pixels. What gets blurred is `src`: a picture and the place it
// takes on the canvas ({ img, x, y, w, h } in canvas pixels), or the canvas's own contents when left out.
// The part needed is copied out with room to spare and its edges are carried outward past the picture's
// border, so a blur at the very edge is as strong as one in the middle and nothing sharp shows through.
const spare = document.createElement('canvas');
function blur(ctx, poly, w, h, sigma, src) {
  const cv = ctx.canvas, m = ctx.getTransform();
  const s = src || { img: cv, x: 0, y: 0, w: cv.width, h: cv.height };
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const p of poly) {
    const X = m.a * p[0] * w + m.c * p[1] * h + m.e, Y = m.b * p[0] * w + m.d * p[1] * h + m.f;
    x0 = Math.min(x0, X); x1 = Math.max(x1, X); y0 = Math.min(y0, Y); y1 = Math.max(y1, Y);
  }
  sigma = Math.max(0.5, sigma);
  const pad = Math.ceil(sigma * 3) + 2;
  x0 = Math.max(Math.floor(x0), 0) - pad; y0 = Math.max(Math.floor(y0), 0) - pad;
  x1 = Math.min(Math.ceil(x1), cv.width) + pad; y1 = Math.min(Math.ceil(y1), cv.height) + pad;
  const bw = x1 - x0, bh = y1 - y0;
  if (bw <= 2 * pad || bh <= 2 * pad || bw * bh > 6e7) return;
  // The part of the copy that the picture really covers.
  const ax = Math.max(0, Math.ceil(s.x) - x0), ay = Math.max(0, Math.ceil(s.y) - y0);
  const bx = Math.min(bw, Math.floor(s.x + s.w) - x0), by = Math.min(bh, Math.floor(s.y + s.h) - y0);
  if (bx - ax < 1 || by - ay < 1) return;
  if (spare.width < bw || spare.height < bh) { spare.width = Math.max(spare.width, bw); spare.height = Math.max(spare.height, bh); }
  const sc = spare.getContext('2d');
  sc.setTransform(1, 0, 0, 1, 0, 0);
  sc.save();
  sc.beginPath(); sc.rect(0, 0, bw, bh); sc.clip();
  sc.clearRect(0, 0, bw, bh);
  const iw = s.img.videoWidth || s.img.naturalWidth || s.img.width, ih = s.img.videoHeight || s.img.naturalHeight || s.img.height;
  sc.drawImage(s.img, 0, 0, iw, ih, s.x - x0, s.y - y0, s.w, s.h);
  if (ax > 0) sc.drawImage(spare, ax, 0, 1, bh, 0, 0, ax, bh);
  if (bx < bw) sc.drawImage(spare, bx - 1, 0, 1, bh, bx, 0, bw - bx, bh);
  if (ay > 0) sc.drawImage(spare, 0, ay, bw, 1, 0, 0, bw, ay);
  if (by < bh) sc.drawImage(spare, 0, by - 1, bw, 1, 0, by, bw, bh - by);
  sc.restore();
  ctx.save();
  trace(ctx, poly, w, h);
  ctx.clip();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  if (typeof ctx.filter === 'string') {
    ctx.filter = `blur(${sigma.toFixed(2)}px)`;
    ctx.drawImage(spare, 0, 0, bw, bh, x0, y0, bw, bh);
  } else { // a browser with no canvas filters: shrunk small and enlarged again, which smears it much the same
    const k = Math.max(1, sigma * 1.6), tw = Math.max(1, Math.round(bw / k)), th = Math.max(1, Math.round(bh / k));
    const tiny = document.createElement('canvas');
    tiny.width = tw; tiny.height = th;
    const tc = tiny.getContext('2d');
    tc.imageSmoothingQuality = 'high';
    tc.drawImage(spare, 0, 0, bw, bh, 0, 0, tw, th);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(tiny, 0, 0, tw, th, x0, y0, bw, bh);
  }
  ctx.restore();
}

// Collects a loop from the pointer on `el`. `point(e)` turns a pointer event into a point; `armed()` says
// whether a press should start a loop; `on.draw(pts)` is called as it grows and `on.done(pts)` when the
// pointer lifts (or `on.done(null)` if the press was lost).
function capture(el, point, armed, on) {
  let pts = null;
  el.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || !armed()) return;
    e.preventDefault();
    e.stopImmediatePropagation(); // the tab's own handling of a press is skipped while a loop is drawn
    try { el.setPointerCapture(e.pointerId); } catch { /* a pointer that is already gone */ }
    pts = [point(e)];
    on.draw(pts);
  }, true);
  el.addEventListener('pointermove', (e) => {
    if (!pts) return;
    e.stopImmediatePropagation();
    pts.push(point(e));
    on.draw(pts);
  }, true);
  const end = (ok) => (e) => {
    if (!pts) return;
    e.stopImmediatePropagation();
    const done = pts;
    pts = null;
    on.done(ok ? done : null);
  };
  el.addEventListener('pointerup', end(true), true);
  el.addEventListener('pointercancel', end(false), true);
  return { get drawing() { return !!pts; } };
}

return { DEFAULT, frac, shape, trace, fill, outline, draft, blur, capture };
})();
