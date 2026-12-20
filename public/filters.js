'use strict';
// Photo Filters tab. Everything here runs in the browser: photos are never uploaded. One renderer
// draws the live preview, the little look thumbnails and the full-size files that get saved, so what
// is shown is what comes out. Sizes inside the renderer are in "u" (1% of the photo's short side),
// which keeps grain, stickers and text looking the same at every resolution.
(() => {
const $ = (s) => document.querySelector(s);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const MAX_PREVIEW = 1280;
const THUMB = 112;

// ---------- looks + effects ----------
// A look is a colour grade: exp (brightness, in stops), con (contrast), sat (1 = unchanged),
// warm / tint (colour balance), fade (lifted blacks), mono, sh / hi (colour pushed into the
// shadows / highlights) and vig (a built-in vignette).
const LOOKS = [
  { id: 'none', name: 'Original' },
  { id: 'vivid', name: 'Vivid', exp: 0.04, con: 0.22, sat: 1.3 },
  { id: 'golden', name: 'Golden Hour', exp: 0.06, con: 0.1, sat: 1.12, warm: 0.5, sh: [0.03, 0, -0.03], hi: [0.06, 0.03, -0.05] },
  { id: 'film', name: 'Faded Film', con: -0.08, sat: 0.82, warm: 0.15, fade: 0.7, sh: [-0.02, 0.02, 0.04] },
  { id: 'matte', name: 'Matte', con: 0.12, sat: 0.9, fade: 0.5 },
  { id: 'blockbuster', name: 'Blockbuster', con: 0.2, sat: 1.1, sh: [-0.08, 0.02, 0.08], hi: [0.08, 0.03, -0.06] },
  { id: 'rose', name: 'Rosé', exp: 0.06, sat: 0.95, fade: 0.25, sh: [0.05, -0.02, 0.04], hi: [0.06, 0, 0.02] },
  { id: 'mist', name: 'Cool Mist', exp: 0.05, sat: 0.88, warm: -0.4, fade: 0.3 },
  { id: 'polar', name: 'Polar', exp: 0.1, con: 0.18, sat: 0.9, warm: -0.55 },
  { id: 'lush', name: 'Lush', con: 0.12, sat: 1.2, tint: -0.25, sh: [-0.03, 0.03, 0] },
  { id: 'dusk', name: 'Dusk', exp: -0.06, con: 0.15, sat: 1.05, sh: [0.05, -0.03, 0.12], hi: [0.1, 0.03, -0.04] },
  { id: 'lofi', name: 'Lo-Fi', con: 0.4, sat: 1.35, vig: 0.5 },
  { id: 'sun', name: 'Sunbleached', exp: 0.16, con: -0.15, sat: 0.78, warm: 0.3, fade: 0.35 },
  { id: 'heirloom', name: 'Heirloom', mono: true, con: 0.08, fade: 0.3, sh: [0.1, 0.04, -0.06], hi: [0.1, 0.06, -0.04] },
  { id: 'noir', name: 'Noir', mono: true, exp: -0.03, con: 0.45, vig: 0.35 },
  { id: 'silver', name: 'Silver', mono: true, exp: 0.05, con: 0.05, fade: 0.25 },
];
const LOOK = Object.fromEntries(LOOKS.map((l) => [l.id, l]));

const EFFECTS = [
  ['vignette', 'Vignette', 'Darkens the corners'],
  ['grain', 'Film grain', 'Fine film-style noise'],
  ['leak', 'Light leak', 'Warm glow bleeding in from the edges'],
  ['glow', 'Dreamy glow', 'Soft bloom over the bright parts'],
  ['glitch', 'Glitch', 'Split colours and torn strips'],
  ['vhs', 'VHS', 'Scan lines, colour bleed and a PLAY label'],
  ['sparkle', 'Sparkles', 'Scattered twinkles'],
  ['hearts', 'Hearts', 'Hearts floating around the edges'],
  ['stamp', 'Date stamp', 'Orange camera date in the corner, from the photo\'s own date'],
  ['frame', 'Instant frame', 'White instant-photo border'],
];

const defaults = () => ({ look: 'none', strength: 1, bright: 0, contrast: 0, sat: 0, warm: 0, fx: {}, lens: null, real: false, realAmt: 0.6, realAm: 0.5 });
const clone = (s) => ({ ...s, fx: { ...s.fx } });
const IDENTITY = defaults();

// ---------- colour grading ----------

// Turns one set of grade settings into lookup tables for the per-pixel pass.
function stage(p, k) {
  const exp = p.exp || 0, con = p.con || 0, warm = p.warm || 0, tint = p.tint || 0, fade = p.fade || 0;
  const gain = [1 + 0.2 * warm + 0.06 * tint, 1 - 0.12 * tint, 1 - 0.2 * warm + 0.06 * tint];
  const lut = [0, 1, 2].map((c) => {
    const t = new Uint8ClampedArray(256);
    for (let v = 0; v < 256; v++) {
      let x = clamp(v / 255 * Math.pow(2, exp) * gain[c], 0, 1);
      if (con > 0) x += ((x < 0.5 ? 2 * x * x : 1 - 2 * (1 - x) * (1 - x)) - x) * con; // S-curve keeps the ends from clipping
      else x = 0.5 + (x - 0.5) * (1 + con * 0.8);
      x = x * (1 - 0.2 * fade) + 0.13 * fade;
      t[v] = x * 255;
    }
    return t;
  });
  const sh = p.sh || [0, 0, 0], hi = p.hi || [0, 0, 0];
  const tone = [0, 1, 2].map((c) => {
    const t = new Float32Array(256);
    for (let L = 0; L < 256; L++) {
      const l = L / 255;
      t[L] = (sh[c] * (1 - l) * (1 - l) + hi[c] * l * l) * 255;
    }
    return t;
  });
  return { lut, tone, sat: p.mono ? 0 : p.sat == null ? 1 : p.sat, k };
}

function stagesFor(st) {
  const out = [];
  const look = LOOK[st.look];
  if (look && look.id !== 'none' && st.strength > 0) out.push(stage(look, st.strength));
  if (st.bright || st.contrast || st.sat || st.warm) {
    out.push(stage({ exp: st.bright * 0.6, con: st.contrast * 0.6, sat: 1 + st.sat, warm: st.warm * 0.6 }, 1));
  }
  return out;
}

function grade(d, stages) {
  for (let i = 0; i < d.length; i += 4) {
    let r = d[i], g = d[i + 1], b = d[i + 2];
    for (let s = 0; s < stages.length; s++) {
      const S = stages[s];
      let nr = S.lut[0][r], ng = S.lut[1][g], nb = S.lut[2][b];
      const L = 0.2126 * nr + 0.7152 * ng + 0.0722 * nb, Li = (L + 0.5) | 0;
      nr = L + (nr - L) * S.sat + S.tone[0][Li];
      ng = L + (ng - L) * S.sat + S.tone[1][Li];
      nb = L + (nb - L) * S.sat + S.tone[2][Li];
      r += (nr - r) * S.k; g += (ng - g) * S.k; b += (nb - b) * S.k;
      r = r < 0 ? 0 : r > 255 ? 255 : (r + 0.5) | 0;
      g = g < 0 ? 0 : g > 255 ? 255 : (g + 0.5) | 0;
      b = b < 0 ? 0 : b > 255 ? 255 : (b + 0.5) | 0;
    }
    d[i] = r; d[i + 1] = g; d[i + 2] = b;
  }
}

// ---------- natural fix ----------
// AI-generated pictures tend to share a look: colour pushed too far, hard contrast with pure-black
// shadows, a colour cast, edges that are too crisp and surfaces with no texture at all (the "plastic
// skin"). Each photo is measured once and the fix is sized from what was found, so a batch of
// different pictures each gets its own correction. It changes the rendering only, not the shapes.

function analyse(c) {
  const w = c.width, h = c.height, d = c.getContext('2d').getImageData(0, 0, w, h).data;
  const n = w * h, lum = new Float32Array(n), hist = new Uint32Array(256);
  let sumL = 0, sumL2 = 0, sat = 0, nn = 0, nr = 0, ng = 0, nb = 0;
  for (let i = 0, p = 0; p < n; i += 4, p++) {
    const r = d[i], g = d[i + 1], b = d[i + 2], L = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const mx = Math.max(r, g, b), s = mx ? (mx - Math.min(r, g, b)) / mx : 0;
    lum[p] = L; sumL += L; sumL2 += L * L; sat += s; hist[L | 0]++;
    if (s < 0.25 && L > 40 && L < 215) { nn++; nr += r; ng += g; nb += b; } // greys and near-greys show a colour cast
  }
  let black = 0;
  for (let acc = 0; black < 255 && (acc += hist[black]) < n * 0.01; black++);
  const grey = (nr + ng + nb) / 3;
  // Texture: how much each pixel differs from its neighbours, taken from the flattest fifth of the
  // picture (where only noise or grain would show). Close to zero means nothing is there.
  const B = 16, acts = [];
  for (let by = 0; by + B + 2 <= h; by += B) {
    for (let bx = 0; bx + B + 2 <= w; bx += B) {
      let a = 0;
      for (let y = by + 1; y <= by + B; y++) {
        for (let x = bx + 1, p = y * w + x; x <= bx + B; x++, p++) a += Math.abs(lum[p] - (lum[p - 1] + lum[p + 1] + lum[p - w] + lum[p + w]) / 4);
      }
      acts.push(a / (B * B));
    }
  }
  acts.sort((a, b) => a - b);
  return { sat: sat / n, std: Math.sqrt(Math.max(0, sumL2 / n - (sumL / n) ** 2)), black,
    cast: nn > n * 0.03 ? [nr / nn / grey, ng / nn / grey, nb / nn / grey] : [1, 1, 1],
    noise: acts.length ? acts[Math.floor(acts.length * 0.2)] : 0 };
}

// What to do to one photo, from its measurements `s` and the amount `a` (0–1). `m` (0–1) is how
// much of an amateur snapshot to make of it: generated pictures are lit and exposed like a studio
// shot, so the light is made uneven across the frame, the exposure and white balance are left a
// little off (differently for every photo, from `seed`), bright areas burn out sooner and the
// lens is a cheaper one.
function fixPlan(s, a, m = 0, seed = 0) {
  const rnd = rng(77 + seed), angle = rnd() * Math.PI * 2;
  const expo = (rnd() - 0.6) * 0.5 * m, warm = (rnd() - 0.5) * 0.12 * m, green = (rnd() - 0.3) * 0.06 * m;
  const tilt = (rnd() < 0.5 ? -1 : 1) * (0.5 + rnd()) * 0.018 * m; // the camera not held quite level (up to about 1.5°)
  const split = [0.022 * a, 0, -0.022 * a]; // cooler shadows, warmer highlights, as film and most cameras render them
  const desat = a * (0.15 + 0.22 * clamp((s.sat - 0.28) / 0.3, 0, 1)); // more when the colour is louder
  const ease = a * (0.05 + 0.1 * clamp((s.std - 58) / 30, 0, 1)) + 0.06 * m; // more when the contrast is harder
  const lift = s.black < 10 ? a * 0.025 : 0; // real shadows are rarely pure black
  let gain = s.cast.map((c) => clamp(1 + (1 / c - 1) * 0.7 * a, 0.93, 1.07)); // part of the way back to neutral
  const gl = 0.2126 * gain[0] + 0.7152 * gain[1] + 0.0722 * gain[2];
  gain = gain.map((g) => g / gl);
  const cast = Math.max(...gain.map((g) => Math.abs(g - 1)));
  const off = [1 + warm - green / 2, 1 + green, 1 - warm - green / 2].map((g) => g * Math.pow(2, expo));
  const lut = gain.map((g, c) => {
    const t = new Uint8ClampedArray(256);
    for (let v = 0; v < 256; v++) {
      let x = v / 255 * g * off[c];
      x = clamp(x * (1 + 0.14 * m * x), 0, 1); // highlights run out of room and clip, as on a small sensor
      x = 0.46 + (x - 0.46) * (1 - ease);
      x += split[c] * (x * x - (1 - x) * (1 - x));
      t[v] = (x * (1 - lift) + lift) * 255;
    }
    return t;
  });
  return { lut, desat, ease, cast, angle, uneven: 0.34 * m, tilt, fringe: 0.002 * m,
    spec: 0.55 * a, burn: 0.1 * a + 0.14 * m, skin: 0.07 * a,
    grain: a * 0.17 * clamp(1 - s.noise / 1.6, 0.3, 1) * (1 + 0.7 * m), // less where the picture already has grain of its own
    soften: a * 0.65, blur: 0.11 * (1 + 0.8 * m), haze: a * 0.14 + 0.08 * m, eyes: a, vig: a * 0.12 + 0.16 * m };
}

function naturalize(d, plan) {
  const [lr, lg, lb] = plan.lut, ds = plan.desat;
  for (let i = 0; i < d.length; i += 4) {
    const r = lr[d[i]], g = lg[d[i + 1]], b = lb[d[i + 2]];
    const mx = r > g ? (r > b ? r : b) : g > b ? g : b, mn = r < g ? (r < b ? r : b) : g < b ? g : b;
    // The loudest colours are pulled back the most, the way a camera's colour tops out.
    const k = mx > mn ? 1 - ds * (0.4 + 0.9 * (mx - mn) / mx) : 1, L = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    d[i] = L + (r - L) * k; d[i + 1] = L + (g - L) * k; d[i + 2] = L + (b - L) * k;
  }
}

// Colour fringing from a cheap lens: red is drawn a touch larger than green and blue a touch
// smaller, so edges pick up thin colour borders that grow towards the corners.
function fringe(img, k) {
  const { data: d, width: w, height: h } = img, src = new Uint8ClampedArray(d), cx = (w - 1) / 2, cy = (h - 1) / 2;
  for (let y = 0; y < h; y++) {
    const dy = y - cy, yr = clamp(Math.round(cy + dy * (1 - k)), 0, h - 1) * w, yb = clamp(Math.round(cy + dy * (1 + k)), 0, h - 1) * w;
    for (let x = 0, o = y * w * 4; x < w; x++, o += 4) {
      const dx = x - cx;
      d[o] = src[(yr + clamp(Math.round(cx + dx * (1 - k)), 0, w - 1)) * 4];
      d[o + 2] = src[(yb + clamp(Math.round(cx + dx * (1 + k)), 0, w - 1)) * 4 + 2];
    }
  }
}

// Work on one face, inside an oval fitted to it that fades out at its edge:
//  - the shine on forehead, nose and cheeks is pulled down (only the brightest part of the face is touched);
//  - the side away from the scene's light is shaded, so the face is lit from somewhere;
//  - skin gets a fine pore-like texture, sized from the face so it looks the same at every resolution.
function faceFix(ctx, f, w, h, plan) {
  const px = (k) => [f[k][0] * w, f[k][1] * h];
  const eL = px('eyeLo'), eR = px('eyeRo'), T = px('top'), C = px('chin'), sl = px('sideL'), sr = px('sideR');
  const ang = Math.atan2(eR[1] - eL[1], eR[0] - eL[0]), cos = Math.cos(ang), sin = Math.sin(ang);
  const rx = Math.hypot(sr[0] - sl[0], sr[1] - sl[1]) * 0.52, ry = Math.hypot(C[0] - T[0], C[1] - T[1]) * 0.56;
  const cx = (T[0] + C[0]) / 2, cy = (T[1] + C[1]) / 2, R = Math.max(rx, ry) * 1.06;
  if (!(rx > 6 && ry > 6)) return;
  const x0 = clamp(Math.floor(cx - R), 0, w - 1), y0 = clamp(Math.floor(cy - R), 0, h - 1);
  const bw = clamp(Math.ceil(cx + R), 1, w) - x0, bh = clamp(Math.ceil(cy + R), 1, h) - y0;
  if (bw < 2 || bh < 2) return;
  const img = ctx.getImageData(x0, y0, bw, bh), d = img.data, hist = new Uint32Array(256);
  const lum = (o) => 0.2126 * d[o] + 0.7152 * d[o + 1] + 0.0722 * d[o + 2];
  const where = (x, y) => { const X = x0 + x - cx, Y = y0 + y - cy; return [(X * cos + Y * sin) / rx, (-X * sin + Y * cos) / ry]; };
  let count = 0;
  for (let y = 0; y < bh; y += 2) {
    for (let x = 0; x < bw; x += 2) {
      const [xl, yl] = where(x, y);
      if (xl * xl + yl * yl < 0.8) { hist[lum((y * bw + x) * 4) | 0]++; count++; }
    }
  }
  let cap = 0;
  for (let acc = 0; cap < 255 && (acc += hist[cap]) < count * 0.85; cap++);
  const sgn = Math.cos(plan.angle) * cos + Math.sin(plan.angle) * sin > 0 ? -1 : 1; // the side the scene's light falls off towards
  const cell = Math.pow(Math.max(1, rx / 80), 0.6), skin = plan.skin / Math.pow(cell, 0.4); // finer and fainter on big faces, like the grain
  const hash = (a, b) => {
    let n = Math.imul(a, 374761393) ^ Math.imul(b, 668265263);
    n = Math.imul(n ^ (n >>> 13), 1274126177);
    return ((n ^ (n >>> 16)) >>> 0) / 2147483648 - 1;
  };
  for (let y = 0; y < bh; y++) {
    for (let x = 0; x < bw; x++) {
      const [xl, yl] = where(x, y), q = xl * xl + yl * yl;
      if (q >= 1.1) continue;
      const o = (y * bw + x) * 4, r = d[o], g = d[o + 1], b = d[o + 2], L = lum(o), e = q < 0.5 ? 1 : (1.1 - q) / 0.6;
      let k = 1;
      if (L > cap && L > 1) k = (cap + (L - cap) * (1 - plan.spec * e)) / L;
      if (sgn * xl > 0) k *= 1 - plan.burn * e * Math.min(1, sgn * xl * 1.2);
      if (r > g && g > b * 0.9 && L > 50 && L < 240) { // skin of any tone: red over green over blue
        const u = xl * rx / cell, v = yl * ry / cell;
        k *= 1 + skin * e * (0.65 * hash(Math.floor(u), Math.floor(v)) + 0.35 * hash(Math.floor(u / 2.3) + 911, Math.floor(v / 2.3) + 377));
      }
      d[o] = r * k; d[o + 1] = g * k; d[o + 2] = b * k;
    }
  }
  ctx.putImageData(img, x0, y0);
}

// Repeatable random numbers, so the preview and the saved file get the same sparkles and tears.
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Pulls red one way and blue the other; with `rnd`, also slides a few horizontal strips sideways.
function shiftChannels(img, dx, rnd) {
  const { data: d, width: w, height: h } = img;
  const src = new Uint8ClampedArray(d);
  const rows = new Int32Array(h);
  if (rnd) {
    for (let n = 0; n < 7; n++) {
      const y0 = Math.floor(rnd() * h), bh = Math.max(1, Math.round((0.01 + rnd() * 0.06) * h));
      const off = Math.round((rnd() - 0.5) * 0.14 * w);
      for (let y = y0; y < Math.min(h, y0 + bh); y++) rows[y] = off;
    }
  }
  for (let y = 0; y < h; y++) {
    const row = y * w, off = rows[y];
    for (let x = 0; x < w; x++) {
      const xs = x + off, o = (row + x) * 4;
      d[o] = src[(row + clamp(xs + dx, 0, w - 1)) * 4];
      d[o + 1] = src[(row + clamp(xs, 0, w - 1)) * 4 + 1];
      d[o + 2] = src[(row + clamp(xs - dx, 0, w - 1)) * 4 + 2];
    }
  }
}

// ---------- drawn effects ----------

function makeCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  return c;
}
function fit(w, h, max) {
  const k = Math.min(1, max / Math.max(w, h));
  return [Math.max(1, Math.round(w * k)), Math.max(1, Math.round(h * k))];
}
const CAN_BLUR = 'filter' in CanvasRenderingContext2D.prototype;

// A soft copy of the picture: shrunk (which already blurs it), blurred a little more, drawn back at full size by the caller.
function softCopy(c, radius) {
  const k = Math.max(1, radius / 4);
  const s = makeCanvas(Math.max(2, Math.round(c.width / k)), Math.max(2, Math.round(c.height / k)));
  const sx = s.getContext('2d');
  sx.drawImage(c, 0, 0, s.width, s.height);
  const out = makeCanvas(s.width, s.height), ox = out.getContext('2d');
  if (CAN_BLUR) ox.filter = 'blur(4px)';
  ox.drawImage(s, 0, 0);
  return out;
}

let noiseTile = null, lineTile = null, sensorTile = null;
function tiles() {
  if (noiseTile) return;
  noiseTile = makeCanvas(192, 192);
  const nx = noiseTile.getContext('2d'), img = nx.createImageData(192, 192), rnd = rng(7);
  for (let i = 0; i < img.data.length; i += 4) {
    const v = 128 + (rnd() + rnd() + rnd() - 1.5) * 150; // bell-shaped, centred on mid-grey
    img.data[i] = img.data[i + 1] = img.data[i + 2] = v;
    img.data[i + 3] = 255;
  }
  nx.putImageData(img, 0, 0);
  // Camera-sensor noise for the natural fix: mostly brightness, with a little colour of its own.
  sensorTile = makeCanvas(256, 256);
  const sx = sensorTile.getContext('2d'), si = sx.createImageData(256, 256), srnd = rng(19);
  const bell = () => srnd() + srnd() + srnd() - 1.5;
  for (let i = 0; i < si.data.length; i += 4) {
    const l = bell() * 0.8;
    for (let k = 0; k < 3; k++) si.data[i + k] = 128 + (l + bell() * 0.35) * 150;
    si.data[i + 3] = 255;
  }
  sx.putImageData(si, 0, 0);
  lineTile = makeCanvas(2, 3);
  const lx = lineTile.getContext('2d');
  lx.fillStyle = 'rgba(0,0,0,0.3)';
  lx.fillRect(0, 0, 2, 1);
}

function fillTile(ctx, tile, w, h, k, mode, alpha) {
  ctx.save();
  ctx.globalCompositeOperation = mode;
  ctx.globalAlpha = alpha;
  ctx.imageSmoothingEnabled = k % 1 !== 0;
  ctx.scale(k, k);
  ctx.fillStyle = ctx.createPattern(tile, 'repeat');
  ctx.fillRect(0, 0, w / k + 1, h / k + 1);
  ctx.restore();
}

function drawStar(ctx, x, y, s, rot) {
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(rot);
  const g = ctx.createRadialGradient(0, 0, 0, 0, 0, s * 0.6);
  g.addColorStop(0, 'rgba(255,255,255,0.75)');
  g.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = g;
  ctx.fillRect(-s, -s, 2 * s, 2 * s);
  ctx.fillStyle = '#fff';
  ctx.beginPath();
  ctx.moveTo(0, -s);
  ctx.quadraticCurveTo(0, 0, s, 0);
  ctx.quadraticCurveTo(0, 0, 0, s);
  ctx.quadraticCurveTo(0, 0, -s, 0);
  ctx.quadraticCurveTo(0, 0, 0, -s);
  ctx.fill();
  ctx.restore();
}

function drawHeart(ctx, x, y, s, rot, color) {
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(rot);
  ctx.beginPath();
  ctx.moveTo(0, s * 0.9);
  ctx.bezierCurveTo(-s * 1.5, -s * 0.1, -s * 0.7, -s * 1.1, 0, -s * 0.35);
  ctx.bezierCurveTo(s * 0.7, -s * 1.1, s * 1.5, -s * 0.1, 0, s * 0.9);
  ctx.shadowColor = 'rgba(0,0,0,0.3)';
  ctx.shadowBlur = s * 0.3;
  ctx.fillStyle = color;
  ctx.fill();
  ctx.shadowColor = 'transparent';
  ctx.fillStyle = 'rgba(255,255,255,0.55)';
  ctx.beginPath();
  ctx.ellipse(-s * 0.38, -s * 0.38, s * 0.16, s * 0.1, -0.7, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

// A spot away from the middle of the photo, so decorations don't land on the subject.
function edgeSpot(rnd, w, h) {
  let x = 0, y = 0;
  for (let i = 0; i < 6; i++) {
    x = rnd(); y = rnd();
    if (Math.abs(x - 0.5) > 0.27 || Math.abs(y - 0.5) > 0.27) break;
  }
  return [x * w, y * h];
}

// ---------- face lenses ----------
// Faces are found once per photo by MediaPipe's Face Landmarker (kept in /vendor, runs in the
// browser). Only the handful of points the lenses need are kept, as fractions of the picture, so
// the same face data fits the preview, the thumbnails and the full-size file.
const LENSES = [['puppy', 'Puppy'], ['kitty', 'Kitty'], ['bunny', 'Bunny'], ['flowers', 'Flower crown'], ['crown', 'Crown'],
  ['shades', 'Sunglasses'], ['hearteyes', 'Heart eyes'], ['blush', 'Blush'], ['stache', 'Moustache']];
const FACE_PTS = { eyeLo: 33, eyeLi: 133, eyeRi: 362, eyeRo: 263, nose: 1, noseBase: 2, top: 10, chin: 152, sideL: 234, sideR: 454,
  mouthL: 61, mouthR: 291, lipU: 13, cheekL: 50, cheekR: 280 };
const VENDOR = '/vendor/mediapipe';

let detector = null;
function loadDetector() {
  if (!detector) {
    detector = (async () => {
      const mp = await import(VENDOR + '/vision_bundle.mjs');
      const files = await mp.FilesetResolver.forVisionTasks(VENDOR);
      return mp.FaceLandmarker.createFromOptions(files, {
        baseOptions: { modelAssetPath: VENDOR + '/face_landmarker.task' }, runningMode: 'IMAGE', numFaces: 10 });
    })();
    detector.catch(() => { detector = null; }); // allow another try
  }
  return detector;
}
function ensureFaces(p) {
  if (!p.facesJob) {
    p.facesJob = loadDetector().then((det) => {
      p.faces = det.detect(p.prev).faceLandmarks.map((lm) => {
        const f = {};
        for (const k in FACE_PTS) f[k] = [lm[FACE_PTS[k]].x, lm[FACE_PTS[k]].y];
        return f;
      });
    });
    p.facesJob.catch(() => { p.facesJob = null; });
  }
  return p.facesJob;
}

// Draws one lens on one face. Everything is drawn in the face's own frame: the origin is midway
// between the eyes, x runs along the eye line (so a tilted head tilts the lens) and s is the face width.
function drawLens(ctx, lens, f, w, h) {
  const px = (k) => [f[k][0] * w, f[k][1] * h];
  const mid = (a, b) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
  const eL = mid(px('eyeLo'), px('eyeLi')), eR = mid(px('eyeRi'), px('eyeRo')), O = mid(eL, eR);
  const ang = Math.atan2(eR[1] - eL[1], eR[0] - eL[0]), cos = Math.cos(ang), sin = Math.sin(ang);
  const loc = (k) => { const p = px(k), x = p[0] - O[0], y = p[1] - O[1]; return [x * cos + y * sin, -x * sin + y * cos]; };
  const d = Math.hypot(eR[0] - eL[0], eR[1] - eL[1]);
  const sl = px('sideL'), sr = px('sideR'), s = Math.hypot(sr[0] - sl[0], sr[1] - sl[1]);
  if (!(s > 4)) return;
  const N = loc('nose'), F = loc('top'), top = F[1];
  const ell = (x, y, rx, ry, rot, fill, stroke) => {
    ctx.beginPath();
    ctx.ellipse(x, y, rx, ry, rot, 0, Math.PI * 2);
    ctx.fillStyle = fill;
    ctx.fill();
    if (stroke) { ctx.strokeStyle = stroke; ctx.stroke(); }
  };
  const poly = (pts, fill, stroke) => {
    ctx.beginPath();
    pts.forEach((p, i) => (i ? ctx.lineTo(p[0], p[1]) : ctx.moveTo(p[0], p[1])));
    ctx.closePath();
    ctx.fillStyle = fill;
    ctx.fill();
    if (stroke) { ctx.strokeStyle = stroke; ctx.stroke(); }
  };
  const shadow = (on) => { ctx.shadowColor = on ? 'rgba(0,0,0,0.3)' : 'transparent'; ctx.shadowBlur = on ? s * 0.03 : 0; };
  const whiskers = () => {
    shadow(true);
    ctx.strokeStyle = '#fff';
    ctx.lineWidth = s * 0.012;
    for (const sg of [-1, 1]) {
      for (const dy of [-0.06, 0.03, 0.12]) {
        ctx.beginPath();
        ctx.moveTo(sg * s * 0.13, N[1] + s * 0.04);
        ctx.lineTo(sg * s * 0.52, N[1] + s * dy);
        ctx.stroke();
      }
    }
  };
  ctx.save();
  ctx.translate(O[0], O[1]);
  ctx.rotate(ang);
  ctx.lineJoin = ctx.lineCap = 'round';
  ctx.lineWidth = s * 0.016;
  shadow(true);

  if (lens === 'puppy') {
    for (const sg of [-1, 1]) {
      ell(sg * s * 0.48, top + s * 0.05, s * 0.15, s * 0.3, -sg * 0.4, '#9b6a3c', '#5d3a1a');
      shadow(false);
      ell(sg * s * 0.49, top + s * 0.08, s * 0.08, s * 0.2, -sg * 0.4, '#6f4623');
      shadow(true);
    }
    ell(N[0], N[1], s * 0.1, s * 0.075, 0, '#2a1a14');
    shadow(false);
    ell(N[0] - s * 0.03, N[1] - s * 0.03, s * 0.035, s * 0.018, -0.3, 'rgba(255,255,255,0.55)');
  } else if (lens === 'kitty') {
    for (const sg of [-1, 1]) {
      const tri = [[sg * s * 0.14, top + s * 0.04], [sg * s * 0.47, top + s * 0.16], [sg * s * 0.42, top - s * 0.3]];
      const c = [(tri[0][0] + tri[1][0] + tri[2][0]) / 3, (tri[0][1] + tri[1][1] + tri[2][1]) / 3];
      shadow(true);
      poly(tri, '#ece7df', '#a79d90');
      shadow(false);
      poly(tri.map((p) => [c[0] + (p[0] - c[0]) * 0.55, c[1] + (p[1] - c[1]) * 0.55]), '#f7a8b8');
    }
    whiskers();
    poly([[N[0] - s * 0.05, N[1] - s * 0.03], [N[0] + s * 0.05, N[1] - s * 0.03], [N[0], N[1] + s * 0.04]], '#f48fb1', '#c2607f');
  } else if (lens === 'bunny') {
    for (const sg of [-1, 1]) {
      shadow(true);
      ell(sg * s * 0.2, top - s * 0.34, s * 0.1, s * 0.38, sg * 0.18, '#fafafa', '#cfcfcf');
      shadow(false);
      ell(sg * s * 0.2, top - s * 0.32, s * 0.05, s * 0.28, sg * 0.18, '#f9b4c6');
    }
    whiskers();
    ell(N[0], N[1], s * 0.055, s * 0.04, 0, '#f48fb1', '#c2607f');
  } else if (lens === 'flowers') {
    const colors = ['#ff6b9d', '#ffd166', '#ffffff', '#c77dff', '#ff8fab', '#ffd166', '#ff6b9d'];
    const spot = (i) => { const t = i / 6; return [(t - 0.5) * s * 0.98, top + s * 0.18 * (2 * t - 1) * (2 * t - 1) - s * 0.03]; };
    for (let i = 0; i < 7; i++) { // leaves first, so every flower sits on top of them
      const [x, y] = spot(i);
      ell(x - s * 0.06, y + s * 0.03, s * 0.07, s * 0.03, 0.5, '#3a9d5d');
      ell(x + s * 0.06, y + s * 0.03, s * 0.07, s * 0.03, -0.5, '#2f8a4f');
    }
    for (let i = 0; i < 7; i++) {
      const [x, y] = spot(i), r = s * (i % 2 ? 0.07 : 0.085);
      shadow(true);
      for (let k = 0; k < 5; k++) {
        const a = k * Math.PI * 2 / 5 + i;
        ell(x + Math.cos(a) * r * 0.6, y + Math.sin(a) * r * 0.6, r * 0.52, r * 0.52, 0, colors[i]);
        shadow(false);
      }
      ell(x, y, r * 0.34, r * 0.34, 0, i % 3 === 1 ? '#ff9f1c' : '#ffe066');
    }
  } else if (lens === 'crown') {
    const y0 = top - s * 0.03, hw = s * 0.34, ht = s * 0.34;
    const g = ctx.createLinearGradient(0, y0 - ht, 0, y0);
    g.addColorStop(0, '#ffe680');
    g.addColorStop(1, '#f0a500');
    poly([[-hw, y0], [-hw * 1.1, y0 - ht * 0.78], [-hw * 0.5, y0 - ht * 0.42], [0, y0 - ht], [hw * 0.5, y0 - ht * 0.42], [hw * 1.1, y0 - ht * 0.78], [hw, y0]], g, '#a86b00');
    shadow(false);
    poly([[-hw, y0], [-hw * 1.02, y0 - ht * 0.2], [hw * 1.02, y0 - ht * 0.2], [hw, y0]], '#d98e00', '#a86b00');
    for (const [x, c] of [[-0.5, '#3d7bff'], [0, '#e11d2a'], [0.5, '#3d7bff']]) ell(x * hw, y0 - ht * 0.1, ht * 0.06, ht * 0.06, 0, c, '#7a4d00');
    for (const [x, y] of [[-1.1, 0.78], [0, 1], [1.1, 0.78]]) ell(x * hw, y0 - ht * y, ht * 0.07, ht * 0.07, 0, '#fff3b0', '#a86b00');
  } else if (lens === 'shades') {
    const rx = d * 0.47, ry = d * 0.36, y = s * 0.02;
    ctx.strokeStyle = '#0c0c0f';
    ctx.lineWidth = s * 0.028;
    ctx.beginPath();
    ctx.moveTo(-d / 2 + rx, y - ry * 0.4); ctx.quadraticCurveTo(0, y - ry * 0.75, d / 2 - rx, y - ry * 0.4);
    for (const sg of [-1, 1]) { ctx.moveTo(sg * (d / 2 + rx), y - ry * 0.4); ctx.lineTo(sg * s * 0.53, y - ry * 0.55); }
    ctx.stroke();
    for (const sg of [-1, 1]) {
      const g = ctx.createLinearGradient(0, y - ry, 0, y + ry);
      g.addColorStop(0, 'rgba(12,12,16,0.97)');
      g.addColorStop(1, 'rgba(58,58,78,0.9)');
      ctx.beginPath();
      ctx.roundRect(sg * d / 2 - rx, y - ry, rx * 2, ry * 2, [ry * 0.5, ry * 0.5, ry, ry]);
      ctx.fillStyle = g;
      ctx.fill();
      ctx.stroke();
      shadow(false);
      ell(sg * d / 2 - rx * 0.4, y - ry * 0.42, rx * 0.3, ry * 0.12, -0.5, 'rgba(255,255,255,0.3)');
    }
  } else if (lens === 'hearteyes') {
    shadow(false); // the heart brings its own
    for (const sg of [-1, 1]) drawHeart(ctx, sg * d / 2, s * 0.015, d * 0.3, 0, '#ff2e63');
  } else if (lens === 'blush') {
    shadow(false);
    for (const k of ['cheekL', 'cheekR']) {
      const [x, y] = loc(k), r = s * 0.16;
      const g = ctx.createRadialGradient(x, y, 0, x, y, r);
      g.addColorStop(0, 'rgba(255,95,135,0.6)');
      g.addColorStop(1, 'rgba(255,95,135,0)');
      ctx.fillStyle = g;
      ctx.fillRect(x - r, y - r, 2 * r, 2 * r);
      drawStar(ctx, x + s * 0.03, y - s * 0.03, s * 0.035, 0.3);
      drawStar(ctx, x - s * 0.05, y + s * 0.02, s * 0.02, 0);
    }
  } else if (lens === 'stache') {
    const a = loc('noseBase'), b = loc('lipU'), ml = loc('mouthL'), mr = loc('mouthR');
    const cx = (a[0] + b[0]) / 2, cy = a[1] + (b[1] - a[1]) * 0.55, hw = Math.hypot(mr[0] - ml[0], mr[1] - ml[1]) * 0.72, t = s * 0.035;
    ctx.beginPath();
    for (const sg of [-1, 1]) {
      ctx.moveTo(cx, cy - t);
      ctx.bezierCurveTo(cx + sg * hw * 0.4, cy - t * 2.2, cx + sg * hw * 0.9, cy - t * 0.3, cx + sg * hw * 1.15, cy - t * 2);
      ctx.bezierCurveTo(cx + sg * hw * 1.0, cy + t * 1.7, cx + sg * hw * 0.35, cy + t * 1.6, cx, cy + t * 0.7);
    }
    ctx.fillStyle = '#2b1b12';
    ctx.fill();
  }
  ctx.restore();
}

// ---------- drawn layers ----------
// Shared by the photo renderer and by the layers that are laid over video.

// Light that falls off across the frame, from a different side on every photo.
function drawUneven(ctx, w, h, plan, mode) {
  const cs = Math.cos(plan.angle), sn = Math.sin(plan.angle), R = (Math.abs(w * cs) + Math.abs(h * sn)) / 2;
  const g = ctx.createLinearGradient(w / 2 - cs * R, h / 2 - sn * R, w / 2 + cs * R, h / 2 + sn * R);
  g.addColorStop(0, `rgba(0,0,0,${plan.uneven.toFixed(3)})`);
  g.addColorStop(0.75, 'rgba(0,0,0,0)');
  ctx.save();
  ctx.globalCompositeOperation = mode;
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, w, h);
  ctx.restore();
}

function drawLeak(ctx, w, h) {
  ctx.save();
  ctx.globalCompositeOperation = 'screen';
  let g = ctx.createRadialGradient(0, h * 0.1, 0, 0, h * 0.1, Math.max(w, h) * 0.75);
  g.addColorStop(0, 'rgba(255,120,40,0.8)');
  g.addColorStop(0.45, 'rgba(255,60,90,0.28)');
  g.addColorStop(1, 'rgba(255,60,90,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, w, h);
  g = ctx.createLinearGradient(w, 0, w * 0.62, 0);
  g.addColorStop(0, 'rgba(255,214,90,0.5)');
  g.addColorStop(1, 'rgba(255,214,90,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, w, h);
  ctx.restore();
}

function vignetteOf(st, plan) {
  const look = LOOK[st.look] || LOOKS[0];
  return Math.max((look.vig || 0) * st.strength, st.fx.vignette ? 0.6 : 0, plan ? plan.vig : 0);
}
function drawVignette(ctx, w, h, vig) {
  if (!(vig > 0)) return;
  const R = Math.hypot(w, h) / 2;
  const g = ctx.createRadialGradient(w / 2, h / 2, R * 0.45, w / 2, h / 2, R * 1.02);
  g.addColorStop(0, 'rgba(0,0,0,0)');
  g.addColorStop(1, `rgba(0,0,0,${vig})`);
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, w, h);
}

// Scan lines and the PLAY label, sparkles, hearts and the date stamp.
function drawExtras(ctx, w, h, u, fx, meta, seed) {
  if (fx.vhs) {
    tiles();
    fillTile(ctx, lineTile, w, h, Math.max(1, Math.round(h / 420)), 'source-over', 1);
    ctx.save();
    ctx.font = `700 ${(u * 5).toFixed(1)}px Consolas, "Courier New", monospace`;
    ctx.textBaseline = 'top';
    ctx.shadowColor = 'rgba(0,0,0,0.7)';
    ctx.shadowBlur = u * 0.6;
    ctx.fillStyle = '#fff';
    ctx.fillText('PLAY ▶', u * 5, u * 5);
    ctx.restore();
  }
  if (fx.sparkle) {
    const rnd = rng(23 + seed);
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    for (let i = 0; i < 26; i++) {
      const x = rnd() * w, y = rnd() * h, big = rnd();
      ctx.globalAlpha = 0.55 + rnd() * 0.45;
      drawStar(ctx, x, y, u * (1 + big * big * 5.5), rnd() * 0.5);
    }
    ctx.restore();
  }
  if (fx.hearts) {
    const rnd = rng(41 + seed), colors = ['#ff4f8b', '#ff7ab0', '#ff2e63', '#ffa3c4'];
    ctx.save();
    for (let i = 0; i < 14; i++) {
      const [x, y] = edgeSpot(rnd, w, h);
      ctx.globalAlpha = 0.8 + rnd() * 0.2;
      drawHeart(ctx, x, y, u * (2.2 + rnd() * 4.5), (rnd() - 0.5) * 0.9, colors[i % colors.length]);
    }
    ctx.restore();
  }
  if (fx.stamp) {
    const d = meta.date ? new Date(meta.date) : new Date(), two = (n) => String(n).padStart(2, '0');
    ctx.save();
    ctx.font = `700 ${(u * 4.6).toFixed(1)}px Consolas, "Courier New", monospace`;
    ctx.textAlign = 'right';
    ctx.textBaseline = 'bottom';
    ctx.shadowColor = '#ff5a00';
    ctx.shadowBlur = u * 1.1;
    ctx.fillStyle = '#ffb347';
    ctx.fillText(`'${two(d.getFullYear() % 100)} ${two(d.getMonth() + 1)} ${two(d.getDate())}`, w - u * 5, h - u * 4.5);
    ctx.restore();
  }
}

// ---------- the same looks on video ----------
// A video cannot be drawn frame by frame here, so the settings are turned into a recipe the server
// can apply to every frame:
//  - all the colour work (natural fix, look, adjustments) as one colour table: a picture holding
//    every colour, run through the very same functions the photos go through;
//  - everything that is drawn and does not move (uneven light, vignette, scan lines, sparkles,
//    hearts, date) as one see-through layer, and the light leak as a layer that brightens;
//  - numbers for the rest (softening, glow, colour split, grain, tilt), as fractions of the frame.
// The face work and the lenses are left out: faces move in a video.
function videoRecipe(st, w, h, meta) {
  const fx = st.fx, u = Math.min(w, h) / 100, seed = meta.seed || 0;
  const plan = st.real ? fixPlan(meta.stats, st.realAmt, st.realAm, seed) : null;
  const stages = stagesFor(st), out = {};
  if (plan || stages.length) {
    const c = makeCanvas(512, 512), cx = c.getContext('2d'), img = cx.createImageData(512, 512), d = img.data;
    for (let i = 0, p = 0; p < 262144; i += 4, p++) {
      d[i] = (p & 63) * 255 / 63; d[i + 1] = ((p >> 6) & 63) * 255 / 63; d[i + 2] = (p >> 12) * 255 / 63; d[i + 3] = 255;
    }
    if (plan) naturalize(d, plan);
    if (stages.length) grade(d, stages);
    cx.putImageData(img, 0, 0);
    out.clut = c;
  }
  if (plan) {
    if (plan.tilt) out.tilt = plan.tilt;
    out.soft = [plan.blur / 100, plan.soften, 0.016, plan.haze];
    out.noise = plan.grain;
  }
  if (fx.glitch || fx.vhs) out.shift = fx.glitch ? 0.009 : 0.0035;
  if (fx.glow) out.glow = [0.024, 0.45];
  if (fx.grain) out.grain = 0.3;
  if (fx.leak) {
    out.screen = makeCanvas(w, h);
    const sx = out.screen.getContext('2d');
    sx.fillStyle = '#000';
    sx.fillRect(0, 0, w, h);
    drawLeak(sx, w, h);
  }
  const vig = vignetteOf(st, plan);
  if ((plan && plan.uneven > 0) || vig > 0 || fx.vhs || fx.sparkle || fx.hearts || fx.stamp) {
    out.top = makeCanvas(w, h);
    const tx = out.top.getContext('2d');
    if (plan && plan.uneven > 0) drawUneven(tx, w, h, plan, 'source-over');
    drawVignette(tx, w, h, vig);
    drawExtras(tx, w, h, u, fx, meta, seed);
  }
  return out;
}

// ---------- the renderer ----------
// Draws `src` (an image, bitmap or canvas of sw x sh) with settings `st`, no larger than `maxSide`
// on its long side, and returns a new canvas. `meta` carries the photo's date, its random seed and
// the faces found in it.
function render(src, sw, sh, st, meta, maxSide = Infinity) {
  const [w, h] = fit(sw, sh, maxSide);
  const c = makeCanvas(w, h);
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingQuality = 'high';
  const fx = st.fx, u = Math.min(w, h) / 100, seed = meta.seed || 0;
  const plan = st.real ? fixPlan(meta.stats, st.realAmt, st.realAm, seed) : null;
  let faces = meta.faces;
  if (plan && plan.tilt) { // turned a little and enlarged just enough to leave no empty corners; the faces move with it
    const t = plan.tilt, k = Math.cos(Math.abs(t)) + Math.sin(Math.abs(t)) * Math.max(w / h, h / w);
    ctx.translate(w / 2, h / 2);
    ctx.rotate(t);
    ctx.scale(k, k);
    ctx.drawImage(src, -w / 2, -h / 2, w, h);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    const cs = Math.cos(t) * k, sn = Math.sin(t) * k;
    if (faces) {
      faces = faces.map((f) => Object.fromEntries(Object.entries(f).map(([key, v]) => {
        const X = (v[0] - 0.5) * w, Y = (v[1] - 0.5) * h;
        return [key, [0.5 + (X * cs - Y * sn) / w, 0.5 + (X * sn + Y * cs) / h]];
      })));
    }
  } else ctx.drawImage(src, 0, 0, w, h);

  // The natural fix comes first, as a correction to the photo itself; looks and effects go on top of it.
  if (plan && CAN_BLUR) { // a slightly soft copy laid over the picture takes the too-crisp edge off
    const copy = makeCanvas(w, h);
    copy.getContext('2d').drawImage(c, 0, 0);
    ctx.save();
    ctx.filter = `blur(${(u * plan.blur).toFixed(2)}px)`;
    ctx.globalAlpha = plan.soften;
    ctx.drawImage(copy, 0, 0);
    ctx.filter = 'none'; // and a trace of a very soft one flattens the etched, "HDR" local contrast, like light scattering in a lens
    ctx.globalAlpha = plan.haze;
    ctx.drawImage(softCopy(copy, u * 1.6), 0, 0, w, h);
    ctx.restore();
  }
  // Eyes are where a generated face looks least human: glowing irises and glassy whites. Each eye
  // found gets its colour and brightness pulled back, fading out towards the lids.
  if (plan && faces) {
    for (const f of faces) {
      for (const [ka, kb] of [['eyeLo', 'eyeLi'], ['eyeRi', 'eyeRo']]) {
        const ax = f[ka][0] * w, ay = f[ka][1] * h, bx = f[kb][0] * w, by = f[kb][1] * h, r = Math.hypot(bx - ax, by - ay) * 0.62;
        if (!(r > 1.5)) continue;
        ctx.save();
        ctx.translate((ax + bx) / 2, (ay + by) / 2);
        ctx.rotate(Math.atan2(by - ay, bx - ax));
        ctx.scale(1, 0.62);
        for (const [mode, rgb, alpha] of [['saturation', '128,128,128', 0.75 * plan.eyes], ['multiply', '120,120,120', 0.3 * plan.eyes]]) {
          const g = ctx.createRadialGradient(0, 0, r * 0.35, 0, 0, r);
          g.addColorStop(0, `rgba(${rgb},${alpha.toFixed(3)})`);
          g.addColorStop(1, `rgba(${rgb},0)`);
          ctx.globalCompositeOperation = mode;
          ctx.fillStyle = g;
          ctx.fillRect(-r, -r, 2 * r, 2 * r);
        }
        ctx.restore();
      }
    }
  }
  const stages = stagesFor(st);
  const dx = fx.glitch ? Math.max(2, Math.round(u * 0.9)) : fx.vhs ? Math.max(1, Math.round(u * 0.35)) : 0;
  if (plan || stages.length || dx) {
    const img = ctx.getImageData(0, 0, w, h);
    if (plan) naturalize(img.data, plan);
    if (plan && plan.fringe > 0) fringe(img, plan.fringe);
    if (stages.length) grade(img.data, stages);
    if (dx) shiftChannels(img, dx, fx.glitch ? rng(11 + seed) : null);
    ctx.putImageData(img, 0, 0);
  }
  if (plan && faces) for (const f of faces) faceFix(ctx, f, w, h, plan);
  if (plan && plan.uneven > 0) { // light that falls off across the frame, from a different side on every photo
    drawUneven(ctx, w, h, plan, 'source-atop');
  }
  if (plan) { // sensor noise, starting at a different place in the pattern for every photo
    tiles();
    // On big pictures the grain grows more slowly than the picture and is a little fainter, so it
    // stays fine when the saved file is looked at up close.
    const big = Math.max(1, u / 11), k = Math.pow(big, 0.6);
    ctx.save();
    ctx.globalCompositeOperation = 'overlay';
    ctx.globalAlpha = plan.grain / Math.pow(big, 0.25);
    ctx.imageSmoothingEnabled = k % 1 !== 0;
    ctx.scale(k, k);
    ctx.translate(-(seed * 53 % 256), -(seed * 31 % 256));
    ctx.fillStyle = ctx.createPattern(sensorTile, 'repeat');
    ctx.fillRect(0, 0, w / k + 257, h / k + 257);
    ctx.restore();
  }

  if (fx.glow) {
    const soft = softCopy(c, u * 2.4);
    ctx.save();
    ctx.globalCompositeOperation = 'screen';
    ctx.globalAlpha = 0.45;
    ctx.drawImage(soft, 0, 0, w, h);
    ctx.restore();
  }
  if (fx.leak) drawLeak(ctx, w, h);
  drawVignette(ctx, w, h, vignetteOf(st, plan));
  if (st.lens && faces) for (const f of faces) drawLens(ctx, st.lens, f, w, h);
  if (fx.grain || fx.vhs) tiles();
  if (fx.grain) fillTile(ctx, noiseTile, w, h, Math.max(1, u / 9), 'overlay', 0.3);
  drawExtras(ctx, w, h, u, fx, meta, seed);
  if (!fx.frame) return c;

  const b = Math.round(u * 4.5), bottom = Math.round(u * 17);
  const out = makeCanvas(w + 2 * b, h + b + bottom), ox = out.getContext('2d');
  ox.fillStyle = '#fbfaf6';
  ox.fillRect(0, 0, out.width, out.height);
  ox.drawImage(c, b, b);
  ox.strokeStyle = 'rgba(0,0,0,0.12)';
  ox.lineWidth = Math.max(1, u * 0.15);
  ox.strokeRect(b, b, w, h);
  return out;
}

// ---------- state ----------

const P = { photos: [], cur: -1, shared: defaults(), linked: true, format: 'jpeg', busy: false, comparing: false, nextId: 1, sel: null, nextItem: 1, mask: null, lasso: false, draft: null };
const curPhoto = () => P.photos[P.cur] || null;
// Stickers belong to the photo they were put on (`p.items`), whatever look is shared across the batch.
const selItem = () => (curPhoto() ? curPhoto().items.find((it) => it.id === P.sel) : null) || null;
// The mask is being set on one item at a time (`P.mask`), and only while that item stays selected.
const masking = () => P.mask != null && P.mask === P.sel && !!selItem();
const settingsFor = (p) => (P.linked || !p.own ? P.shared : p.own);
// `stats` (the measurements behind the natural fix) are worked out the first time they are needed.
const statsFor = (p) => p.stats || (p.stats = analyse(p.prev));
const metaFor = (p) => ({ date: p.date, seed: p.id * 97, faces: p.faces, get stats() { return statsFor(p); } });
// The strip thumbnails are a square cut from the middle of the photo, so face positions are moved to match.
function thumbMeta(p) {
  const pw = p.prev.width, ph = p.prev.height, side = Math.min(pw, ph), m = metaFor(p);
  if (m.faces) {
    m.faces = m.faces.map((f) => Object.fromEntries(Object.entries(f).map(([k, v]) => [k, [(v[0] * pw - (pw - side) / 2) / side, (v[1] * ph - (ph - side) / 2) / side]])));
  }
  return m;
}

// Finds the faces in every photo that has a lens switched on, then redraws.
let lensError = '';
async function needFaces() {
  const todo = P.photos.filter((p) => (settingsFor(p).lens || settingsFor(p).real) && !p.faces);
  if (!todo.length) return;
  lensError = '';
  try {
    for (const p of todo) await ensureFaces(p);
  } catch (e) {
    lensError = 'The face finder could not start: ' + e.message;
  }
  changed();
}
const isPhotosTab = () => document.body.dataset.tab === 'photos';

const TABS = { gif: '#tabGif', anim: '#tabAnim', photos: '#tabPhotos', edit: '#tabEdit', video: '#tabVideo' };
function setTab(tab) {
  if (!TABS[tab]) tab = 'gif';
  document.body.dataset.tab = tab;
  for (const [k, sel] of Object.entries(TABS)) $(sel).hidden = k !== tab;
  for (const b of document.querySelectorAll('#tabs button')) b.classList.toggle('on', b.dataset.tab === tab);
  if (tab !== 'gif') $('#video').pause();
  window.dispatchEvent(new Event('resize')); // the GIF timeline and the collage stage measure themselves, which they can't do while hidden
  history.replaceState(null, '', tab === 'gif' ? location.pathname : '#' + tab);
}
window.setTab = setTab;
$('#tabs').addEventListener('click', (e) => { if (e.target.dataset.tab) setTab(e.target.dataset.tab); });

// ---------- adding photos ----------

const looksLikeImage = (f) => /^image\//.test(f.type) || /\.(jpe?g|png|webp|gif|bmp|avif|heic|heif)$/i.test(f.name);

async function addFiles(list) {
  const files = [...list].filter(looksLikeImage);
  if (!files.length || P.busy) return;
  const failed = [];
  const say = (t) => { $('#pfMsg').textContent = t; $('#pfDropMsg').textContent = t; $('#pfDropMsg').hidden = !t; };
  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    if (files.length > 1) say(`Reading photo ${i + 1} of ${files.length}…`);
    let bmp;
    try { bmp = await createImageBitmap(file); } catch { failed.push(file.name); continue; }
    const [pw, ph] = fit(bmp.width, bmp.height, MAX_PREVIEW);
    const prev = makeCanvas(pw, ph);
    const px = prev.getContext('2d');
    px.imageSmoothingQuality = 'high';
    px.drawImage(bmp, 0, 0, pw, ph);
    const side = Math.min(pw, ph), thumb = makeCanvas(THUMB, THUMB);
    const tx = thumb.getContext('2d');
    tx.imageSmoothingQuality = 'high';
    tx.drawImage(prev, (pw - side) / 2, (ph - side) / 2, side, side, 0, 0, THUMB, THUMB);
    P.photos.push({ id: P.nextId++, file, name: file.name, w: bmp.width, h: bmp.height, prev, thumb, items: [],
      date: file.lastModified || Date.now(), own: P.linked ? null : clone(settingsFor(curPhoto() || {})) });
    bmp.close();
    if (P.cur < 0) { P.cur = 0; renderAll(); } // show the first one straight away
  }
  say(failed.length
    ? `Could not open ${failed.length === 1 ? failed[0] : failed.length + ' files'} — this browser can't read that format (HEIC photos need converting to JPEG first).`
    : '');
  renderAll();
}
window.photoFiltersAdd = addFiles;

function removePhoto(i) {
  P.photos.splice(i, 1);
  if (P.cur >= P.photos.length) P.cur = P.photos.length - 1;
  else if (i < P.cur) P.cur--;
  renderAll();
}

// ---------- rendering the tab ----------

// `keep` redraws the stickers over the filtered picture already worked out, so dragging one stays quick.
let shown = null;
const screenUnit = (cv) => cv.width / (cv.clientWidth || cv.width); // picture pixels per screen pixel
function drawPreview(keep) {
  const p = curPhoto();
  if (!p) return;
  const r = P.comparing ? render(p.prev, p.prev.width, p.prev.height, IDENTITY, metaFor(p))
    : keep === true && shown ? shown : (shown = render(p.prev, p.prev.width, p.prev.height, settingsFor(p), metaFor(p)));
  const cv = $('#pfCanvas'), ctx = cv.getContext('2d');
  cv.width = r.width; cv.height = r.height;
  ctx.drawImage(r, 0, 0);
  $('#pfBadge').hidden = !P.comparing;
  if (P.comparing) return;
  for (const it of p.items) Stickers.drawItem(ctx, it, cv.width, cv.height, masking() && it.id === P.sel);
  const sel = selItem();
  if (sel) Stickers.drawFrame(ctx, Stickers.itemBoxAt(sel, cv.width, cv.height), cv.width, cv.height, screenUnit(cv), masking() ? sel : null, sel.type === 'blur' ? sel.poly : null);
  if (P.draft) Lasso.draft(ctx, P.draft, screenUnit(cv)); // the loop being drawn
}

// `items` adds the photo's stickers; the thumbnail shows the middle square of the photo, so they are placed to match.
function paintThumb(cv, p, st, items) {
  const r = render(p.thumb, THUMB, THUMB, st, thumbMeta(p)), ctx = cv.getContext('2d');
  cv.width = r.width; cv.height = r.height;
  ctx.drawImage(r, 0, 0);
  if (!items || !p.items.length) return;
  const k = Math.min(r.width, r.height) / Math.min(p.prev.width, p.prev.height), W = p.prev.width * k, H = p.prev.height * k;
  ctx.translate((r.width - W) / 2, (r.height - H) / 2);
  for (const it of p.items) Stickers.drawItem(ctx, it, W, H);
}

function renderStrip() {
  const box = $('#pfStrip');
  box.innerHTML = P.photos.map((p, i) => `<button class="pf-thumb${i === P.cur ? ' on' : ''}" data-i="${i}" title="${esc(p.name)}">
    <canvas></canvas><span class="x" data-x="${i}" title="Remove this photo">×</span></button>`).join('') +
    '<label class="pf-thumb pf-add" title="Add more photos">+<input type="file" id="pfMore" accept="image/*" multiple hidden></label>';
  box.querySelectorAll('button canvas').forEach((cv, i) => paintThumb(cv, P.photos[i], settingsFor(P.photos[i]), true));
}

let looksFor = null;
function renderLooks() {
  const p = curPhoto(), box = $('#pfLooks'), st = settingsFor(p);
  if (looksFor !== p.id) { // the little previews only change with the photo
    looksFor = p.id;
    box.innerHTML = LOOKS.map((l) => `<button class="pf-look" data-look="${l.id}"><canvas></canvas><span>${esc(l.name)}</span></button>`).join('');
    box.querySelectorAll('canvas').forEach((cv, i) => paintThumb(cv, p, { ...IDENTITY, look: LOOKS[i].id }));
  }
  for (const b of box.children) b.classList.toggle('on', b.dataset.look === st.look);
}

function renderControls() {
  const st = settingsFor(curPhoto());
  for (const [id, key] of [['#pfStrength', 'strength'], ['#pfBright', 'bright'], ['#pfContrast', 'contrast'], ['#pfSat', 'sat'], ['#pfWarm', 'warm']]) {
    const el = $(id), v = Math.round(st[key] * 100);
    el.value = v;
    el.nextElementSibling.textContent = key === 'strength' || v <= 0 ? v : '+' + v;
  }
  $('#pfStrength').disabled = st.look === 'none';
  $('#pfReal').classList.toggle('on', st.real);
  const amt = $('#pfRealAmt');
  amt.value = Math.round(st.realAmt * 100);
  amt.disabled = !st.real;
  amt.nextElementSibling.textContent = amt.value;
  const am = $('#pfRealAm');
  am.value = Math.round(st.realAm * 100);
  am.disabled = !st.real;
  am.nextElementSibling.textContent = am.value;
  let realInfo = 'Measures each photo and takes off the too-perfect look: loud colour, hard contrast, colour casts, over-crisp edges and plastic-smooth surfaces. It cannot change shapes, such as hands or eyes.';
  if (st.real) {
    const f = fixPlan(statsFor(curPhoto()), st.realAmt, st.realAm, curPhoto().id * 97), pc = (v) => Math.round(v * 100) + '%', faces = curPhoto().faces;
    realInfo = `This photo: colour eased ${pc(f.desat)}, contrast softened ${pc(f.ease)}, ` +
      `${f.cast > 0.012 ? 'colour cast pulled back, ' : ''}edges softened, ${f.grain < 0.085 * st.realAmt ? 'a little' : 'fine'} sensor grain added` +
      `${faces && faces.length ? `, skin texture, shine and eyes corrected on ${faces.length} face${faces.length > 1 ? 's' : ''}` : ''}.` +
      (st.realAm > 0 ? ' Snapshot feel: uneven light, exposure and white balance a little off, highlights that burn out, a cheaper lens, a slight tilt.' : '') +
      (P.photos.length > 1 && P.linked ? ' Every photo in the batch is measured on its own.' : '');
  }
  $('#pfRealInfo').textContent = realInfo;
  for (const b of document.querySelectorAll('#pfFx button')) b.classList.toggle('on', !!st.fx[b.dataset.fx]);
  for (const b of document.querySelectorAll('#pfLens button')) b.classList.toggle('on', st.lens === b.dataset.lens);
  const faces = curPhoto().faces;
  $('#pfLensInfo').textContent = !st.lens ? 'Finds the faces in each photo and fits the lens to them.'
    : lensError ? lensError
      : !faces ? 'Finding faces…'
        : !faces.length ? 'No face was found in this photo, so the lens is left off it.'
          : `Fitted to ${faces.length} face${faces.length > 1 ? 's' : ''} in this photo.`;
  for (const b of document.querySelectorAll('#pfFormat button')) b.classList.toggle('on', b.dataset.fmt === P.format);
  $('#pfLinked').checked = P.linked;
  $('#pfLinkedRow').hidden = P.photos.length < 2;
  renderItemTools();
}

function renderItemTools() {
  const it = selItem(), size = $('#pfItemSize');
  $('#pfItemEdit').hidden = !it;
  $('#pfItemHint').hidden = !!it;
  if (!it) return;
  size.value = clamp(Math.round(it.size * 100), 2, 60);
  size.nextElementSibling.textContent = size.value;
  $('#pfItemMask').classList.toggle('on', masking());
  $('#pfItemMask').textContent = masking() ? 'Done masking' : 'Mask';
  $('#pfItemMaskClear').hidden = !Stickers.masked(it);
  $('#pfItemTip').textContent = masking() ? 'It is locked in place. Drag a blue handle inward to hide that side. The cut is square to the picture as the item is turned now, and then stays with it: turn the item first to cut at another angle.' : 'Drag it to move it. The square handle resizes, the round one turns.';
  $('#pfItemSize').disabled = masking();
  const blur = it.type === 'blur';
  $('#pfItemBlurRow').hidden = !blur;
  if (blur) {
    $('#pfItemBlur').value = it.blur;
    $('#pfItemBlur').nextElementSibling.textContent = it.blur;
  }
}

function renderSave() {
  const n = P.photos.length, p = curPhoto();
  $('#pfSaveAll').hidden = n < 2;
  $('#pfSaveAll').textContent = `Download all ${n} photos (.zip)`;
  $('#pfSaveOne').textContent = n < 2 ? 'Download photo' : 'Download this photo';
  $('#pfSaveOne').className = n < 2 ? 'btn primary' : 'btn';
  $('#pfSaveOne').disabled = $('#pfSaveAll').disabled = P.busy;
  $('#pfInfo').textContent = `${p.name}  ·  ${p.w}×${p.h}` + (n > 1 ? `  ·  photo ${P.cur + 1} of ${n}` : '');
}

function renderAll() {
  const has = P.photos.length > 0;
  $('#pfDrop').hidden = has;
  $('#pfWork').hidden = !has;
  if (!has) { P.cur = -1; looksFor = null; return; }
  drawPreview();
  renderStrip();
  renderLooks();
  renderControls();
  renderSave();
  needFaces();
}

// A settings change: the big preview follows on the next frame, the strip a moment later.
let frame = 0, stripTimer = 0;
function changed() {
  renderLooks();
  renderControls();
  cancelAnimationFrame(frame);
  frame = requestAnimationFrame(drawPreview);
  clearTimeout(stripTimer);
  stripTimer = setTimeout(renderStrip, 180);
}
const edit = (fn) => { const p = curPhoto(); if (p) { fn(settingsFor(p)); changed(); } };

// ---------- controls ----------

$('#pfFx').innerHTML = EFFECTS.map(([id, name, tip]) => `<button data-fx="${id}" title="${esc(tip)}">${name}</button>`).join('');
$('#pfLens').innerHTML = LENSES.map(([id, name]) => `<button data-lens="${id}">${name}</button>`).join('');
$('#pfLens').addEventListener('click', (e) => {
  const id = e.target.dataset.lens;
  if (!id) return;
  edit((st) => { st.lens = st.lens === id ? null : id; });
  needFaces();
});
$('#pfLooks').addEventListener('click', (e) => {
  const b = e.target.closest('[data-look]');
  if (b) edit((st) => { st.look = b.dataset.look; });
});
$('#pfFx').addEventListener('click', (e) => {
  const id = e.target.dataset.fx;
  if (id) edit((st) => { st.fx[id] = !st.fx[id]; });
});
for (const [id, key] of [['#pfStrength', 'strength'], ['#pfBright', 'bright'], ['#pfContrast', 'contrast'], ['#pfSat', 'sat'], ['#pfWarm', 'warm']]) {
  $(id).addEventListener('input', (e) => edit((st) => { st[key] = Number(e.target.value) / 100; }));
  $(id).addEventListener('dblclick', () => edit((st) => { st[key] = key === 'strength' ? 1 : 0; }));
}
$('#pfReal').onclick = () => { edit((st) => { st.real = !st.real; }); needFaces(); };
$('#pfRealAmt').addEventListener('input', (e) => edit((st) => { st.realAmt = Number(e.target.value) / 100; }));
$('#pfRealAm').addEventListener('input', (e) => edit((st) => { st.realAm = Number(e.target.value) / 100; }));
$('#pfReset').onclick = () => edit((st) => Object.assign(st, defaults()));
$('#pfFormat').addEventListener('click', (e) => {
  if (!e.target.dataset.fmt) return;
  P.format = e.target.dataset.fmt;
  renderControls();
});
$('#pfLinked').addEventListener('change', (e) => {
  const now = settingsFor(curPhoto());
  P.linked = e.target.checked;
  if (P.linked) { // the photo on screen sets the look for all of them
    P.shared = clone(now);
    for (const p of P.photos) p.own = null;
  } else {
    for (const p of P.photos) p.own = clone(P.shared);
  }
  renderAll();
});

const compare = (on) => { if (P.comparing !== on) { P.comparing = on; drawPreview(true); } };
$('#pfCompare').addEventListener('pointerdown', (e) => { $('#pfCompare').setPointerCapture(e.pointerId); compare(true); });

// ---------- stickers ----------

// A sticker change: the preview follows at once (the filters are not run again), the strip a moment later.
function itemsChanged() {
  renderItemTools();
  drawPreview(true);
  clearTimeout(stripTimer);
  stripTimer = setTimeout(renderStrip, 180);
}
function addItem(props) {
  const p = curPhoto();
  if (!p) return;
  const n = p.items.length % 5;
  const it = { x: 0.5 + n * 0.03, y: 0.5 + n * 0.03, rot: 0, ...props, id: P.nextItem++ };
  p.items.push(it);
  P.sel = it.id;
  itemsChanged();
}
function deleteItem() {
  const p = curPhoto();
  p.items = p.items.filter((it) => it.id !== P.sel);
  P.sel = null;
  itemsChanged();
}
const editItem = (fn) => { const it = selItem(); if (it) { fn(it); itemsChanged(); } };

$('#pfStickerPick').innerHTML = Stickers.pickerHtml();
$('#pfAddSticker').onclick = () => {
  $('#pfStickerPick').hidden = !$('#pfStickerPick').hidden;
  $('#pfAddSticker').classList.toggle('on', !$('#pfStickerPick').hidden);
};
$('#pfStickerPick').addEventListener('click', (e) => Stickers.onPick(e, 0.2, addItem));
$('#pfStickerFile').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  try { addItem(await Stickers.fromFile(file)); } catch { $('#pfMsg').textContent = `Could not open ${file.name} — this browser can't read that format.`; }
});
$('#pfItemSize').addEventListener('input', (e) => editItem((it) => { it.size = Number(e.target.value) / 100; }));
$('#pfItemBlur').addEventListener('input', (e) => editItem((it) => { it.blur = Number(e.target.value); }));

