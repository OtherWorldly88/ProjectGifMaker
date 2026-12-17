'use strict';
// Photo animation tab: still photos are put in order and turned into an animation — a fade, wipe, slide
// or slow zoom from one photo to the next, or a checkerboard whose squares appear and disappear. The
// Other styles take the photo to pieces on the way: tiles that flip, scatter or swap places, sliding
// strips, blocks, dots and a glitch. The
// preview is drawn in the browser. Whatever the style, the animation is a run of pictures, each held for
// some frames and then dissolved into the next over some more; the last leads back into the first so the
// result loops. To carry on, the pictures go to the server one by one with their timing, and it makes the
// working clip that the GIFs tab opens like any video.
// This file shares app.js's globals ($, clamp, esc, fmtTime, api, openVideo, resetToDrop, setSelection, S).

(() => {
const FPS = 30, MAX_SECONDS = 60, MAX_PICTURES = 1500, MAX_PHOTOS = 300, MAX_GRID = 16;
const SHAPES = [['Original', 0], ['1:1', 1], ['4:3', 4 / 3], ['16:9', 16 / 9], ['4:5', 0.8], ['9:16', 9 / 16]];
const SIZES = [480, 720, 1080];
const DIRS = { r: [1, 0], l: [-1, 0], d: [0, 1], u: [0, -1] };

const Q = {
  photos: [], nextId: 1,
  shape: 0, size: 720, fit: 'fill', bg: '#000000',
  style: 'slides',
  times: { slides: { hold: 1, fade: 0.5 }, wipe: { hold: 1.5, fade: 0.6 }, slide: { hold: 1.5, fade: 0.5 }, zoom: { hold: 2.5, fade: 0.8 }, checker: { hold: 0.6, fade: 0.4 },
    flip: { hold: 1.5, fade: 1 }, scatter: { hold: 1.5, fade: 1.4 }, shuffle: { hold: 1.5, fade: 1.6 }, blinds: { hold: 1.5, fade: 0.8 },
    pixel: { hold: 1.5, fade: 1 }, dots: { hold: 1.5, fade: 1.2 }, glitch: { hold: 1.5, fade: 0.6 } },
  dir: 'r', soft: 15, zoom: 'in', amount: 15, strips: 8, dots: 14,
  cols: 4, rows: 4, rowsAuto: true, count: 4, order: 'random', seed: 1, stay: false, swap: 'round', gap: 0, ghost: 0, behind: 'color',
  custom: [], customGrid: '', sel: 0, // the steps picked by hand: { cells, photo } where photo is a photo's id, or 0 to take them in turn
  playing: true, t: 0, busy: false, building: false, progress: 0, error: '',
};
// The pictures of the animation in order: { hold, fade, paint(x, W, H, small) }, in frames. A checkerboard's
// also carry their squares and photo ({ cells, photo }).
let ST = [], AT = [], TOTAL = 0;
let dirty = true;

const cvs = $('#sqCanvas'), ctx = cvs.getContext('2d');
const isOpen = () => document.body.dataset.tab === 'anim' && !$('#seq').hidden;
const isChecker = () => Q.style === 'checker';
const isCustom = () => isChecker() && Q.order === 'custom';
const picking = () => isCustom() && !Q.playing;
const even = (n) => Math.max(16, Math.round(n / 2) * 2);
const ease = (p) => p * p * (3 - 2 * p);
const makeCanvas = (w, h) => Object.assign(document.createElement('canvas'), { width: w, height: h });
const isPhoto = (f) => /^image\//.test(f.type) || /\.(jpe?g|png|webp|bmp|avif|gif)$/i.test(f.name);

// ---------- drawing ----------

function dims() {
  const p = Q.photos[0];
  const ar = clamp(Q.shape || (p ? p.w / p.h : 1), 1 / 3, 3);
  return ar >= 1 ? { W: Q.size, H: even(Q.size / ar) } : { W: even(Q.size * ar), H: Q.size };
}

function putPhoto(x, W, H, i, zoom = 1, small = false) {
  const p = Q.photos[i];
  if (!p) return;
  const s = (Q.fit === 'fill' ? Math.max(W / p.w, H / p.h) : Math.min(W / p.w, H / p.h)) * zoom;
  x.imageSmoothingQuality = 'high';
  x.drawImage(small ? p.thumb : p.bmp, (W - p.w * s) / 2, (H - p.h * s) / 2, p.w * s, p.h * s);
}

// A whole picture of one photo over the background.
function drawPhoto(x, W, H, i, zoom = 1, small = false) {
  x.globalAlpha = 1;
  x.fillStyle = Q.bg;
  x.fillRect(0, 0, W, H);
  putPhoto(x, W, H, i, zoom, small);
}

const spares = [];
function scratch(W, H, k = 0) {
  const c = spares[k] || (spares[k] = makeCanvas(W, H));
  if (c.width !== W || c.height !== H) { c.width = W; c.height = H; }
  return c;
}

// Photo `b` sweeping across photo `a`; `p` runs from 0 to 1.
function drawWipe(x, W, H, a, b, p) {
  drawPhoto(x, W, H, a);
  const [dx, dy] = DIRS[Q.dir], len = dx ? W : H, soft = Q.soft / 100 * len;
  const s = scratch(W, H), sx = s.getContext('2d');
  drawPhoto(sx, W, H, b);
  if (soft >= 1) {
    // `b` is solid up to the edge and thins out over the soft part beyond it.
    const e = p * (len + soft) - soft, back = dx + dy < 0;
    const at = (v) => (back ? len - v : v);
    const g = dx ? sx.createLinearGradient(at(e), 0, at(e + soft), 0) : sx.createLinearGradient(0, at(e), 0, at(e + soft));
    g.addColorStop(0, '#000');
    g.addColorStop(1, '#0000');
    sx.globalCompositeOperation = 'destination-in';
    sx.fillStyle = g;
    sx.fillRect(0, 0, W, H);
    sx.globalCompositeOperation = 'source-over';
    x.drawImage(s, 0, 0);
    return;
  }
  const e = Math.round(p * len);
  x.save();
  x.beginPath();
  if (dx > 0) x.rect(0, 0, e, H); else if (dx < 0) x.rect(W - e, 0, e, H); else if (dy > 0) x.rect(0, 0, W, e); else x.rect(0, H - e, W, e);
  x.clip();
  x.drawImage(s, 0, 0);
  x.restore();
}

// Photo `b` pushing photo `a` out of the picture.
function drawSlide(x, W, H, a, b, p) {
  const [dx, dy] = DIRS[Q.dir], len = dx ? W : H, off = Math.round(p * len);
  x.globalAlpha = 1;
  x.fillStyle = Q.bg;
  x.fillRect(0, 0, W, H);
  for (const [i, o] of [[a, off], [b, off - len]]) {
    x.save();
    x.translate(dx * o, dy * o);
    x.beginPath();
    x.rect(0, 0, W, H);
    x.clip();
    drawPhoto(x, W, H, i);
    x.restore();
  }
}

function zoomOf(i, u) {
  const out = Q.zoom === 'out' || (Q.zoom === 'both' && i % 2 === 1);
  return 1 + Q.amount / 100 * (out ? 1 - u : u);
}

// One picture of a checkerboard step: its squares of its photo, over the fill. While squares are being
// picked (`plain`) the fill is always the faint photo, so there is something to aim at.
function drawKey(x, W, H, step, { small = false, plain = false } = {}) {
  x.globalAlpha = 1;
  x.fillStyle = Q.bg;
  x.fillRect(0, 0, W, H);
  const n = Q.photos.length;
  if (!step.cells) return putPhoto(x, W, H, step.photo, 1, small);
  const g = Math.round(Q.gap / 1000 * Math.min(W, H)), g0 = g >> 1, g1 = g - g0;
  const squares = (cells, photo) => {
    if (!cells.length) return;
    x.save();
    x.beginPath();
    for (const i of cells) {
      const c = i % Q.cols, r = Math.floor(i / Q.cols);
      const x0 = Math.round(c * W / Q.cols) + g0, x1 = Math.round((c + 1) * W / Q.cols) - g1;
      const y0 = Math.round(r * H / Q.rows) + g0, y1 = Math.round((r + 1) * H / Q.rows) - g1;
      if (x1 > x0 && y1 > y0) x.rect(x0, y0, x1 - x0, y1 - y0);
    }
    x.clip();
    putPhoto(x, W, H, photo, 1, small);
    x.restore();
  };
  if (!plain && Q.behind !== 'color' && n > 1) {
    // The hidden squares show other photos, so no fill is left.
    const shown = new Set(step.cells), groups = new Map();
    for (let i = 0; i < Q.cols * Q.rows; i++) {
      if (shown.has(i)) continue;
      const k = Q.behind === 'next' ? 0 : (Math.imul(i + 1 + Q.seed, 2654435761) >>> 16) % (n - 1);
      const photo = (step.photo + 1 + k) % n;
      if (!groups.has(photo)) groups.set(photo, []);
      groups.get(photo).push(i);
    }
    for (const [photo, cells] of groups) squares(cells, photo);
  } else {
    const ghost = plain ? Math.max(0.3, Q.ghost / 100) : Q.ghost / 100;
    if (ghost > 0) {
      x.globalAlpha = ghost;
      putPhoto(x, W, H, step.photo, 1, small);
      x.globalAlpha = 1;
    }
  }
  squares(step.cells, step.photo);
}

// ---------- photos in pieces ----------
// These take a whole picture of each photo and cut it up. `q` runs from 0 to 1 over the change from
// photo `a` to photo `b`; with one photo they are the same, and the photo comes apart and back together.

const plates = new Map();
function plate(i, W, H) {
  let c = plates.get(i);
  if (!c || c.width !== W || c.height !== H) {
    if (plates.size >= 4) plates.delete(plates.keys().next().value);
    c = makeCanvas(W, H);
    drawPhoto(c.getContext('2d'), W, H, i);
    plates.set(i, c);
  }
  return c;
}

function wipeClean(x, W, H) {
  x.globalAlpha = 1;
  x.fillStyle = Q.bg;
  x.fillRect(0, 0, W, H);
}

// The squares of the grid as [x, y, width, height].
function tiles(W, H) {
  const out = [];
  for (let r = 0; r < Q.rows; r++) {
    for (let c = 0; c < Q.cols; c++) {
      const x0 = Math.round(c * W / Q.cols), y0 = Math.round(r * H / Q.rows);
      out.push([x0, y0, Math.round((c + 1) * W / Q.cols) - x0, Math.round((r + 1) * H / Q.rows) - y0]);
    }
  }
  return out;
}
const lerp = (a, b, t) => a + (b - a) * t;

// Tiles turn over one after another, with the next photo on their backs.
function drawFlip(x, W, H, a, b, q) {
  const A = plate(a, W, H), B = plate(b, W, H), [dx, dy] = DIRS[Q.dir];
  wipeClean(x, W, H);
  tiles(W, H).forEach(([tx, ty, tw, th], i) => {
    let pos = dx ? (i % Q.cols + 0.5) / Q.cols : (Math.floor(i / Q.cols) + 0.5) / Q.rows;
    if (dx + dy < 0) pos = 1 - pos;
    const t = ease(clamp(q * 1.6 - pos * 0.6, 0, 1)), k = Math.abs(Math.cos(Math.PI * t));
    if (k < 0.01) return;
    const box = dx ? [tx + tw * (1 - k) / 2, ty, tw * k, th] : [tx, ty + th * (1 - k) / 2, tw, th * k];
    x.drawImage(t < 0.5 ? A : B, tx, ty, tw, th, ...box);
    if (k < 0.99) { // a tile seen edge-on is in shadow
      x.fillStyle = `rgba(0,0,0,${((1 - k) * 0.45).toFixed(3)})`;
      x.fillRect(...box);
    }
  });
}

// Tiles fly apart, then the next photo's fly in and settle.
function drawScatter(x, W, H, a, b, q, parts) {
  const out = q < 0.5, u = out ? q * 2 : q * 2 - 1, src = plate(out ? a : b, W, H), far = Math.hypot(W, H) * 0.6;
  wipeClean(x, W, H);
  tiles(W, H).forEach(([tx, ty, tw, th], i) => {
    const m = parts[i], v = clamp((u - m.delay) / 0.7, 0, 1), t = out ? v * v : (1 - v) * (1 - v); // how far from home
    if (t >= 1) return;
    x.save();
    x.globalAlpha = 1 - t * t;
    x.translate(tx + tw / 2 + Math.cos(m.ang) * far * m.far * t, ty + th / 2 + Math.sin(m.ang) * far * m.far * t);
    x.rotate(m.rot * t);
    x.scale(1 - 0.4 * t, 1 - 0.4 * t);
    x.drawImage(src, tx, ty, tw, th, -tw / 2, -th / 2, tw, th);
    x.restore();
  });
  x.globalAlpha = 1;
}

// Tiles swap places until the photo is scrambled, turn into the next photo, and find their way home.
function drawShuffle(x, W, H, a, b, q, perm) {
  const T = tiles(W, H), w = ease(clamp(Math.min(q, 1 - q) / 0.4, 0, 1)), m = clamp((q - 0.4) / 0.2, 0, 1);
  wipeClean(x, W, H);
  const lay = (src, alpha) => {
    x.globalAlpha = alpha;
    T.forEach((r, i) => {
      const d = T[perm[i]];
      x.drawImage(src, r[0], r[1], r[2], r[3], lerp(r[0], d[0], w), lerp(r[1], d[1], w), lerp(r[2], d[2], w), lerp(r[3], d[3], w));
    });
  };
  if (m < 1) lay(plate(a, W, H), 1);
  if (m > 0) lay(plate(b, W, H), m);
  x.globalAlpha = 1;
}

// Strips slide out to alternate sides, pushed by the next photo's.
function drawBlinds(x, W, H, a, b, q) {
  const A = plate(a, W, H), B = plate(b, W, H), [dx, dy] = DIRS[Q.dir], n = Q.strips;
  wipeClean(x, W, H);
  for (let k = 0; k < n; k++) {
    const t = ease(clamp(q * 1.4 - k / n * 0.4, 0, 1)), sgn = (k % 2 ? -1 : 1) * (dx + dy);
    if (dx) {
      const y0 = Math.round(k * H / n), h = Math.round((k + 1) * H / n) - y0, off = Math.round(t * W) * sgn;
      x.drawImage(A, 0, y0, W, h, off, y0, W, h);
      x.drawImage(B, 0, y0, W, h, off - sgn * W, y0, W, h);
    } else {
      const x0 = Math.round(k * W / n), w = Math.round((k + 1) * W / n) - x0, off = Math.round(t * H) * sgn;
      x.drawImage(A, x0, 0, w, H, x0, off, w, H);
      x.drawImage(B, x0, 0, w, H, x0, off - sgn * H, w, H);
    }
  }
}

// The photo breaks into bigger and bigger blocks, becomes the next one, and sharpens again.
function drawPixel(x, W, H, a, b, q) {
  const block = 1 + Math.pow(1 - Math.abs(2 * q - 1), 1.5) * Q.amount / 100 * Math.min(W, H), m = clamp((q - 0.4) / 0.2, 0, 1);
  const w = Math.max(1, Math.round(W / block)), h = Math.max(1, Math.round(H / block)), s = scratch(w, h, 1), sx = s.getContext('2d');
  sx.imageSmoothingQuality = 'high';
  x.imageSmoothingEnabled = false;
  const lay = (src, alpha) => {
    sx.drawImage(src, 0, 0, w, h);
    x.globalAlpha = alpha;
    x.drawImage(s, 0, 0, w, h, 0, 0, W, H);
  };
  if (m < 1) lay(plate(a, W, H), 1);
  if (m > 0) lay(plate(b, W, H), m);
  x.globalAlpha = 1;
  x.imageSmoothingEnabled = true;
}

// The photo shrinks into a field of dots, and the next one grows out of them.
function drawDots(x, W, H, a, b, q) {
  const out = q < 0.5, u = out ? q * 2 : q * 2 - 1, cell = W / Q.dots, rows = Math.ceil(H / cell), full = cell * 0.72;
  wipeClean(x, W, H);
  x.save();
  x.beginPath();
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < Q.dots; c++) {
      const t = ease(clamp(u * 1.5 - (c / Q.dots + r / rows) / 2 * 0.5, 0, 1)), rad = full * (out ? 1 - t : t);
      if (rad < 0.3) continue;
      const cx = (c + 0.5) * cell, cy = (r + 0.5) * cell;
      x.moveTo(cx + rad, cy);
      x.arc(cx, cy, rad, 0, Math.PI * 2);
    }
  }
  x.clip();
  x.drawImage(plate(out ? a : b, W, H), 0, 0);
  x.restore();
}

