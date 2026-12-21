'use strict';
// Morph loop: the last frames of a clip are reshaped into its first frames, so the end flows back
// into the beginning. A crossfade lays one picture over the other, which shows as a ghost wherever
// things have moved. Here the movement between the two is measured first (how far each part of the
// picture has to travel to line up), both pictures are bent part of the way towards each other, and
// only then mixed, so shapes slide into place instead of fading through one another.
//
// Frames are RGB24 buffers. Movement is measured on small greyscale copies and stored as fractions
// of the frame, so one measurement serves every output size.

const FLOW_SIDE = 160; // long side of the copies movement is measured on
const SMOOTH = 0.01;   // how strongly neighbouring parts are made to move together
const WARPS = 3, ITERS = 40;

// Greyscale copy at sw×sh (0..1), each pixel the average of the area it covers.
function luma(rgb, w, h, sw, sh) {
  const out = new Float32Array(sw * sh);
  for (let y = 0; y < sh; y++) {
    const y0 = Math.floor(y * h / sh), y1 = Math.max(y0 + 1, Math.floor((y + 1) * h / sh));
    for (let x = 0; x < sw; x++) {
      const x0 = Math.floor(x * w / sw), x1 = Math.max(x0 + 1, Math.floor((x + 1) * w / sw));
      let s = 0;
      for (let yy = y0; yy < y1; yy++) {
        for (let i = (yy * w + x0) * 3, e = (yy * w + x1) * 3; i < e; i += 3) s += 0.299 * rgb[i] + 0.587 * rgb[i + 1] + 0.114 * rgb[i + 2];
      }
      out[y * sw + x] = s / ((y1 - y0) * (x1 - x0) * 255);
    }
  }
  return out;
}

function blur(img, w, h) {
  const t = new Float32Array(w * h), out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      t[i] = (img[y * w + Math.max(0, x - 1)] + 2 * img[i] + img[y * w + Math.min(w - 1, x + 1)]) / 4;
    }
  }
  for (let y = 0; y < h; y++) {
    const a = Math.max(0, y - 1) * w, b = Math.min(h - 1, y + 1) * w;
    for (let x = 0; x < w; x++) out[y * w + x] = (t[a + x] + 2 * t[y * w + x] + t[b + x]) / 4;
  }
  return out;
}

function half(img, w, h) {
  const nw = (w + 1) >> 1, nh = (h + 1) >> 1, out = new Float32Array(nw * nh);
  for (let y = 0; y < nh; y++) {
    const a = Math.min(h - 1, 2 * y) * w, b = Math.min(h - 1, 2 * y + 1) * w;
    for (let x = 0; x < nw; x++) {
      const l = Math.min(w - 1, 2 * x), r = Math.min(w - 1, 2 * x + 1);
      out[y * nw + x] = (img[a + l] + img[a + r] + img[b + l] + img[b + r]) / 4;
    }
  }
  return out;
}

function sample(img, w, h, x, y) {
  x = x < 0 ? 0 : x > w - 1 ? w - 1 : x;
  y = y < 0 ? 0 : y > h - 1 ? h - 1 : y;
  const x0 = x | 0, y0 = y | 0, x1 = x0 < w - 1 ? x0 + 1 : x0, y1 = y0 < h - 1 ? y0 + 1 : y0;
  const fx = x - x0, fy = y - y0;
  const a = img[y0 * w + x0], b = img[y0 * w + x1], c = img[y1 * w + x0], d = img[y1 * w + x1];
  return (a + (b - a) * fx) * (1 - fy) + (c + (d - c) * fx) * fy;
}

// Resizes a field of movements, scaling the movements themselves by `k`.
function resize(f, w, h, nw, nh, k) {
  const out = new Float32Array(nw * nh);
  for (let y = 0; y < nh; y++) {
    const sy = (y + 0.5) * h / nh - 0.5;
    for (let x = 0; x < nw; x++) out[y * nw + x] = k * sample(f, w, h, (x + 0.5) * w / nw - 0.5, sy);
  }
  return out;
}