// Lasso blur: with the button on, a loop drawn on the photo blurs what is inside it. The blur is an item
// like a sticker, so it can be moved, resized, turned, masked and deleted afterwards.
function setLasso(on) {
  P.lasso = on && !!curPhoto();
  P.draft = null;
  $('#pfAddBlur').classList.toggle('on', P.lasso);
  $('#pfCanvas').classList.toggle('lasso', P.lasso);
  $('#pfItemHint').textContent = P.lasso ? 'Draw a loop on the photo around what to blur. Esc cancels.' : 'Stickers and blurs go on top of the look, on this photo only.';
  if (P.lasso) { P.sel = null; P.mask = null; }
  if (curPhoto()) itemsChanged();
}
$('#pfAddBlur').onclick = () => setLasso(!P.lasso);
$('#pfItemDup').onclick = () => { const it = selItem(); if (it) addItem({ ...it, x: Math.min(0.95, it.x + 0.04), y: Math.min(0.95, it.y + 0.04) }); };
$('#pfItemDel').onclick = deleteItem;
$('#pfItemMask').onclick = () => {
  P.mask = masking() ? null : P.sel;
  if (masking()) Stickers.startMask(selItem());
  itemsChanged();
};
$('#pfItemMaskClear').onclick = () => editItem(Stickers.clearMask);
document.addEventListener('keydown', (e) => {
  if (!isPhotosTab() || !selItem() || /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)) return;
  if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); deleteItem(); }
  else if (e.key === 'Escape') { P.sel = null; itemsChanged(); }
});
document.addEventListener('keydown', (e) => { if (isPhotosTab() && P.lasso && e.key === 'Escape') setLasso(false); });