// Slices jump sideways and the colours come apart, as if the signal broke up between photos.
function drawGlitch(x, W, H, a, b, q, seed) {
  const A = plate(a, W, H), B = plate(b, W, H), rand = rng(seed + Math.round(q * 1e4)), g = Math.sin(Math.PI * q), amt = Q.amount / 100;
  x.globalAlpha = 1;
  x.drawImage(q < 0.5 ? A : B, 0, 0);
  for (let k = Math.round(2 + g * 14); k > 0; k--) {
    const h = Math.max(2, Math.round(H * (0.01 + rand() * 0.09))), y = Math.floor(rand() * (H - h));
    x.drawImage(rand() < q ? B : A, 0, y, W, h, Math.round((rand() * 2 - 1) * g * amt * W * 1.5), y, W, h);
  }
  const shift = Math.round(g * amt * W * 0.15 * (0.5 + rand()));
  if (shift < 1) return;
  // Red goes one way and blue the other.
  const whole = scratch(W, H, 0), one = scratch(W, H, 1), ox = one.getContext('2d');
  whole.getContext('2d').drawImage(x.canvas, 0, 0);
  x.fillStyle = '#000';
  x.fillRect(0, 0, W, H);
  x.globalCompositeOperation = 'lighter';
  for (const [colour, dx] of [['#f00', -shift], ['#0f0', 0], ['#00f', shift]]) {
    ox.globalCompositeOperation = 'source-over';
    ox.drawImage(whole, 0, 0);
    ox.globalCompositeOperation = 'multiply';
    ox.fillStyle = colour;
    ox.fillRect(0, 0, W, H);
    x.drawImage(one, dx, 0);
  }
  ox.globalCompositeOperation = 'source-over';
  x.globalCompositeOperation = 'source-over';
}