// For every pixel of `a`, how far (in pixels) the matching part of `b` is: a(x) looks like b(x + move).
// Worked out on a pyramid of ever larger copies, so big movements are found on the small ones and
// refined on the way up.
function measure(a, b, w, h) {
  const pyr = [{ a: blur(a, w, h), b: blur(b, w, h), w, h }];
  while (Math.min(pyr[0].w, pyr[0].h) >= 24) {
    const p = pyr[0];
    pyr.unshift({ a: half(p.a, p.w, p.h), b: half(p.b, p.w, p.h), w: (p.w + 1) >> 1, h: (p.h + 1) >> 1 });
  }
  let u = null, v = null, pw = 0, ph = 0;
  for (const L of pyr) {
    const n = L.w * L.h, W = L.w, H = L.h;
    u = u ? resize(u, pw, ph, W, H, W / pw) : new Float32Array(n);
    v = v ? resize(v, pw, ph, W, H, H / ph) : new Float32Array(n);
    pw = W; ph = H;
    const ix = new Float32Array(n), iy = new Float32Array(n), it = new Float32Array(n), bw = new Float32Array(n);
    let U = new Float32Array(n), V = new Float32Array(n), U2 = new Float32Array(n), V2 = new Float32Array(n);
    for (let pass = 0; pass < WARPS; pass++) {
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) bw[y * W + x] = sample(L.b, W, H, x + u[y * W + x], y + v[y * W + x]);
      for (let y = 0; y < H; y++) {
        const up = Math.max(0, y - 1) * W, dn = Math.min(H - 1, y + 1) * W;
        for (let x = 0; x < W; x++) {
          const i = y * W + x, l = y * W + Math.max(0, x - 1), r = y * W + Math.min(W - 1, x + 1);
          ix[i] = (L.a[r] - L.a[l] + bw[r] - bw[l]) / 4;
          iy[i] = (L.a[dn + x] - L.a[up + x] + bw[dn + x] - bw[up + x]) / 4;
          it[i] = bw[i] - L.a[i];
        }
      }
      U.set(u); V.set(v);
      for (let k = 0; k < ITERS; k++) {
        for (let y = 0; y < H; y++) {
          const up = Math.max(0, y - 1) * W, dn = Math.min(H - 1, y + 1) * W;
          for (let x = 0; x < W; x++) {
            const i = y * W + x, l = y * W + Math.max(0, x - 1), r = y * W + Math.min(W - 1, x + 1);
            const ub = (U[l] + U[r] + U[up + x] + U[dn + x]) / 4, vb = (V[l] + V[r] + V[up + x] + V[dn + x]) / 4;
            const g = (ix[i] * (ub - u[i]) + iy[i] * (vb - v[i]) + it[i]) / (SMOOTH + ix[i] * ix[i] + iy[i] * iy[i]);
            U2[i] = ub - ix[i] * g;
            V2[i] = vb - iy[i] * g;
          }
        }
        [U, U2] = [U2, U]; [V, V2] = [V2, V];
      }
      // The sums above only hold for small corrections, so each round may move a part by a pixel at
      // most. Without this, parts that have no match at all (something new in shot) fly off.
      for (let i = 0; i < n; i++) {
        const du = U[i] - u[i], dv = V[i] - v[i];
        u[i] += du < -1 ? -1 : du > 1 ? 1 : du;
        v[i] += dv < -1 ? -1 : dv > 1 ? 1 : dv;
      }
      u = blur(u, W, H); v = blur(v, W, H);
    }
  }
  return { u, v };
}

// Measures the movement for every pair (tail[i] → head[i]). Returns fields as fractions of the frame.
function measurePairs(tail, head, w, h, onProgress) {
  const k = Math.min(1, FLOW_SIDE / Math.max(w, h));
  const sw = Math.max(16, Math.round(w * k)), sh = Math.max(16, Math.round(h * k));
  const fields = tail.map((t, i) => {
    const f = measure(luma(t, w, h, sw, sh), luma(head[i], w, h, sw, sh), sw, sh);
    for (let j = 0; j < f.u.length; j++) { f.u[j] /= sw; f.v[j] /= sh; }
    if (onProgress) onProgress((i + 1) / tail.length);
    return f;
  });
  // Neighbouring pairs show nearly the same pictures; evening their fields out keeps the morph steady.
  const mix = (key) => fields.map((f, i) => {
    const p = fields[Math.max(0, i - 1)][key], n = fields[Math.min(fields.length - 1, i + 1)][key], out = new Float32Array(f[key].length);
    for (let j = 0; j < out.length; j++) out[j] = (p[j] + 2 * f[key][j] + n[j]) / 4;
    return out;
  });
  const us = mix('u'), vs = mix('v');
  return { sw, sh, fields: fields.map((_, i) => ({ u: us[i], v: vs[i] })) };
}

