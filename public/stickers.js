'use strict';
// Text and stickers laid over a still picture, shared by the Photo filters and Collage & crop tabs.
// FONTS, EMOJI_FONT, STICKERS and DRAWN are the GIF tab's own (app.js), so every tab offers the same choices.
// An item sits at a fraction of the picture's width and height and is sized against its shorter side,
// so it lands in the same place whatever size the picture is saved at.

window.Stickers = (() => {
const HANDLE = 13, ROT_ARM = 46, ACCENT = '#c6f24e'; // handle sizes are in screen pixels; `u` below is picture pixels per screen pixel
const mctx = document.createElement('canvas').getContext('2d');
const fontOf = (it, px) => (it.type === 'emoji' ? `${px}px ${EMOJI_FONT}` : (FONTS[it.font] || FONTS.impact)(px));
const isDark = (hex) => {
  const n = parseInt(hex.slice(1), 16);
  return ((n >> 16) * 0.299 + ((n >> 8) & 255) * 0.587 + (n & 255) * 0.114) < 110;
};

function itemBox(it, W, H) {
  const px = it.size * Math.min(W, H);
  if (it.type === 'image' || it.type === 'blur') return { w: px * it.aspect, h: px, px };
  mctx.font = fontOf(it, px);
  const lines = it.type === 'emoji' ? [it.text] : (it.text || ' ').split('\n');
  const tw = Math.max(px * 0.3, ...lines.map((l) => mctx.measureText(l).width));
  const lh = px * 1.18, pad = it.type === 'emoji' ? 0 : px * (it.style === 'box' ? 0.32 : 0.12);
  return { w: tw + pad * 2, h: lines.length * lh + pad * (it.style === 'box' ? 1.2 : 2), px, lines, lh };
}

// Mask: how much of an item is hidden from each side (left, top, right, bottom). The sides are those of
// the mask's own box, which is square to the picture at the angle the item had when masking began and
// just large enough to hold the item; `it.mr` is how far that box is turned from the item. So turning
// an item before masking it chooses the angle of the cut, and afterwards the cut turns with the item.
const MASK = ['cl', 'ct', 'cr', 'cb'], MASK_COLOR = '#4dd2ff';
const masked = (it) => MASK.some((p) => it[p] > 0);
const clearMask = (it) => { for (const p of MASK) it[p] = 0; it.mr = 0; };
// Called when masking begins: a fresh mask is squared to the picture; one already made keeps its angle.
const startMask = (it) => { if (!masked(it)) it.mr = -it.rot; };
// The mask's box for an item's box: the same centre, turned by `it.mr`, holding the whole item.
function maskBox(b, it) {
  const a = it.mr || 0, c = Math.abs(Math.cos(a)), s = Math.abs(Math.sin(a));
  return { ...b, w: b.w * c + b.h * s, h: b.w * s + b.h * c, rot: (b.rot || 0) + a };
}
// The part of a box its mask leaves showing, as [x, y, w, h] around the centre; a side that is not masked is left open.
function maskRect(b, it) {
  const far = 1e5;
  const x0 = it.cl > 0 ? -b.w / 2 + it.cl * b.w : -far, x1 = it.cr > 0 ? b.w / 2 - it.cr * b.w : far;
  const y0 = it.ct > 0 ? -b.h / 2 + it.ct * b.h : -far, y1 = it.cb > 0 ? b.h / 2 - it.cb * b.h : far;
  return [x0, y0, Math.max(0, x1 - x0), Math.max(0, y1 - y0)];
}
// Where the four mask handles sit, in the box's own frame: [side, x, y].
const maskHandles = (b, it) => [['cl', -b.w / 2 + (it.cl || 0) * b.w, 0], ['cr', b.w / 2 - (it.cr || 0) * b.w, 0],
  ['ct', 0, -b.h / 2 + (it.ct || 0) * b.h], ['cb', 0, b.h / 2 - (it.cb || 0) * b.h]];

// `ghost` (while its mask is being set) leaves the hidden part faintly visible.
// A lasso blur (type 'blur') has no picture of its own: it blurs whatever is already on the canvas inside its outline.
function drawItem(ctx, it, W, H, ghost) {
  if (ghost && masked(it) && it.type !== 'blur') {
    ctx.save();
    ctx.globalAlpha *= 0.25;
    drawItem(ctx, { ...it, cl: 0, ct: 0, cr: 0, cb: 0 }, W, H);
    ctx.restore();
  }
  const b = itemBox(it, W, H);
  ctx.save();
  ctx.translate(it.x * W, it.y * H);
  ctx.rotate(it.rot);
  ctx.imageSmoothingQuality = 'high';
  if (masked(it)) { // only the unmasked part is drawn
    ctx.rotate(it.mr || 0);
    ctx.beginPath();
    ctx.rect(...maskRect(maskBox(b, it), it));
    ctx.rotate(-(it.mr || 0));
    ctx.clip();
  }
  if (it.type === 'blur') {
    const m = ctx.getTransform();
    Lasso.blur(ctx, it.poly, b.w, b.h, Lasso.frac(it.blur) * Math.min(W, H) * Math.sqrt(Math.abs(m.a * m.d - m.b * m.c)));
  } else if (it.type === 'image') ctx.drawImage(it.img, -b.w / 2, -b.h / 2, b.w, b.h);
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
function rotSide(b, W, H, u = 1) {
  const d = b.h / 2 + ROT_ARM * u, x = b.cx + Math.sin(b.rot) * d, y = b.cy - Math.cos(b.rot) * d, m = HANDLE * u;
  return x < m || y < m || x > W - m || y > H - m ? 1 : -1;
}
// With `mask` (the item whose mask is being set) the frame is the mask's box, with a handle on each side at the mask's edge, and nothing else.
// `shape` is the outline of a lasso blur, drawn inside the frame so it can be told from the picture.
function drawFrame(ctx, b, W, H, u = 1, mask, shape) {
  const hd = HANDLE * u, arm = ROT_ARM * u;
  if (shape) {
    ctx.save();
    ctx.translate(b.cx, b.cy);
    ctx.rotate(b.rot);
    Lasso.outline(ctx, shape, b.w, b.h, u);
    ctx.restore();
  }
  if (mask) b = maskBox(b, mask);
  ctx.save();
  ctx.translate(b.cx, b.cy);
  ctx.rotate(b.rot);
  ctx.lineWidth = 3 * u;
  for (const [color, dash] of [['#000000a0', []], [ACCENT, [10 * u, 8 * u]]]) {
    ctx.strokeStyle = color; ctx.setLineDash(dash);
    ctx.strokeRect(-b.w / 2, -b.h / 2, b.w, b.h);
  }
  ctx.setLineDash([]);
  if (mask) {
    ctx.fillStyle = MASK_COLOR; ctx.strokeStyle = '#06222c';
    for (const [, x, y] of maskHandles(b, mask)) { ctx.beginPath(); ctx.rect(x - hd * 0.8, y - hd * 0.8, hd * 1.6, hd * 1.6); ctx.fill(); ctx.stroke(); }
    return ctx.restore();
  }
  const side = rotSide(b, W, H, u);
  ctx.beginPath(); ctx.moveTo(0, side * b.h / 2); ctx.lineTo(0, side * (b.h / 2 + arm)); ctx.stroke();
  ctx.fillStyle = ACCENT; ctx.strokeStyle = '#141a00';
  ctx.beginPath(); ctx.arc(0, side * (b.h / 2 + arm), hd, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
  ctx.beginPath(); ctx.rect(b.w / 2 - hd, b.h / 2 - hd, hd * 2, hd * 2); ctx.fill(); ctx.stroke();
  ctx.restore();
}
// Which part of a box a point touches: a handle (when they are showing), the body, or nothing.
// With `mask` the handles are the four mask ones, and the body is held but cannot be moved ('lock').
function boxHit(b, x, y, W, H, handles, u = 1, mask) {
  if (mask) b = maskBox(b, mask);
  const dx = x - b.cx, dy = y - b.cy, c = Math.cos(-b.rot), s = Math.sin(-b.rot), lx = dx * c - dy * s, ly = dx * s + dy * c;
  if (mask) {
    const near = maskHandles(b, mask).find(([, hx, hy]) => Math.hypot(lx - hx, ly - hy) <= HANDLE * 1.8 * u);
    return near ? { part: near[0] } : Math.abs(lx) <= b.w / 2 && Math.abs(ly) <= b.h / 2 ? { part: 'lock' } : null;
  }
  if (handles) {
    const reach = HANDLE * 1.8 * u, side = rotSide(b, W, H, u);
    if (Math.hypot(lx, ly - side * (b.h / 2 + ROT_ARM * u)) <= reach) return { part: 'rot', side };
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
function itemAt(items, sel, x, y, W, H, u = 1, masking) {
  if (sel) {
    const h = boxHit(itemBoxAt(sel, W, H), x, y, W, H, true, u, masking ? sel : null);
    if (h && h.part !== 'move') return { it: sel, ...h };
  }
  for (let i = items.length - 1; i >= 0; i--) if (boxHit(itemBoxAt(items[i], W, H), x, y, W, H, false)) return { it: items[i], part: 'move' };
  return null;
}

// Moves, resizes or turns an item as its drag (`d`: the item, the part held, where the drag began and the item as it was then) reaches `at`.
function dragTo(d, at, W, H) {
  const { it, part, start } = d, cx = start.x * W, cy = start.y * H;
  if (part === 'lock') return;
  if (MASK.includes(part)) { // a mask handle sets how much is hidden from its side, measured in the item's own (turned) frame
    const b = maskBox(itemBox(it, W, H), it), c = Math.cos(it.rot + (it.mr || 0)), s = Math.sin(it.rot + (it.mr || 0)), lim = (v, other) => Math.min(0.98 - (it[other] || 0), Math.max(0, v));
    const fx = ((at.x - cx) * c + (at.y - cy) * s) / b.w + 0.5, fy = ((at.y - cy) * c - (at.x - cx) * s) / b.h + 0.5;
    if (part === 'cl') it.cl = lim(fx, 'cr');
    if (part === 'cr') it.cr = lim(1 - fx, 'cl');
    if (part === 'ct') it.ct = lim(fy, 'cb');
    if (part === 'cb') it.cb = lim(1 - fy, 'ct');
    return;
  }
  if (part === 'move') {
    it.x = Math.min(1, Math.max(0, start.x + (at.x - d.x) / W));
    it.y = Math.min(1, Math.max(0, start.y + (at.y - d.y) / H));
  } else if (part === 'size') {
    const far = Math.hypot(d.x - cx, d.y - cy) || 1;
    it.size = Math.min(1.5, Math.max(0.02, start.size * Math.hypot(at.x - cx, at.y - cy) / far));
  } else it.rot = turnTo(cx, cy, at.x, at.y, d.side);
}

// The sticker picker: every emoji, then the drawn ones. `onPick` hands the chosen one, as the start of an
// item, to `add`; `size` is how large an emoji starts out (drawn stickers start a little larger).
const pickerHtml = () => STICKERS.map((s) => `<button data-s="${s}">${s}</button>`).join('') +
  Object.keys(DRAWN).map((n) => `<button data-d="${n}" title="${n}"><img src="${drawnUrl(n)}" alt="${n}" draggable="false"></button>`).join('');
function onPick(e, size, add) {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.dataset.s) return add({ type: 'emoji', text: b.dataset.s, size });
  const img = new Image();
  img.onload = () => add({ type: 'image', img, aspect: img.naturalWidth / img.naturalHeight, size: size * 1.3 });
  img.src = drawnUrl(b.dataset.d);
}
// The user's own picture as a sticker, kept no larger than it will ever need to be drawn.
async function fromFile(file) {
  const bmp = await createImageBitmap(file);
  const k = Math.min(1, 1400 / Math.max(bmp.width, bmp.height));
  const img = document.createElement('canvas');
  img.width = Math.max(1, Math.round(bmp.width * k)); img.height = Math.max(1, Math.round(bmp.height * k));
  const ix = img.getContext('2d');
  ix.imageSmoothingQuality = 'high';
  ix.drawImage(bmp, 0, 0, img.width, img.height);
  bmp.close();
  return { type: 'image', img, aspect: img.width / img.height, size: 0.3 };
}

// The pointer to show over a part of an item.
const cursorOf = (part) => ({ size: 'nwse-resize', rot: 'grab', move: 'move', cl: 'ew-resize', cr: 'ew-resize', ct: 'ns-resize', cb: 'ns-resize', lock: 'default' }[part] || '');

return { drawItem, itemBoxAt, drawFrame, boxHit, turnTo, itemAt, dragTo, pickerHtml, onPick, fromFile, masked, clearMask, startMask, cursorOf };
})();