const MOVES = { wipe: drawWipe, slide: drawSlide, flip: drawFlip, scatter: drawScatter, shuffle: drawShuffle, blinds: drawBlinds, pixel: drawPixel, dots: drawDots, glitch: drawGlitch };
const PLAIN = ['slides', 'wipe', 'slide']; // styles that need a second photo to do anything

// What a style draws at random for the change that starts at photo `i`, the same every time it is drawn.
function chance(i) {
  const rand = rng(Q.seed * 31 + i * 977 + 5), cells = Q.cols * Q.rows;
  if (Q.style === 'scatter') return Array.from({ length: cells }, () => ({ ang: rand() * Math.PI * 2, far: 0.6 + rand() * 0.8, rot: (rand() * 2 - 1) * 2.2, delay: rand() * 0.3 }));
  if (Q.style === 'shuffle') {
    const perm = Array.from({ length: cells }, (_, k) => k);
    for (let k = cells - 1; k > 0; k--) {
      const j = Math.floor(rand() * (k + 1));
      [perm[k], perm[j]] = [perm[j], perm[k]];
    }
    return perm;
  }
  return Math.floor(rand() * 1e6);
}

// ---------- the pictures of each style ----------

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// The checkerboard steps the app works out itself. A round shows every square of the grid once.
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