// On the picture, a press on a sticker picks it up; anywhere else it shows the original for as long as it is held.
const pfStage = $('#pfCanvas');
let itemDrag = null;
function stageAt(e) {
  const r = pfStage.getBoundingClientRect(), p = curPhoto();
  const x = (e.clientX - r.left) * pfStage.width / r.width, y = (e.clientY - r.top) * pfStage.height / r.height;
  return { x, y, hit: p && !P.comparing ? Stickers.itemAt(p.items, selItem(), x, y, pfStage.width, pfStage.height, screenUnit(pfStage), masking()) : null };
}
Lasso.capture(pfStage, (e) => { const at = stageAt(e); return [at.x, at.y]; }, () => P.lasso && !!curPhoto(), {
  draw: (pts) => { P.draft = pts; drawPreview(true); },
  done: (pts) => {
    const u = screenUnit(pfStage), W = pfStage.width, H = pfStage.height;
    const sh = pts && Lasso.shape(pts.map((p) => [clamp(p[0], 0, W), clamp(p[1], 0, H)]), 3 * u, 10 * u);
    setLasso(false);
    if (sh) addItem({ type: 'blur', poly: sh.poly, aspect: sh.w / sh.h, size: sh.h / Math.min(W, H), blur: Lasso.DEFAULT, x: sh.cx / W, y: sh.cy / H });
  },
});
pfStage.addEventListener('pointerdown', (e) => {
  if (e.button) return;
  const at = stageAt(e);
  pfStage.setPointerCapture(e.pointerId);
  if (!at.hit) {
    if (P.sel != null) { P.sel = null; renderItemTools(); }
    return compare(true);
  }
  e.preventDefault();
  P.sel = at.hit.it.id;
  itemDrag = { it: at.hit.it, part: at.hit.part, side: at.hit.side, x: at.x, y: at.y, start: { ...at.hit.it } };
  itemsChanged();
});
pfStage.addEventListener('pointermove', (e) => {
  const at = stageAt(e);
  if (!itemDrag) { pfStage.style.cursor = at.hit ? Stickers.cursorOf(at.hit.part) : ''; return; }
  Stickers.dragTo(itemDrag, at, pfStage.width, pfStage.height);
  itemsChanged();
});
for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture']) {
  $('#pfCompare').addEventListener(ev, () => compare(false));
  pfStage.addEventListener(ev, () => { itemDrag = null; compare(false); });
}
pfStage.addEventListener('wheel', (e) => { // over a sticker the wheel resizes it
  const at = stageAt(e);
  if (!at.hit || P.lasso) return;
  e.preventDefault();
  if (masking() && at.hit.it.id === P.sel) return; // its size is locked while its mask is being set
  P.sel = at.hit.it.id;
  at.hit.it.size = clamp(at.hit.it.size * Math.exp(-e.deltaY * 0.0015), 0.02, 1.5);
  itemsChanged();
}, { passive: false });