// One in-between picture: `a` bent `t` of the way towards `b`, `b` bent the rest of the way back
// towards `a`. The bending runs the whole length of the transition, but the two are only mixed
// through the middle of it, when they are lined up best: whatever the bending could not match
// (a changed expression, something newly in shot) then swaps over quickly instead of hanging in the
// picture as a ghost.
function blend(a, b, w, h, flow, sw, sh, t, out) {
  const m = Math.min(1, Math.max(0, (t - 0.3) / 0.4)), mix = m * m * (3 - 2 * m);
  const { u, v } = flow, kx = sw / w, ky = sh / h, wm = w - 1, hm = h - 1;
  const ta = -t, tb = 1 - t;
  for (let y = 0; y < h; y++) {
    const fy = (y + 0.5) * ky - 0.5;
    for (let x = 0; x < w; x++) {
      const fx = (x + 0.5) * kx - 0.5;
      const du = sample(u, sw, sh, fx, fy) * w, dv = sample(v, sw, sh, fx, fy) * h;
      const o = (y * w + x) * 3;
      for (let s = 0; s < 2; s++) {
        const src = s ? b : a, k = s ? tb : ta, wt = s ? mix : 1 - mix;
        if (wt === 0) { if (!s) out[o] = out[o + 1] = out[o + 2] = 0; continue; }
        let px = x + k * du, py = y + k * dv;
        px = px < 0 ? 0 : px > wm ? wm : px;
        py = py < 0 ? 0 : py > hm ? hm : py;
        const x0 = px | 0, y0 = py | 0, x1 = x0 < wm ? x0 + 1 : x0, y1 = y0 < hm ? y0 + 1 : y0;
        const gx = px - x0, gy = py - y0;
        const w00 = (1 - gx) * (1 - gy) * wt, w10 = gx * (1 - gy) * wt, w01 = (1 - gx) * gy * wt, w11 = gx * gy * wt;
        const i00 = (y0 * w + x0) * 3, i10 = (y0 * w + x1) * 3, i01 = (y1 * w + x0) * 3, i11 = (y1 * w + x1) * 3;
        for (let c = 0; c < 3; c++) {
          const val = src[i00 + c] * w00 + src[i10 + c] * w10 + src[i01 + c] * w01 + src[i11 + c] * w11;
          if (s) out[o + c] = Math.min(255, Math.round(out[o + c] + val)); else out[o + c] = val; // first source is stored, second added
        }
      }
    }
  }
  return out;
}

// The pictures that replace the tail: one per pair, moving steadily from the tail to the head.
// `flows` comes from measurePairs (on these frames or the same ones at another size).
function morphFrames(tail, head, w, h, flows) {
  const n = tail.length, out = Buffer.alloc(n * w * h * 3), tmp = new Float32Array(w * h * 3);
  for (let i = 0; i < n; i++) {
    blend(tail[i], head[i], w, h, flows.fields[i], flows.sw, flows.sh, (i + 1) / (n + 1), tmp);
    const base = i * w * h * 3;
    for (let j = 0; j < tmp.length; j++) out[base + j] = tmp[j];
  }
  return out;
}

// The same thing for a transition between two clips, whose pictures may be too many to hold at once:
// `pair(i)` hands over the two pictures of step i (the outgoing clip's, then the incoming clip's) and
// `put` is given each finished picture in turn. `tick(done)` is called between steps (it may wait).
async function morphEach(n, pair, w, h, put, tick) {
  const k = Math.min(1, FLOW_SIDE / Math.max(w, h));
  const sw = Math.max(16, Math.round(w * k)), sh = Math.max(16, Math.round(h * k));
  const raw = [];
  for (let i = 0; i < n; i++) {
    const [a, b] = pair(i);
    const f = measure(luma(a, w, h, sw, sh), luma(b, w, h, sw, sh), sw, sh);
    for (let j = 0; j < f.u.length; j++) { f.u[j] /= sw; f.v[j] /= sh; }
    raw.push(f);
    if (tick) await tick((i + 1) / n * 0.4);
  }
  const even = (key, i) => {
    const p = raw[Math.max(0, i - 1)][key], c = raw[i][key], x = raw[Math.min(n - 1, i + 1)][key], out = new Float32Array(c.length);
    for (let j = 0; j < out.length; j++) out[j] = (p[j] + 2 * c[j] + x[j]) / 4;
    return out;
  };
  const fields = raw.map((_, i) => ({ u: even('u', i), v: even('v', i) }));
  const tmp = new Float32Array(w * h * 3), out = Buffer.alloc(w * h * 3);
  for (let i = 0; i < n; i++) {
    const [a, b] = pair(i);
    blend(a, b, w, h, fields[i], sw, sh, (i + 1) / (n + 1), tmp);
    for (let j = 0; j < tmp.length; j++) out[j] = tmp[j];
    put(out);
    if (tick) await tick(0.4 + (i + 1) / n * 0.6);
  }
}

module.exports = { measurePairs, morphFrames, morphEach };