// Picking by hand starts from the random order, so there is something to change rather than a blank.
function seedCustom() {
  Q.custom = autoSteps('random').map((s) => ({ cells: s.cells.slice(), photo: Q.photos[s.photo].id }));
  Q.customGrid = `${Q.cols}x${Q.rows}`;
  Q.sel = 0;
}

function build() {
  const n = Q.photos.length, t = Q.times[Q.style];
  const hold = Math.round(t.hold * FPS), fade = Math.round(t.fade * FPS);
  if (!n) return [];
  const still = (i) => (x, W, H, small) => drawPhoto(x, W, H, i, 1, small);

  if (isChecker()) {
    const steps = Q.order !== 'custom' ? autoSteps() : Q.custom.map((s, i) => {
      const at = s.photo ? Q.photos.findIndex((p) => p.id === s.photo) : -1;
      return { cells: s.cells, photo: at < 0 ? i % n : at };
    });
    const one = steps.length === 1;
    return steps.map((s) => ({ ...s, hold: one ? Math.max(hold, FPS) : hold, fade: one ? 0 : fade, paint: (x, W, H, small) => drawKey(x, W, H, s, { small }) }));
  }

  if (Q.style === 'zoom') {
    // Every photo keeps moving for as long as any of it shows, the fades included. Every other frame is
    // drawn and the ones between are dissolves, which a slow zoom does not show.
    const per = hold + fade;
    if (per < 1) return [];
    const frames = n === 1 ? Math.max(per, FPS) : n * per, life = per + fade, out = [];
    for (let f = 0; f < frames; f += 2) {
      out.push({ hold: 1, fade: f + 1 < frames ? 1 : 0, paint: (x, W, H) => {
        if (n === 1) return drawPhoto(x, W, H, 0, zoomOf(0, ease(1 - Math.abs(2 * f / frames - 1)))); // in and back out, so it loops
        const k = Math.floor(f / per), j = f - k * per, b = (k + 1) % n;
        drawPhoto(x, W, H, k, zoomOf(k, (j + fade) / life));
        if (j < hold) return;
        const s = scratch(W, H);
        drawPhoto(s.getContext('2d'), W, H, b, zoomOf(b, (j - hold) / life));
        x.globalAlpha = (j - hold + 1) / (fade + 1);
        x.drawImage(s, 0, 0);
        x.globalAlpha = 1;
      } });
    }
    return out;
  }

  if (n === 1 && PLAIN.includes(Q.style)) return [{ hold: Math.max(hold, FPS), fade: 0, paint: still(0) }];
  if (Q.style === 'slides') return Q.photos.map((_, i) => ({ hold, fade, paint: still(i) }));

  // Every other style: each photo rests, then every frame of the change to the next is its own picture.
  const move = MOVES[Q.style], smooth = Q.style === 'wipe' || Q.style === 'slide', out = [];
  for (let i = 0; i < n; i++) {
    if (hold) out.push({ hold, fade: 0, paint: still(i) });
    const extra = chance(i);
    for (let j = 0; j < fade; j++) {
      const q = (j + 1) / (fade + 1), p = smooth ? ease(q) : q;
      out.push({ hold: 1, fade: 0, paint: (x, W, H) => move(x, W, H, i, (i + 1) % n, p, extra) });
    }
  }
  if (n === 1 && !fade) return [{ hold: Math.max(hold, FPS), fade: 0, paint: still(0) }];
  return out;
}