$('#pfStrip').addEventListener('click', (e) => {
  if (e.target.dataset.x != null) return removePhoto(Number(e.target.dataset.x));
  const b = e.target.closest('[data-i]');
  if (!b) return;
  P.cur = Number(b.dataset.i);
  renderAll();
});
$('#pfStrip').addEventListener('change', (e) => { if (e.target.id === 'pfMore') addFiles(e.target.files); });
$('#pfFile').addEventListener('change', (e) => { addFiles(e.target.files); e.target.value = ''; });

document.addEventListener('drop', (e) => {
  $('#pfDrop').classList.remove('over');
  if (isPhotosTab() && e.dataTransfer) addFiles(e.dataTransfer.files);
});
for (const ev of ['dragenter', 'dragover']) document.addEventListener(ev, () => $('#pfDrop').classList.add('over'));
document.addEventListener('dragleave', () => $('#pfDrop').classList.remove('over'));
document.addEventListener('paste', (e) => {
  if (isPhotosTab() && e.clipboardData && e.clipboardData.files.length) addFiles(e.clipboardData.files);
});
document.addEventListener('keydown', (e) => {
  if (!isPhotosTab() || P.photos.length < 2 || e.ctrlKey || e.metaKey || e.altKey || /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)) return;
  const step = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
  if (!step) return;
  e.preventDefault();
  P.cur = clamp(P.cur + step, 0, P.photos.length - 1);
  renderAll();
});

// ---------- saving ----------

const FORMATS = { jpeg: ['image/jpeg', '.jpg'], png: ['image/png', '.png'] };

// The full-size picture: the original file is decoded again and run through the same renderer.
async function exportBlob(p) {
  if (settingsFor(p).lens) await ensureFaces(p);
  else if (settingsFor(p).real) await ensureFaces(p).catch(() => {}); // without the face finder the fix still does everything but the eyes
  const bmp = await createImageBitmap(p.file);
  try {
    const c = render(bmp, bmp.width, bmp.height, settingsFor(p), metaFor(p)), ctx = c.getContext('2d');
    for (const it of p.items) Stickers.drawItem(ctx, it, c.width, c.height);
    if (P.format === 'jpeg') { // JPEG has no transparency: put white behind see-through pictures
      ctx.globalCompositeOperation = 'destination-over';
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, c.width, c.height);
    }
    return await new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error('the picture is too large to save'))), FORMATS[P.format][0], 0.92));
  } finally {
    bmp.close();
  }
}

function outName(p, used) {
  const base = (p.name.replace(/\.[^.]+$/, '').replace(/[\\/:*?"<>|]+/g, '_').trim() || 'photo') + '-filtered';
  let name = base + FORMATS[P.format][1];
  for (let n = 2; used && used.has(name.toLowerCase()); n++) name = `${base} (${n})${FORMATS[P.format][1]}`;
  if (used) used.add(name.toLowerCase());
  return name;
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

// A plain (uncompressed) ZIP: photos are already compressed, so storing them loses nothing.
const CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(u8) {
  let c = ~0;
  for (let i = 0; i < u8.length; i++) c = CRC[(c ^ u8[i]) & 255] ^ (c >>> 8);
  return ~c >>> 0;
}
function zipWriter() {
  const parts = [], central = [], now = new Date();
  const time = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
  const date = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  let offset = 0;
  return {
    async add(name, blob) {
      const data = new Uint8Array(await blob.arrayBuffer()), nm = new TextEncoder().encode(name), crc = crc32(data);
      const head = new DataView(new ArrayBuffer(30));
      head.setUint32(0, 0x04034b50, true); head.setUint16(4, 20, true); head.setUint16(6, 0x0800, true); // names are UTF-8
      head.setUint16(10, time, true); head.setUint16(12, date, true); head.setUint32(14, crc, true);
      head.setUint32(18, data.length, true); head.setUint32(22, data.length, true); head.setUint16(26, nm.length, true);
      const cd = new DataView(new ArrayBuffer(46));
      cd.setUint32(0, 0x02014b50, true); cd.setUint16(4, 20, true); cd.setUint16(6, 20, true); cd.setUint16(8, 0x0800, true);
      cd.setUint16(12, time, true); cd.setUint16(14, date, true); cd.setUint32(16, crc, true);
      cd.setUint32(20, data.length, true); cd.setUint32(24, data.length, true); cd.setUint16(28, nm.length, true);
      cd.setUint32(42, offset, true);
      parts.push(head.buffer, nm, data);
      central.push(cd.buffer, nm);
      offset += 30 + nm.length + data.length;
      if (offset > 0xF0000000) throw new Error('the batch is larger than a ZIP file can hold (4 GB) — save it in two halves');
    },
    finish() {
      const size = central.reduce((a, b) => a + b.byteLength, 0), end = new DataView(new ArrayBuffer(22));
      end.setUint32(0, 0x06054b50, true); end.setUint16(8, central.length / 2, true); end.setUint16(10, central.length / 2, true);
      end.setUint32(12, size, true); end.setUint32(16, offset, true);
      return new Blob([...parts, ...central, end.buffer], { type: 'application/zip' });
    },
  };
}

async function save(all) {
  if (P.busy || !curPhoto()) return;
  const list = all ? [...P.photos] : [curPhoto()];
  const bar = $('#pfBar'), msg = $('#pfSaveMsg');
  P.busy = true;
  renderSave();
  bar.parentElement.hidden = !all;
  bar.style.width = '0';
  try {
    if (!all) {
      msg.textContent = 'Saving at full size…';
      await new Promise((r) => setTimeout(r, 30)); // let the message show before the heavy work
      const blob = await exportBlob(list[0]);
      download(blob, outName(list[0]));
      msg.textContent = `Saved ${outName(list[0])} (${(blob.size / 1048576).toFixed(1)} MB).`;
    } else {
      const zip = zipWriter(), used = new Set(), skipped = [];
      for (let i = 0; i < list.length; i++) {
        msg.textContent = `Filtering photo ${i + 1} of ${list.length}…`;
        await new Promise((r) => setTimeout(r, 0));
        try { await zip.add(outName(list[i], used), await exportBlob(list[i])); } catch (e) {
          if (/ZIP file can hold/.test(e.message)) throw e;
          skipped.push(list[i].name);
        }
        bar.style.width = ((i + 1) / list.length * 100) + '%';
      }
      if (skipped.length === list.length) throw new Error('none of the photos could be processed');
      const blob = zip.finish();
      download(blob, `filtered-photos-${list.length - skipped.length}.zip`);
      msg.textContent = `Saved ${list.length - skipped.length} photos in one ZIP (${(blob.size / 1048576).toFixed(1)} MB).` +
        (skipped.length ? ` Skipped: ${skipped.join(', ')}.` : '');
    }
  } catch (e) {
    msg.textContent = 'Could not save: ' + e.message;
  }
  P.busy = false;
  bar.parentElement.hidden = true;
  renderSave();
}
$('#pfSaveOne').onclick = () => save(false);
$('#pfSaveAll').onclick = () => save(true);

window.PhotoFX = { LOOKS, EFFECTS, defaults, render, analyse, fixPlan, videoRecipe };
setTab(location.hash.slice(1) || 'gif');
})();