function layout() {
  ST = build();
  AT = [];
  TOTAL = 0;
  for (const s of ST) { AT.push(TOTAL); TOTAL += s.hold + s.fade; }
}

// The picture that frame `f` belongs to.
function segAt(f) {
  let lo = 0, hi = ST.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (AT[mid] <= f) lo = mid; else hi = mid - 1;
  }
  return lo;
}

function problem() {
  if (!Q.photos.length) return '';
  if (!ST.length && isCustom()) return 'Add a step to get started.';
  if (TOTAL < 1) return 'Give each photo some time on screen.';
  if (TOTAL > MAX_SECONDS * FPS) return `This would run for ${(TOTAL / FPS).toFixed(1)} seconds, and GIFs here can be ${MAX_SECONDS} at most. Use shorter times or fewer ${isChecker() ? 'steps' : 'photos'}.`;
  if (ST.length > MAX_PICTURES) return isChecker() ? 'That is too many steps. Show more squares at a time or use a smaller grid.' : 'That is too much movement to carry over. Use shorter transitions or fewer photos.';
  return '';
}

// ---------- preview ----------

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
    ST[i].paint(c.getContext('2d'), W, H);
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
    drawKey(ctx, W, H, ST[Q.sel] || { cells: [], photo: 0 }, { plain: true });
    ctx.strokeStyle = '#ffffff90';
    ctx.lineWidth = Math.max(1, Math.round(W / 500));
    ctx.beginPath();
    for (let c = 1; c < Q.cols; c++) { const v = Math.round(c * W / Q.cols); ctx.moveTo(v, 0); ctx.lineTo(v, H); }
    for (let r = 1; r < Q.rows; r++) { const v = Math.round(r * H / Q.rows); ctx.moveTo(0, v); ctx.lineTo(W, v); }
    ctx.stroke();
    $('#sqClock').textContent = n ? `Step ${Q.sel + 1} of ${n}` : '';
    return;
  }
  if (!n || TOTAL < 1) {
    if (Q.photos.length) drawPhoto(ctx, W, H, 0); else { ctx.fillStyle = Q.bg; ctx.fillRect(0, 0, W, H); }
    $('#sqClock').textContent = '';
    return;
  }
  const f = Math.floor(Q.t * FPS) % TOTAL, k = segAt(f), j = f - AT[k], s = ST[k];
  ctx.drawImage(keyFor(k, W, H), 0, 0);
  if (j >= s.hold && n > 1) {
    ctx.globalAlpha = (j - s.hold + 1) / (s.hold ? s.fade + 1 : s.fade);
    ctx.drawImage(keyFor((k + 1) % n, W, H), 0, 0);
    ctx.globalAlpha = 1;
  }
  $('#sqClock').textContent = `${fmtTime(f / FPS)} / ${fmtTime(TOTAL / FPS)}`;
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
  const moves = Q.style in MOVES, zoom = Q.style === 'zoom';
  const has = (...list) => list.includes(Q.style);
  $('#seq').classList.toggle('busy', Q.building);

  chips('#sqShapes', 'shape', Q.shape);
  chips('#sqSizes', 'size', Q.size);
  chips('#sqFits', 'fit', Q.fit);
  chips('#sqStyles', 'style', Q.style);
  chips('#sqDirs', 'dir', Q.dir);
  chips('#sqZooms', 'zoom', Q.zoom);
  chips('#sqOrders', 'order', Q.order);
  chips('#sqSwaps', 'swap', Q.swap);
  chips('#sqBehinds', 'behind', Q.behind);
  $('#sqDims').textContent = `${W} × ${H}`;
  $('#sqBg').value = Q.bg;
  $('#sqHoldLabel').textContent = checker ? 'Show for' : 'Show each for';
  $('#sqFadeLabel').textContent = moves ? 'Transition' : 'Fade';
  setNum('#sqHold', Q.times[Q.style].hold);
  setNum('#sqFade', Q.times[Q.style].fade);

  $('#sqDirRow').hidden = !has('wipe', 'slide', 'flip', 'blinds');
  $('#sqZoomRow').hidden = !zoom;
  $('#sqAgainRow').hidden = !has('scatter', 'shuffle', 'glitch');
  $('#sqMove').hidden = $('#sqDirRow').hidden && $('#sqZoomRow').hidden && $('#sqAgainRow').hidden;
  $('#sqSoftRow').hidden = !has('wipe');
  $('#sqAmountRow').hidden = !has('zoom', 'pixel', 'glitch');
  $('#sqStripsRow').hidden = !has('blinds');
  $('#sqDotsRow').hidden = !has('dots');
  $('#sqGridRow').hidden = !has('checker', 'flip', 'scatter', 'shuffle');
  $('#sqChecker').hidden = !checker;
  for (const [id, v, out] of [['#sqCols', Q.cols], ['#sqRows', Q.rows], ['#sqCount', Q.count], ['#sqGap', Q.gap, Q.gap ? String(Q.gap) : 'None'],
    ['#sqGhost', Q.ghost, Q.ghost ? Q.ghost + '%' : 'None'], ['#sqSoft', Q.soft, Q.soft ? Q.soft + '%' : 'None'], ['#sqAmount', Q.amount, Q.amount + '%'], ['#sqStrips', Q.strips], ['#sqDots', Q.dots]]) {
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
  $('#sqBehindRow').hidden = n < 2;
  $('#sqGhostRow').hidden = n > 1 && Q.behind !== 'color';

  const bad = problem(), secs = (TOTAL / FPS).toFixed(1);
  $('#sqPlay').textContent = Q.playing ? 'Pause' : 'Play';
  $('#sqInfo').textContent = !TOTAL ? '' : checker ? `${ST.length} step${ST.length === 1 ? '' : 's'}  ·  ${secs} s` : `${n} photo${n === 1 ? '' : 's'}  ·  ${secs} s`;
  $('#sqMake').disabled = Q.building || Q.busy || !!bad || !n;
  $('#sqMake').textContent = Q.building ? 'Getting it ready…' : 'Continue to GIF settings';
  $('#sqBarBox').hidden = !Q.building;
  $('#sqBar').style.width = (Q.progress * 100) + '%';
  $('#sqSum').textContent = bad || !n ? '' : `${W} × ${H}  ·  ${secs} seconds  ·  loops back to the start`;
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
    s.paint(c.getContext('2d'), w, h, true);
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
  layout();
  Q.sel = clamp(Q.sel, 0, Math.max(0, ST.length - 1));
  Q.error = '';
  keys.clear();
  plates.clear();
  dirty = true;
  render();
}

// ---------- photos ----------

async function addPhotos(list) {
  const files = [...list].filter(isPhoto).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
  if (Q.busy || Q.building || !files.length) return;
  const fresh = !Q.photos.length;
  const say = (t) => { $('#sqMsg').textContent = t; $('#sqDropMsg').textContent = t; $('#sqDropMsg').hidden = !t; };
  Q.busy = true;
  const failed = [];
  let skipped = 0;
  for (let i = 0; i < files.length; i++) {
    if (Q.photos.length >= MAX_PHOTOS) { skipped = files.length - i; break; }
    if (files.length > 1) say(`Reading photo ${i + 1} of ${files.length}…`);
    let bmp;
    try { bmp = await createImageBitmap(files[i]); } catch { failed.push(files[i].name); continue; }
    // Kept no larger than the animation can use; a long list is kept smaller still so it fits in memory.
    // The copy is drawn by hand: asking the browser to resize the bitmap itself came back the wrong shape in some browsers.
    const copy = (side) => {
      const k = Math.min(1, side / Math.max(bmp.width, bmp.height));
      const c = makeCanvas(Math.max(1, Math.round(bmp.width * k)), Math.max(1, Math.round(bmp.height * k))), cx = c.getContext('2d');
      cx.imageSmoothingQuality = 'high';
      cx.drawImage(bmp, 0, 0, c.width, c.height);
      return c;
    };
    const pic = copy(Q.photos.length > 80 ? 800 : 1280), thumb = copy(160);
    bmp.close();
    Q.photos.push({ id: Q.nextId++, name: files[i].name, w: pic.width, h: pic.height, bmp: pic, thumb });
  }
  Q.busy = false;
  say([failed.length ? `Could not open ${failed.length === 1 ? failed[0] : failed.length + ' files'} — this browser can't read that format (HEIC photos need converting to JPEG first).` : '',
    skipped ? `Only the first ${MAX_PHOTOS} photos were added.` : ''].filter(Boolean).join(' '));
  if (!Q.photos.length) return;
  if (fresh) {
    if (Q.photos.length === 1 && Q.style !== 'zoom') Q.style = 'checker'; // one photo has nothing to change to
    Q.t = 0;
    Q.playing = !isCustom();
    $('#sqDrop').hidden = true;
    $('#seq').hidden = false;
  }
  renderStrip();
  changed();
}
window.seqAdd = addPhotos;

function clearPhotos() {
  if (Q.building) return;
  for (const p of Q.photos) p.bmp.width = p.bmp.height = 0; // lets go of the picture's memory
  Q.photos = [];
  Q.custom = [];
  Q.customGrid = '';
  if (Q.order === 'custom') Q.order = 'random';
  layout();
  keys.clear();
  plates.clear();
  $('#seq').hidden = true;
  $('#sqDrop').hidden = false;
  $('#sqDropMsg').hidden = true;
  $('#seqBack').hidden = true;
}
$('#sqClear').onclick = clearPhotos;

$('#sqFile').addEventListener('change', (e) => { addPhotos(e.target.files); e.target.value = ''; });
$('#sqStrip').addEventListener('change', (e) => { if (e.target.id === 'sqMore') addPhotos(e.target.files); });
$('#sqStrip').addEventListener('click', (e) => {
  if (e.target.dataset.x == null || Q.building) return;
  const [gone] = Q.photos.splice(Number(e.target.dataset.x), 1);
  gone.bmp.width = gone.bmp.height = 0;
  if (!Q.photos.length) return clearPhotos();
  renderStrip();
  changed();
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

// Photos dropped anywhere on this tab are added.
document.addEventListener('drop', (e) => {
  $('#sqDrop').classList.remove('over');
  if (document.body.dataset.tab === 'anim' && e.dataTransfer && e.dataTransfer.files.length) addPhotos(e.dataTransfer.files);
});
for (const ev of ['dragenter', 'dragover']) document.addEventListener(ev, () => $('#sqDrop').classList.add('over'));
document.addEventListener('dragleave', () => $('#sqDrop').classList.remove('over'));
document.addEventListener('paste', (e) => {
  if (document.body.dataset.tab === 'anim' && e.clipboardData && e.clipboardData.files.length) addPhotos(e.clipboardData.files);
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
onChips('#sqStyles', 'style', (v) => { Q.style = v; Q.t = 0; Q.playing = !isCustom(); });
onChips('#sqDirs', 'dir', (v) => { Q.dir = v; });
onChips('#sqZooms', 'zoom', (v) => { Q.zoom = v; });
onChips('#sqSwaps', 'swap', (v) => { Q.swap = v; });
onChips('#sqBehinds', 'behind', (v) => { Q.behind = v; });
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
for (const [id, key] of [['#sqCols', 'cols'], ['#sqRows', 'rows'], ['#sqCount', 'count'], ['#sqGap', 'gap'], ['#sqGhost', 'ghost'], ['#sqSoft', 'soft'], ['#sqAmount', 'amount'], ['#sqStrips', 'strips'], ['#sqDots', 'dots']]) {
  $(id).addEventListener('input', (e) => changed(() => {
    Q[key] = Number(e.target.value);
    if (key === 'rows') Q.rowsAuto = false;
  }));
}
$('#sqStay').addEventListener('change', (e) => changed(() => { Q.stay = e.target.checked; }));
for (const id of ['#sqShuffle', '#sqAgain']) $(id).onclick = () => changed(() => { Q.seed = (Math.random() * 2 ** 31) | 0; Q.t = 0; });
$('#sqPlay').onclick = () => {
  Q.playing = !Q.playing;
  if (Q.playing && isCustom()) Q.t = (AT[Q.sel] || 0) / FPS; // carry on from the step being looked at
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
    if (TOTAL > 0) Q.sel = clamp(segAt(Math.floor(Q.t * FPS) % TOTAL), 0, Q.custom.length - 1);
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
  if (S.encoding) { Q.error = 'The GIFs tab is busy making a GIF. Try again when it has finished.'; return render(); }
  const list = ST, { W, H } = dims(), n = Q.photos.length;
  Q.building = true; Q.progress = 0; Q.error = '';
  render();
  let id = null;
  try {
    ({ id } = await api('/api/sequence/start', { w: W, h: H, name: n === 1 ? Q.photos[0].name : `${n} photos` }));
    const c = makeCanvas(W, H), x = c.getContext('2d', { willReadFrequently: true });
    // A very short animation is run through a few times, so there is enough of it to make a GIF from.
    const times = Math.max(1, Math.ceil(FPS / 2 / TOTAL));
    for (let r = 0, done = 0; r < times; r++) {
      for (const s of list) {
        s.paint(x, W, H);
        const res = await fetch(`/api/sequence/${id}/frame?hold=${s.hold}&fade=${s.fade}`, { method: 'POST', body: x.getImageData(0, 0, W, H).data });
        if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'Could not send the pictures to the server');
        Q.progress = ++done / (list.length * times);
        $('#sqBar').style.width = (Q.progress * 100) + '%';
      }
    }
    const r = await api(`/api/sequence/${id}/end`, {});
    id = null;
    Q.building = false;
    window.setTab('gif');
    resetToDrop();
    openVideo(r, { size: r.size, lastModified: Date.now(), name: r.name });
    setSelection(0, Math.min(r.info.duration, MAX_SECONDS)); // the whole animation, since it loops as it is
    $('#seqBack').hidden = false;
  } catch (e) {
    if (id) api(`/api/sequence/${id}/cancel`, {}).catch(() => {});
    Q.building = false;
    Q.error = 'Could not get the animation ready: ' + e.message;
  }
  render();
}
$('#sqMake').onclick = make;
$('#seqBack').onclick = () => window.setTab('anim');

requestAnimationFrame(loop);
})();
