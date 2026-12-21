'use strict';
// GIF Maker — local web app. Zero npm dependencies; needs ffmpeg + ffprobe on PATH.

const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn, execFileSync } = require('child_process');
const { pipeline } = require('stream/promises');
const morph = require('./morph');

const PORT = Number(process.env.PORT) || 4747;
const PUBLIC = path.join(__dirname, 'public');
const DATA = path.join(__dirname, 'data');
const UPLOADS = path.join(DATA, 'uploads');
const WORK = path.join(DATA, 'work');
const OUT = path.join(DATA, 'out');
const MAX_CLIP = 60; // seconds
const PARALLEL = Math.max(2, Math.min(6, Math.floor(os.cpus().length / 2)));

// Encoders and their compression levels, best-looking first. `q` is a relative visual-quality weight
// the UI uses for ranking.
const FFMPEG_LEVELS = [
  { id: 'pristine', label: 'Pristine', q: 0.95, colors: 256, dither: 'sierra2_4a', denoise: false,
    desc: '256 colours with error-diffusion dithering. Smoothest gradients, largest files.' },
  { id: 'high', label: 'High', q: 0.91, colors: 256, dither: 'bayer:bayer_scale=3', denoise: false,
    desc: '256 colours with ordered dithering. Very close to Pristine, compresses much better.' },
  { id: 'efficient', label: 'Efficient', q: 0.82, colors: 256, dither: 'bayer:bayer_scale=5', denoise: true,
    desc: '256 colours, light dithering and gentle denoise. Slight banding in gradients.' },
  { id: 'compact', label: 'Compact', q: 0.66, colors: 128, dither: 'bayer:bayer_scale=5', denoise: true,
    desc: '128 colours, light dithering and gentle denoise. Visible banding, smallest files.' },
];
const GIFSKI_LEVELS = [
  { id: 'g100', label: 'Pristine', q: 1.0, quality: 100,
    desc: 'gifski quality 100. Per-frame palettes with temporal dithering; closest to the source.' },
  { id: 'g90', label: 'High', q: 0.97, quality: 90,
    desc: 'gifski quality 90. Hard to tell from Pristine, noticeably smaller.' },
  { id: 'g80', label: 'Efficient', q: 0.88, quality: 80,
    desc: 'gifski quality 80. Mild smoothing of fine texture and motion.' },
  { id: 'g65', label: 'Compact', q: 0.72, quality: 65,
    desc: 'gifski quality 65. Visible smoothing in busy areas, smallest files.' },
];

// gifski is optional: a copy in ./tools wins, otherwise one on PATH.
function findGifski() {
  const local = path.join(__dirname, 'tools', process.platform === 'win32' ? 'gifski.exe' : 'gifski');
  if (fs.existsSync(local)) return local;
  try {
    const out = execFileSync('gifski', ['--version'], { windowsHide: true, timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] });
    return /^gifski \d/.test(String(out)) ? 'gifski' : null;
  } catch {
    return null;
  }
}
const GIFSKI = findGifski();
const ENCODERS = { ...(GIFSKI ? { gifski: GIFSKI_LEVELS } : {}), ffmpeg: FFMPEG_LEVELS };
const DENOISE = 'hqdn3d=1.5:1.5:6:6';
const tonemap = (info) => info.hdr
  ? `,format=yuv444p10le,zscale=tin=${info.hdr}:pin=bt2020:min=bt2020nc:t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,format=yuv444p`
  : '';

// ---------- helpers ----------

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const newId = () => crypto.randomBytes(8).toString('hex');
const rm = (f) => fsp.unlink(f).catch(() => {});

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

function run(cmd, args, { job, onStdout, collect } = {}) {
  return new Promise((resolve, reject) => {
    if (job && job.cancelled) return reject(new Error('cancelled'));
    const child = spawn(cmd, args, { windowsHide: true });
    if (job) job.children.add(child);
    let err = '';
    let bytes = 0;
    const chunks = [];
    child.stdout.on('data', (d) => {
      bytes += d.length;
      if (collect) chunks.push(d);
      if (onStdout) onStdout(d);
    });
    child.stderr.on('data', (d) => { err = (err + d).slice(-4000); });
    child.on('error', (e) => {
      if (job) job.children.delete(child);
      reject(new Error(e.code === 'ENOENT' ? `${cmd} was not found on PATH` : e.message));
    });
    child.on('close', (code) => {
      if (job) job.children.delete(child);
      if (job && job.cancelled) return reject(new Error('cancelled'));
      if (code === 0) return resolve({ bytes, stdout: collect ? Buffer.concat(chunks) : null });
      reject(new Error(`${cmd} failed: ${err.trim().split(/\r?\n/).slice(-2).join(' | ') || 'exit ' + code}`));
    });
  });
}

async function pool(items, n, fn) {
  let i = 0;
  const out = [];
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) {
      const k = i++;
      out[k] = await fn(items[k], k);
    }
  }));
  return out;
}

// Pipes frames from ffmpeg into gifski. Writes to `out`, or counts the bytes when `out` is null.
function runGifski(job, ffArgs, level, fps, w, h, out, onProgress, repeat = true) {
  return new Promise((resolve, reject) => {
    if (job.cancelled) return reject(new Error('cancelled'));
    const ff = spawn('ffmpeg', [...ffArgs, '-f', 'yuv4mpegpipe', '-pix_fmt', 'yuv444p', 'pipe:1'], { windowsHide: true });
    const gs = spawn(GIFSKI, ['--fps', String(fps), '-Q', String(level.quality), '-W', String(w), '-H', String(h),
      '--y4m-color-override', 'bt709', '--repeat', repeat ? '0' : '-1', '--quiet', '-o', out || '-', '-'], { windowsHide: true });
    job.children.add(ff);
    job.children.add(gs);
    let bytes = 0, err = '', open = 2, failed = null;
    ff.stdout.pipe(gs.stdin);
    gs.stdin.on('error', () => {}); // gifski exiting early surfaces through its exit code
    gs.stdout.on('data', (d) => { bytes += d.length; });
    ff.stderr.on('data', (d) => {
      const m = /out_time_(?:us|ms)=(\d+)/.exec(d.toString());
      if (m) { if (onProgress) onProgress(Number(m[1]) / 1e6); } else err = (err + d).slice(-2000);
    });
    gs.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
    const done = (child, name) => (code) => {
      if (!job.children.delete(child)) return; // already handled (error followed by close)
      if (code !== 0 && !failed) failed = name;
      if (failed) { ff.kill(); gs.kill(); }
      if (--open) return;
      if (job.cancelled) return reject(new Error('cancelled'));
      if (failed) return reject(new Error(`${failed} failed: ${err.trim().split(/\r?\n/).slice(-2).join(' | ') || 'unknown error'}`));
      resolve(bytes);
    };
    ff.on('error', () => done(ff, 'ffmpeg')(1));
    gs.on('error', () => done(gs, 'gifski')(1));
    ff.on('close', done(ff, 'ffmpeg'));
    gs.on('close', done(gs, 'gifski'));
  });
}

// ---------- videos ----------

const videos = new Map();

async function probe(file) {
  const { stdout } = await run('ffprobe',
    ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file], { collect: true });
  const j = JSON.parse(stdout.toString());
  const v = (j.streams || []).find((s) => s.codec_type === 'video' && !(s.disposition && s.disposition.attached_pic));
  if (!v) throw new Error('No video stream found in this file.');
  const rate = (r) => {
    const [a, b] = String(r || '0/1').split('/').map(Number);
    return b ? a / b : a || 0;
  };
  let fps = rate(v.avg_frame_rate);
  if (!(fps > 1 && fps < 480)) fps = rate(v.r_frame_rate);
  if (!(fps > 1 && fps < 480)) fps = 30;
  let rot = Number(v.tags && v.tags.rotate) || 0;
  for (const sd of v.side_data_list || []) if (sd.rotation != null) rot = Number(sd.rotation);
  let w = v.width, h = v.height;
  const sar = rate(String(v.sample_aspect_ratio || '1:1').replace(':', '/')) || 1;
  if (Math.abs(sar - 1) > 0.01) w = Math.round(w * sar);
  if (Math.abs(rot) % 180 === 90) [w, h] = [h, w];
  const duration = Number(j.format && j.format.duration) || Number(v.duration) || 0;
  if (!(duration > 0) || !(w > 0) || !(h > 0)) throw new Error('Could not read this video\'s duration or size.');
  const hdr = ['smpte2084', 'arib-std-b67'].includes(v.color_transfer) ? v.color_transfer : null;
  return {
    width: w, height: h, fps, duration, hdr,
    codec: v.codec_name || 'unknown',
    bitrate: Number(j.format && j.format.bit_rate) || 0,
    size: Number(j.format && j.format.size) || 0,
  };
}

async function getVideo(id) {
  if (!/^[a-f0-9]{16}$/.test(id || '')) throw httpError(400, 'Bad video id');
  if (videos.has(id)) return videos.get(id);
  try {
    const v = JSON.parse(await fsp.readFile(path.join(UPLOADS, id + '.json'), 'utf8'));
    await fsp.access(v.path);
    videos.set(id, v);
    return v;
  } catch {
    throw httpError(404, 'Video not found — please upload it again.');
  }
}

async function handleUpload(req, res, url) {
  const name = (url.searchParams.get('name') || 'video').slice(0, 200);
  const ext = (/^\.[a-z0-9]{1,5}$/.exec(path.extname(name).toLowerCase()) || ['.bin'])[0];
  const id = newId();
  const file = path.join(UPLOADS, id + ext);
  await pipeline(req, fs.createWriteStream(file));
  let info;
  try {
    info = await probe(file);
  } catch (e) {
    await rm(file);
    throw httpError(400, e.message);
  }
  let work = file, converted = false;
  if (info.codec === 'gif') {
    // GIFs cannot be seeked or played like video, so an uploaded GIF is turned once into a
    // near-lossless working video (full colour detail, steady frame rate) and everything runs from that.
    work = path.join(UPLOADS, id + '.mp4');
    try {
      await run('ffmpeg', ['-v', 'error', '-y', '-i', file,
        '-vf', `fps=${Math.min(info.fps, 50).toFixed(3)},scale=out_color_matrix=bt709:out_range=tv,format=yuv444p`,
        '-c:v', 'libx264', '-crf', '6', '-preset', 'veryfast', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709',
        '-an', '-movflags', '+faststart', work]);
      const made = await probe(work);
      info = { ...made, codec: 'gif', size: info.size };
    } catch (e) {
      await rm(work);
      await rm(file);
      throw httpError(400, 'Could not read this GIF: ' + e.message);
    }
    await rm(file);
    converted = true;
  }
  const video = { id, name, path: work, info, converted };
  videos.set(id, video);
  await fsp.writeFile(path.join(UPLOADS, id + '.json'), JSON.stringify(video));
  json(res, 200, { id, name, info, encoders: Object.keys(ENCODERS), playUrl: converted ? `/source/${id}` : null });
}

function fpsOptions(src) {
  if (src < 14.5) return [Math.max(1, Math.round(src))];
  const list = [50, 30, 25, 20, 15].filter((f) => f <= src + 0.6);
  const r = Math.round(src);
  if (src < 50 && !list.some((f) => Math.abs(f - src) < 1)) list.push(r);
  return list.sort((a, b) => b - a);
}

// ---------- jobs ----------

const jobs = new Map();

function createJob(kind, key, fn) {
  const now = Date.now();
  for (const [id, j] of jobs) {
    if (j.state !== 'running' && now - j.created > 3600e3) jobs.delete(id);
    if (j.state === 'running' && j.kind === kind && j.key === key) cancelJob(j); // superseded
  }
  const job = { id: newId(), kind, key, state: 'running', progress: 0, message: '', result: null, error: null,
    children: new Set(), cancelled: false, created: now };
  jobs.set(job.id, job);
  fn(job).then(
    (r) => { job.result = r; job.progress = 1; job.state = 'done'; },
    (e) => { job.state = job.cancelled ? 'cancelled' : 'error'; job.error = e.message; },
  );
  return job;
}

function cancelJob(job) {
  job.cancelled = true;
  for (const c of job.children) c.kill();
}

// ---------- crop + loop ----------

// The picture being encoded: the whole frame, or the crop rectangle.
function frameOf(video, crop) {
  if (!crop) return { width: video.info.width, height: video.info.height, filter: '' };
  return { width: crop.w, height: crop.h, filter: `crop=${crop.w}:${crop.h}:${crop.x}:${crop.y},` };
}

function parseCrop(video, c) {
  if (!c) return null;
  const { width, height } = video.info;
  const [x, y, w, h] = [c.x, c.y, c.w, c.h].map((n) => Math.round(Number(n)));
  if (![x, y, w, h].every(Number.isFinite) || x < 0 || y < 0 || w < 16 || h < 16 || x + w > width || y + h > height) {
    throw httpError(400, 'Bad crop rectangle');
  }
  return x === 0 && y === 0 && w === width && h === height ? null : { x, y, w, h };
}

const parseSpeed = (v) => clamp(Number(v) || 1, 0.1, 10);

// Works out the timing of the finished GIF: `clipDur` is the selection after the speed change,
// `outDur` is what is left after the loop treatment.
function applyTiming(o, body) {
  o.speed = parseSpeed(body.speed);
  o.clipDur = o.dur / o.speed;
  if (o.clipDur > 120) throw httpError(400, 'At this speed the GIF would run longer than two minutes. Shorten the selection or speed it up.');
  o.loop = ['crossfade', 'morph', 'bounce'].includes(body.loop) ? body.loop : 'none';
  o.fade = o.loop === 'crossfade' || o.loop === 'morph' ? clamp(Number(body.fade) || 0.5, 0.05, o.clipDur / 3) : 0;
  o.outDur = o.loop === 'bounce' ? Math.max(o.clipDur, 2 * o.clipDur - 2 / o.fps) : o.clipDur - o.fade;
}

// Wraps a per-frame filter chain in the chosen loop treatment. The graph has one unlabelled output.
//  crossfade: the first `fade` seconds are dissolved over the last ones, so the final frame flows
//             straight back into the first. Output is `fade` seconds shorter than the selection.
//  morph:     the last `fade` seconds are replaced by pictures that reshape the end of the clip into
//             its start (see morph.js), made beforehand by prepareMorph and read as one more input.
//             They go in before the filters and captions, so those are not bent along with the footage.
//  bounce:    forward, then backward (without repeating the two end frames).
// Position of a caption/sticker along one axis as an ffmpeg expression (fraction of the frame).
// A followed item is a chain of straight segments between evenly spaced points: each term adds one
// segment's movement as the clock passes through it.
// `t0` is when the path begins, for one that does not start with the clip (a blur in the video editor).
function posExpr(v, axis, t0 = 0) {
  const k = axis === 'x' ? 0 : 1;
  if (!v.path) return (k ? v.y : v.x).toFixed(5);
  const rate = (1 / v.path.dt).toFixed(5), t = t0 ? `(t-${t0.toFixed(4)})` : 't';
  const terms = [];
  for (let i = 1; i < v.path.pts.length; i++) {
    const d = v.path.pts[i][k] - v.path.pts[i - 1][k];
    if (Math.abs(d) >= 5e-6) terms.push(`${d < 0 ? '-' : '+'}${Math.abs(d).toFixed(5)}*clip(${t}*${rate}-${i - 1},0,1)`);
  }
  // ffmpeg refuses expressions nested more than about a hundred deep, so the sum is built in groups.
  let e = v.path.pts[0][k].toFixed(5);
  for (let i = 0; i < terms.length; i += 10) e += `+(0${terms.slice(i, i + 10).join('')})`;
  return e;
}

// A value that changes between keyframes ([time, value] pairs) as an ffmpeg expression: straight
// lines between the keys, held before the first and after the last.
function keyExpr(keys) {
  let e = keys[0][1].toFixed(5);
  for (let i = 1; i < keys.length; i++) {
    const d = keys[i][1] - keys[i - 1][1], t0 = keys[i - 1][0], span = Math.max(1e-3, keys[i][0] - t0);
    if (Math.abs(d) >= 1e-5) e += `${d < 0 ? '-' : '+'}${Math.abs(d).toFixed(5)}*clip((t${t0 < 0 ? '+' : '-'}${Math.abs(t0).toFixed(4)})/${span.toFixed(4)},0,1)`;
  }
  return e;
}

// Filters (the looks, effects and natural fix from the Photo filters tab) applied to every frame,
// in RGB. The browser works them out and sends a recipe: a colour table and up to two layers as
// pictures (extra inputs after the captions and stickers), and numbers for the rest, which are
// fractions of the frame's short side so they come out the same at every size.
function fxGraph(o, w, h, first) {
  const f = o.fx;
  if (!f) return '';
  const u = Math.min(w, h);
  let n = first ?? (o.overlays || []).length + 1, g = ',format=gbrp'; // n: the input the first filter picture arrives on
  // A blurred copy mixed back in. (blend's opacity is the share of its first input in normal mode, but of the effect in the others.)
  const soften = (sigma, mode, opacity, tag) => {
    if (sigma < 0.25 || opacity < 0.005) return;
    g += `,split[x${tag}a][x${tag}b];[x${tag}b]gblur=sigma=${sigma.toFixed(2)}[x${tag}c];${mode === 'normal' ? `[x${tag}c][x${tag}a]` : `[x${tag}a][x${tag}c]`}blend=all_mode=${mode}:all_opacity=${opacity.toFixed(3)}`;
  };
  if (f.tilt) { // turned a little, then the middle is cut out and enlarged so no empty corners show
    const t = Math.abs(f.tilt), z = Math.cos(t) + Math.sin(t) * Math.max(w / h, h / w);
    g += `,rotate=${f.tilt.toFixed(5)}:ow=iw:oh=ih:bilinear=1,crop=${Math.max(2, Math.round(w / z))}:${Math.max(2, Math.round(h / z))},scale=${w}:${h}:flags=bicubic`;
  }
  if (f.soft) {
    soften(f.soft[0] * u, 'normal', f.soft[1], 's');
    soften(f.soft[2] * u, 'normal', f.soft[3], 'h');
  }
  // (haldclut mixes up the colour channels on planar RGB, so it gets packed RGB)
  if (f.clut) g += `,format=rgb24[xl];[${n++}:v]format=rgb24[xk];[xl][xk]haldclut,format=gbrp`;
  if (f.shift) {
    const dx = Math.max(1, Math.round(f.shift * u));
    g += `,rgbashift=rh=${-dx}:bh=${dx}`;
  }
  if (f.glow) soften(f.glow[0] * u, 'screen', f.glow[1], 'g');
  if (f.screen) g += `[xm];[${n++}:v]scale=${w}:${h}:flags=bicubic,format=gbrp[xn];[xm][xn]blend=all_mode=screen`;
  if (f.top) g += `[xo];[${n++}:v]scale=${w}:${h}:flags=bicubic[xp];[xo][xp]overlay=format=gbrp`;
  // Grain changes on every frame, as it does on film. It is brightness noise, so it is added away from RGB.
  const grain = Math.min(60, Math.round(Math.hypot(70 * f.noise, 80 * f.grain)));
  if (grain >= 2) g += `,format=yuv444p,noise=c0s=${grain}:c0f=t+u,format=gbrp`;
  return g;
}
const fxInputs = (o) => (o.fx ? [o.fx.clut, o.fx.screen, o.fx.top].filter(Boolean).flatMap((file) => ['-i', file]) : []);
const morphInputs = (o, w, h) => (o.morph
  ? ['-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', `${w}x${h}`, '-framerate', String(o.fps), '-i', o.morph.file] : []);
const extraInputs = (o) => (o.overlays || []).length + fxInputs(o).length / 2 + (o.morph ? 1 : 0);

function parseFx(f) {
  if (!f || typeof f !== 'object') return null;
  const num = (v, lo, hi) => {
    v = Number(v || 0);
    if (!Number.isFinite(v)) throw httpError(400, 'Bad filter settings');
    return clamp(v, lo, hi);
  };
  const pic = (id) => {
    if (id == null) return null;
    const file = path.join(WORK, `${id}.png`);
    if (!/^ov-[a-f0-9]{16}$/.test(id) || !fs.existsSync(file)) throw httpError(400, 'A filter layer was not found — please try again.');
    return file;
  };
  const pair = (a, hi) => (Array.isArray(a) ? a.map((v, i) => num(v, 0, i % 2 ? 1 : hi)) : null);
  const o = { clut: pic(f.clut), screen: pic(f.screen), top: pic(f.top), tilt: num(f.tilt, -0.2, 0.2), shift: num(f.shift, 0, 0.05),
    noise: num(f.noise, 0, 1), grain: num(f.grain, 0, 1), soft: pair(f.soft, 0.1), glow: pair(f.glow, 0.1) };
  if (o.soft && o.soft.length !== 4) throw httpError(400, 'Bad filter settings');
  if (o.glow && o.glow.length !== 2) throw httpError(400, 'Bad filter settings');
  return o;
}

// Captions and stickers (inputs 1..n, one transparent PNG each) are laid over the frames before the
// loop treatment, in RGB so their colours and edges stay exact. Each can have its own times on screen
// and its own path across the frame.
function loopGraph(chain, o, w, h) {
  const m = o.morph;
  let src = `[0:v]${chain}` + (m ? `,format=gbrp,trim=end_frame=${m.total - m.frames},setpts=PTS-STARTPTS[lb];` +
    `[${extraInputs(o)}:v]format=gbrp,setsar=1[lx];[lb][lx]concat=n=2:v=1:a=0` : '') + fxGraph(o, w, h);
  (o.overlays || []).forEach((v, i) => {
    // A lasso blur's picture is not shown: it is laid on black like any other item (so it moves, turns,
    // comes and goes and fades the same way), and the result says how much of a blurred copy of the frame
    // to show at each point.
    if (v.blur) {
      src += `,format=gbrp,split=3[zk${i}][zu${i}][zz${i}];[zu${i}]gblur=sigma=${Math.max(0.3, v.blur * h).toFixed(2)}[zg${i}];[zz${i}]drawbox=x=0:y=0:w=iw:h=ih:color=black:t=fill`;
      layItem(v, i);
      src += `,extractplanes=g[zm${i}];[zg${i}][zm${i}]alphamerge[za${i}];[zk${i}][za${i}]overlay=format=gbrp`;
    } else layItem(v, i);
  });
  function layItem(v, i) {
    const at = `:x='W*(${posExpr(v, 'x')})-w/2':y='H*(${posExpr(v, 'y')})-h/2'`;
    // Frame times are not exact, so a stretch that runs to the end of the clip is left open-ended
    // (otherwise the final frame can fall a hair outside it and lose the item) and the others get a
    // small tolerance.
    const span = (r) => `between(t,${(r[0] - 0.002).toFixed(3)},${r[1] >= o.clipDur - 0.03 ? '1e6' : (r[1] + 0.002).toFixed(3)})`;
    const between = (r) => `:enable='${span(r)}'`;
    if (!v.dyn) {
      const sw = Math.max(1, Math.round(v.wf * w)), sh = Math.max(1, Math.round(v.hf * h));
      src += `[b${i}];[${i + 1}:v]scale=${sw}:${sh}:flags=lanczos[s${i}];[b${i}][s${i}]overlay=format=gbrp${at}` +
        (v.win ? `:enable='${v.win.map(span).join('+')}'` : '');
      return;
    }
    // An item whose size, angle or opacity changes: its picture arrives as a stream of frames, is
    // turned inside its own square, faded per appearance, and resized frame by frame.
    const sw = v.wf * w, sh = v.hf * h, size = keyExpr(v.size);
    const scale = v.size.some((k) => Math.abs(k[1] - v.size[0][1]) > 1e-4)
      ? `scale=w='max(2,${sw.toFixed(2)}*(${size}))':h='max(2,${sh.toFixed(2)}*(${size}))':eval=frame:flags=bilinear`
      : `scale=${Math.max(2, Math.round(sw * v.size[0][1]))}:${Math.max(2, Math.round(sh * v.size[0][1]))}:flags=lanczos`;
    const turn = v.rot.some((k) => Math.abs(k[1]) > 0.01) ? `,rotate=a='(${keyExpr(v.rot)})*PI/180':c=none:ow=iw:oh=ih` : '';
    const wins = v.win || [null];
    // An animated mask hides strips along the item's sides. The picture's transparency layer is
    // pulled out, black blocks are slid over the parts to hide, and it is put back.
    let head = `[${i + 1}:v]format=rgba`;
    if (v.mask && v.mask.fade) {
      // A fading mask does not slide: between two keyframes the part that differs fades in or out.
      // The mask is built as its own picture (white where the item shows): the first keyframe's,
      // with each later one faded in over it across the time since the keyframe before, and the
      // item's transparency layer is multiplied by it.
      const { pw, ph, box, keys } = v.mask;
      const rect = (k) => { // the part left showing, in the picture's pixels; a side that is not masked is left open
        const x0 = k[1] > 0.0005 ? Math.round(pw * (box[0] + box[2] * k[1])) : 0, x1 = k[3] > 0.0005 ? Math.round(pw * (box[0] + box[2] * (1 - k[3]))) : pw;
        const y0 = k[2] > 0.0005 ? Math.round(ph * (box[1] + box[3] * k[2])) : 0, y1 = k[4] > 0.0005 ? Math.round(ph * (box[1] + box[3] * (1 - k[4]))) : ph;
        return [x0, y0, Math.max(0, x1 - x0), Math.max(0, y1 - y0)];
      };
      const pic = (r) => `color=c=black:s=${pw}x${ph}:r=${o.fps}:d=${(o.clipDur + 1).toFixed(3)}` +
        (r[2] && r[3] ? `,drawbox=x=${r[0]}:y=${r[1]}:w=${r[2]}:h=${r[3]}:color=white:t=fill` : '');
      let first = 0; // the last keyframe at or before the start of the clip is where it begins
      keys.forEach((k, n) => { if (k[0] <= 0) first = n; });
      let last = rect(keys[first]), n = 0;
      head += `,split[mc${i}][ma${i}];[ma${i}]alphaextract,format=gbrp[mp${i}];${pic(last)},format=gbrp[mf${i}_0]`;
      for (let k = first + 1; k < keys.length && keys[k - 1][0] < o.clipDur; k++) {
        const r = rect(keys[k]), t0 = keys[k - 1][0], t1 = keys[k][0];
        if (String(r) === String(last)) continue;
        last = r;
        if (t0 < 0) { // the clip starts part-way through this fade, so it starts part-way faded
          head += `;${pic(r)},format=rgba,colorchannelmixer=aa=${(-t0 / (t1 - t0)).toFixed(4)}[mh${i}];[mf${i}_${n}][mh${i}]overlay=format=gbrp[mf${i}_${n + 1}]`;
          n++;
        }
        head += `;${pic(r)},format=yuva444p,fade=t=in:st=${Math.max(0, t0).toFixed(4)}:d=${Math.max(1e-3, t1 - Math.max(0, t0)).toFixed(4)}:alpha=1[ml${i}_${n}]` +
          `;[mf${i}_${n}][ml${i}_${n}]overlay=format=gbrp[mf${i}_${n + 1}]`;
        n++;
      }
      head += `;[mp${i}][mf${i}_${n}]blend=all_mode=multiply,extractplanes=g[mg${i}];[mc${i}][mg${i}]alphamerge`;
    } else if (v.mask) {
      const { pw, ph, box, keys } = v.mask;
      const [bx, by, bw, bh] = box.map((n) => n.toFixed(5));
      const sides = [ // [which value, where the block's left edge goes, where its top edge goes]
        [1, (E) => `if(gt(${E},0.0005),-w+W*(${bx}+${bw}*(${E})),-w-10)`, () => '0'],
        [3, (E) => `if(gt(${E},0.0005),W*(${bx}+${bw}*(1-(${E}))),W+10)`, () => '0'],
        [2, () => '0', (E) => `if(gt(${E},0.0005),-h+H*(${by}+${bh}*(${E})),-h-10)`],
        [4, () => '0', (E) => `if(gt(${E},0.0005),H*(${by}+${bh}*(1-(${E}))),H+10)`],
      ].filter((d) => keys.some((k) => k[d[0]] > 0.0005));
      if (sides.length) {
        head += `,split[mc${i}][ma${i}];[ma${i}]alphaextract,format=gbrp[mp${i}_0]`;
        sides.forEach((d, n) => {
          const E = keyExpr(keys.map((k) => [k[0], k[d[0]]]));
          head += `;color=c=black:s=${pw}x${ph}:r=${o.fps}:d=${(o.clipDur + 1).toFixed(3)}[mk${i}_${n}]` +
            `;[mp${i}_${n}][mk${i}_${n}]overlay=format=gbrp:x='${d[1](E)}':y='${d[2](E)}'[mp${i}_${n + 1}]`;
        });
        head += `;[mp${i}_${sides.length}]extractplanes=g[mg${i}];[mc${i}][mg${i}]alphamerge`;
      }
    }
    src += `[b${i}];${head}${turn}` +
      (wins.length > 1 ? `,split=${wins.length}${wins.map((_, j) => `[q${i}_${j}]`).join('')}` : `[q${i}_0]`);
    wins.forEach((r, j) => {
      let fades = '';
      if (r) {
        const fi = Math.min(v.fadeIn, (r[1] - r[0]) / 2), fo = Math.min(v.fadeOut, (r[1] - r[0]) / 2);
        if (fi > 0.01) fades += `fade=t=in:st=${r[0].toFixed(3)}:d=${fi.toFixed(3)}:alpha=1,`;
        // A fade-out that runs to the end of the clip finishes one frame after it, so the final frame is not blank.
        const late = r[1] >= o.clipDur - 0.03 ? 1 / o.fps : 0;
        if (fo > 0.01) fades += `fade=t=out:st=${(r[1] - fo + late).toFixed(3)}:d=${fo.toFixed(3)}:alpha=1,`;
      }
      src += `;[q${i}_${j}]${fades}${scale}[s${i}_${j}];[b${i}${j ? `_${j}` : ''}][s${i}_${j}]overlay=format=gbrp${at}${r ? between(r) : ''}` +
        (j < wins.length - 1 ? `[b${i}_${j + 1}]` : '');
    });
  }
  if (o.loop === 'bounce') {
    return `${src},split[f][b];[f]trim=start_frame=1,setpts=PTS-STARTPTS[f2];` +
      `[b]reverse,trim=start_frame=1,setpts=PTS-STARTPTS[b2];[f2][b2]concat=n=2:v=1:a=0`;
  }
  if (o.loop === 'crossfade') {
    const x = o.fade.toFixed(3);
    return `${src},split[a][b];[a]trim=start=${x},setpts=PTS-STARTPTS[m];[b]trim=end=${x},setpts=PTS-STARTPTS[h];` +
      `[m][h]xfade=transition=fade:duration=${x}:offset=${(o.clipDur - 2 * o.fade).toFixed(3)}`;
  }
  if (m) return `${src},trim=start_frame=${m.frames},setpts=PTS-STARTPTS`;
  return src;
}

// Makes the in-between pictures for a morph loop at one output size and leaves them in a file for
// loopGraph to read. `chain` is the same per-frame chain the encode will use, so the pictures match
// it exactly. The whole selection is run through once and only its first and last frames are kept.
// Measuring the movement is the slow part and does not depend on the size, so it is done once per job.
async function prepareMorph(job, video, o, chain, w, h) {
  await dropMorph(o);
  if (o.loop !== 'morph') return;
  if (job) job.message = 'Working out the morph';
  const size = w * h * 3, want = Math.max(1, Math.round(o.fade * o.fps));
  const head = [], ring = [];
  let cur = Buffer.allocUnsafe(size), fill = 0, total = 0;
  await run('ffmpeg', ['-v', 'error', '-ss', o.start.toFixed(3), '-t', o.dur.toFixed(3), '-i', video.path,
    '-vf', `${chain},format=rgb24`, '-f', 'rawvideo', 'pipe:1'], {
    job,
    onStdout: (d) => {
      for (let at = 0; at < d.length;) {
        const n = Math.min(size - fill, d.length - at);
        d.copy(cur, fill, at, at + n);
        fill += n; at += n;
        if (fill < size) break;
        if (total < want) head.push(Buffer.from(cur));
        ring.push(cur);
        cur = ring.length > want ? ring.shift() : Buffer.allocUnsafe(size);
        fill = 0; total++;
      }
    },
  });
  const frames = Math.min(want, Math.floor((total - 1) / 2));
  if (frames < 1) return; // too short to morph: it is cut straight
  const tail = ring.slice(-frames);
  head.length = frames;
  if (!o.morphFlows || o.morphFlows.fields.length !== frames) o.morphFlows = morph.measurePairs(tail, head, w, h);
  if (job && job.cancelled) throw new Error('cancelled');
  const file = path.join(WORK, `mf-${newId()}.raw`);
  await fsp.writeFile(file, morph.morphFrames(tail, head, w, h, o.morphFlows));
  o.morph = { file, frames, total };
}
async function dropMorph(o) {
  if (o.morph) await rm(o.morph.file);
  o.morph = null;
}

// Looks for the cut that loops best, for footage that naturally repeats. A loop is seamless when
// the frames around the end look like the frames around the start, so several frames on each side
// of both points are compared (which also makes the motion carry on in the same direction), in
// colour and at the video's own frame rate. The end may move a lot and the start a little. Every
// length is tried on tiny frames first; the best start for each length is then judged on bigger ones.
async function findLoop(job, video, start, dur, crop) {
  const F = Math.min(60, video.info.fps), total = video.info.duration;
  const W = 3, WT = [1, 2, 3, 4, 3, 2, 1]; // frames compared on each side of the seam, the nearest counting most
  const shift = Math.min(1, dur * 0.2); // how far the start may move
  const maxLen = Math.min(MAX_CLIP, Math.max(dur * 1.5, dur + 2));
  const minLen = Math.max(0.5, dur * 0.5);
  const t0 = Math.max(0, Math.round((start - shift - W / F) * F) / F);
  const t1 = Math.min(total, start + shift + maxLen + (W + 2) / F);
  const NW = 64, NH = 36, P = NW * NH * 3;
  job.message = 'Reading frames';
  const { stdout: px } = await run('ffmpeg', ['-v', 'error', '-ss', t0.toFixed(3), '-t', (t1 - t0).toFixed(3),
    '-i', video.path, '-vf', `${frameOf(video, crop).filter}fps=${F.toFixed(3)},scale=${NW}:${NH}:flags=area${tonemap(video.info)},format=rgb24`,
    '-f', 'rawvideo', 'pipe:1'], { job, collect: true });
  const n = Math.floor(px.length / P);
  job.message = 'Comparing frames';
  // Tiny copies (16x9) for the first pass.
  const CW = NW / 4, CH = NH / 4, Q = CW * CH * 3, small = new Float32Array(n * Q);
  for (let f = 0; f < n; f++) {
    for (let y = 0; y < NH; y++) {
      for (let x = 0; x < NW; x++) {
        const o = f * P + (y * NW + x) * 3, q = f * Q + ((y >> 2) * CW + (x >> 2)) * 3;
        small[q] += px[o] / 16; small[q + 1] += px[o + 1] / 16; small[q + 2] += px[o + 2] / 16;
      }
    }
  }
  const diff = (buf, len, a, b) => {
    let sum = 0;
    for (let i = 0, ao = a * len, bo = b * len; i < len; i++) {
      const d = buf[ao + i] - buf[bo + i];
      sum += d * d;
    }
    return sum / len;
  };
  // How unlike the surroundings of frame s and frame e are.
  const seam = (buf, len, s, e, memo) => {
    let sum = 0, wt = 0;
    for (let j = -W; j <= W; j++) {
      const a = s + j, b = e + j;
      if (a < 0 || b >= n) continue;
      let d;
      if (memo) {
        const key = a * n + b;
        d = memo.get(key);
        if (d === undefined) memo.set(key, d = diff(buf, len, a, b));
      } else d = diff(buf, len, a, b);
      sum += WT[j + W] * d;
      wt += WT[j + W];
    }
    return sum / wt;
  };
  const s0 = Math.round((start - t0) * F), sr = Math.round(shift * F);
  const sLo = Math.max(0, s0 - sr), sHi = Math.min(n - 2, s0 + sr);
  const kLo = Math.ceil(minLen * F), kHi = Math.floor(maxLen * F + 1e-6), k0 = dur * F;
  // Among equally good cuts, the one nearest to what was selected wins.
  const lean = (s, k) => 1 + 0.15 * Math.abs(s - s0) / Math.max(1, sr) + 0.15 * Math.abs(k - k0) / k0;
  const memo = new Map(), perLen = new Map();
  for (let s = sLo; s <= sHi; s++) {
    for (let k = kLo; k <= kHi && s + k < n; k++) {
      const score = (seam(small, Q, s, s + k, memo) + 4) * lean(s, k);
      const p = perLen.get(k);
      if (!p || score < p.score) perLen.set(k, { s, k, score });
    }
    if (job.cancelled) throw new Error('cancelled');
  }
  if (!perLen.size) throw new Error('There is not enough footage around the selection to search for a loop.');
  const fine = [];
  for (const c of perLen.values()) {
    for (const s of [c.s - 1, c.s, c.s + 1]) { // the tiny frames may be one frame off
      if (s < sLo || s > sHi || s + c.k >= n) continue;
      const raw = seam(px, P, s, s + c.k);
      fine.push({ s, k: c.k, raw, score: (raw + 4) * lean(s, c.k) }); // +4: differences this small cannot be seen, so nearness decides
    }
  }
  fine.sort((p, q) => p.score - q.score);
  const picks = []; // the best cut, then the best ones of clearly different lengths
  for (const c of fine) {
    if (picks.length && Math.sqrt(c.raw) > Math.max(2, 1.5 * Math.sqrt(picks[0].raw))) continue; // not worth offering
    if (picks.every((p) => Math.abs(p.k - c.k) > Math.max(3, 0.2 * F))) picks.push(c);
    if (picks.length === 4) break;
  }
  let step = 0;
  for (let i = sLo + 1; i < n; i++) step += diff(px, P, i, i - 1);
  step = Math.sqrt(step / Math.max(1, n - 1 - sLo));
  const out = picks.map((c) => ({ start: t0 + c.s / F, end: t0 + (c.s + c.k) / F, seam: Math.sqrt(c.raw) }));
  return { ...out[0], step, picks: out };
}

// Looks for the best place to go from one clip to the next: the end of the first may move back and
// the start of the second forward, to the two moments that look most alike, with the frames around
// them alike too (so the motion carries on across the cut). `a` and `b` are { video, from, to }, the
// part of each file in use. Works like findLoop: every pairing on tiny frames, the best on bigger ones.
async function findJoin(job, a, b) {
  const F = clamp(Math.min(a.video.info.fps || 30, b.video.info.fps || 30), 5, 30);
  const W = 3, WT = [1, 2, 3, 4, 3, 2, 1];
  const NW = 64, NH = 36, P = NW * NH * 3, CW = NW / 4, CH = NH / 4, Q = CW * CH * 3;
  const reach = (c) => clamp((c.to - c.from) * 0.45, 0, 4); // how much of each clip may be given up
  const ra = reach(a), rb = reach(b);
  if (ra < 2 / F || rb < 2 / F) throw new Error('These clips are too short to look for a better cut.');
  const read = async (video, t0, t1) => {
    const still = video.kind === 'image';
    const { stdout: px } = await run('ffmpeg', ['-v', 'error', ...(still ? ['-loop', '1', '-framerate', F.toFixed(3)] : ['-ss', t0.toFixed(3)]), '-t', (t1 - t0).toFixed(3),
      '-i', video.path, '-vf', `fps=${F.toFixed(3)},scale=${NW}:${NH}:flags=area${still ? '' : tonemap(video.info)},format=rgb24`, '-f', 'rawvideo', 'pipe:1'], { job, collect: true });
    const n = Math.floor(px.length / P), small = new Float32Array(n * Q);
    for (let f = 0; f < n; f++) {
      for (let y = 0; y < NH; y++) {
        for (let x = 0; x < NW; x++) {
          const o = f * P + (y * NW + x) * 3, q = f * Q + ((y >> 2) * CW + (x >> 2)) * 3;
          small[q] += px[o] / 16; small[q + 1] += px[o + 1] / 16; small[q + 2] += px[o + 2] / 16;
        }
      }
    }
    return { px, small, n, t0 };
  };
  job.message = 'Reading frames';
  const endA = a.video.kind === 'image' ? a.to : Math.min(a.video.info.duration, a.to + W / F);
  const A = await read(a.video, Math.max(0, a.to - ra - W / F), endA);
  const B = await read(b.video, Math.max(0, b.from - W / F), Math.min(b.video.kind === 'image' ? b.to : b.video.info.duration, b.from + rb + W / F));
  job.message = 'Comparing frames';
  const diff = (x, xi, y, yi, len) => {
    let sum = 0;
    for (let i = 0, xo = xi * len, yo = yi * len; i < len; i++) { const d = x[xo + i] - y[yo + i]; sum += d * d; }
    return sum / len;
  };
  // How unlike the surroundings of frame e of the first clip and frame s of the second are.
  const seam = (key, len, e, s) => {
    let sum = 0, wt = 0;
    for (let j = -W; j <= W; j++) {
      if (e + j < 0 || e + j >= A.n || s + j < 0 || s + j >= B.n) continue;
      sum += WT[j + W] * diff(A[key], e + j, B[key], s + j, len);
      wt += WT[j + W];
    }
    return wt ? sum / wt : Infinity;
  };
  const e0 = Math.min(A.n - 1, Math.round((a.to - A.t0) * F)), s0 = Math.max(0, Math.round((b.from - B.t0) * F)); // the cut as it is now
  const eLo = Math.max(1, e0 - Math.round(ra * F)), sHi = Math.min(B.n - 2, s0 + Math.round(rb * F));
  // Among equally good cuts, the one that gives up least footage wins.
  const lean = (e, s) => 1 + 0.2 * (e0 - e) / Math.max(1, e0 - eLo) + 0.2 * (s - s0) / Math.max(1, sHi - s0);
  const rough = [];
  for (let e = eLo; e <= e0; e++) {
    for (let s = s0; s <= sHi; s++) rough.push({ e, s, score: (seam('small', Q, e, s) + 4) * lean(e, s) });
    if (job.cancelled) throw new Error('cancelled');
    job.progress = 0.3 + 0.6 * (e - eLo) / Math.max(1, e0 - eLo);
    if (e % 8 === 0) await new Promise(setImmediate);
  }
  if (!rough.length) throw new Error('There is not enough footage around the cut to look for a better one.');
  rough.sort((p, q) => p.score - q.score);
  let best = null;
  for (const c of rough.slice(0, 40)) {
    const raw = seam('px', P, c.e, c.s), score = (raw + 4) * lean(c.e, c.s);
    if (!best || score < best.score) best = { ...c, raw, score };
  }
  const now = Math.sqrt(seam('px', P, e0, s0));
  let step = 0;
  for (let i = 1; i < A.n; i++) step += diff(A.px, i, A.px, i - 1, P);
  step = Math.sqrt(step / Math.max(1, A.n - 1));
  return { aEnd: a.video.kind === 'image' ? a.to - (e0 - best.e) / F : A.t0 + best.e / F, bStart: b.video.kind === 'image' ? b.from + (best.s - s0) / F : B.t0 + best.s / F,
    seam: Math.sqrt(best.raw), before: now, step };
}

// Follows a point through the selection so a sticker can ride on it. Works on small colour frames:
// a patch around the point is searched for in each next frame and slowly refreshed, so gradual
// changes in appearance are tolerated. The user can pin the target on several frames ("fix
// points"); between two of them the path is a blend of following forward from the earlier one and
// backward from the later one, so it passes exactly through both. Every frame is marked as found
// or lost, which the editor shows on its timeline.
async function trackPoint(job, video, start, dur, anchors, size) {
  const { width, height, fps } = video.info;
  const k = Math.min(1, 384 / Math.max(width, height));
  const tw = Math.max(16, Math.round(width * k)), th = Math.max(16, Math.round(height * k));
  const F = Math.min(fps, dur > 20 ? 15 : 30);
  job.message = 'Reading frames';
  const { stdout: px } = await run('ffmpeg', ['-v', 'error', '-ss', start.toFixed(3), '-t', dur.toFixed(3), '-i', video.path,
    '-vf', `fps=${F.toFixed(3)},scale=${tw}:${th}:flags=area${tonemap(video.info)},format=rgb24`, '-f', 'rawvideo', 'pipe:1'], { job, collect: true });
  const N = tw * th * 3, n = Math.floor(px.length / N);
  if (n < 1) throw new Error('Could not read frames from the selection.');
  const hp = clamp(Math.round(0.4 * size * th), 7, 24), P = 2 * hp + 1; // patch half-size, from the size of the item
  const R = Math.round(0.07 * Math.max(tw, th)); // how far the point may move between two frames
  const offs = (f, cx, cy, i, j) => f * N + (clamp(cy - hp + j, 0, th - 1) * tw + clamp(cx - hp + i, 0, tw - 1)) * 3;
  const grab = (f, cx, cy) => {
    const t = new Float32Array(P * P * 3);
    for (let j = 0; j < P; j++) {
      for (let i = 0; i < P; i++) {
        const o = offs(f, cx, cy, i, j), q = (j * P + i) * 3;
        t[q] = px[o]; t[q + 1] = px[o + 1]; t[q + 2] = px[o + 2];
      }
    }
    return t;
  };
  // The middle of the patch counts most: its edges are mostly background, which changes as the target moves.
  const wgt = new Float32Array(P * P);
  for (let j = 0; j < P; j++) for (let i = 0; i < P; i++) wgt[j * P + i] = Math.exp(-((i - hp) ** 2 + (j - hp) ** 2) / (2 * (0.45 * hp) ** 2));
  const cost = (f, cx, cy, tpl, step) => {
    let sum = 0, c = 0;
    for (let j = 0; j < P; j += step) {
      for (let i = 0; i < P; i += step) {
        const o = offs(f, cx, cy, i, j), q = (j * P + i) * 3, w = wgt[j * P + i];
        sum += w * (Math.abs(px[o] - tpl[q]) + Math.abs(px[o + 1] - tpl[q + 1]) + Math.abs(px[o + 2] - tpl[q + 2]));
        c += w;
      }
    }
    return sum / (3 * c);
  };

  const byFrame = new Map();
  for (const a of anchors) {
    const fr = clamp(Math.round((a.t - start) * F), 0, n - 1);
    byFrame.set(fr, { f: fr, x: clamp(a.x, 0, 1) * tw - 0.5, y: clamp(a.y, 0, 1) * th - 0.5 });
  }
  const A = [...byFrame.values()].sort((p, q) => p.f - q.f);
  const total = Math.max(1, n - 1 + A[A.length - 1].f - A[0].f);
  let done = 0;
  job.message = 'Following the point';

  // Follows from one fix point in one direction, up to and including frame `end`.
  const runFrom = async (a, dir, end) => {
    const out = [];
    out[a.f] = { x: a.x, y: a.y, ok: 1 };
    const tpl = grab(a.f, Math.round(a.x), Math.round(a.y));
    let cx = a.x, cy = a.y, vx = 0, vy = 0, miss = 0;
    for (let f = a.f + dir; dir > 0 ? f <= end : f >= end; f += dir) {
      if (job.cancelled) throw new Error('cancelled');
      const gx = Math.round(clamp(cx + vx, 0, tw - 1)), gy = Math.round(clamp(cy + vy, 0, th - 1)); // expected position
      let best = null, sumAll = 0, count = 0;
      const reach = Math.min(R * 3, R + miss * 4); // look further afield the longer the target has been missing
      for (let dy = -reach; dy <= reach; dy += 2) {
        for (let dx = -reach; dx <= reach; dx += 2) {
          const raw = cost(f, gx + dx, gy + dy, tpl, 2);
          sumAll += raw; count++;
          const c = raw + 0.05 * Math.hypot(dx, dy); // prefer staying on course
          if (!best || c < best.c) best = { c, x: gx + dx, y: gy + dy };
        }
      }
      let fine = null;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const c = cost(f, best.x + dx, best.y + dy, tpl, 1);
          if (!fine || c < fine.c) fine = { c, x: best.x + dx, y: best.y + dy };
        }
      }
      // A good match is either close to the patch outright, or clearly better than everywhere else nearby
      // (the target is still there but its surroundings changed).
      let ok = 1;
      if (fine.c > 22 && (fine.c > 90 || fine.c > 0.55 * sumAll / count)) { // hidden or gone: keep drifting the way it was going
        ok = 0;
        miss++;
        vx *= 0.9; vy *= 0.9;
        cx = clamp(cx + vx, 0, tw - 1); cy = clamp(cy + vy, 0, th - 1);
      } else {
        miss = 0;
        const sub = (l, r) => { // sub-pixel position from the costs either side of the best match
          const d = l - 2 * fine.c + r;
          return d > 1e-6 ? clamp((l - r) / (2 * d), -0.5, 0.5) : 0;
        };
        const nx = clamp(fine.x + sub(cost(f, fine.x - 1, fine.y, tpl, 1), cost(f, fine.x + 1, fine.y, tpl, 1)), 0, tw - 1);
        const ny = clamp(fine.y + sub(cost(f, fine.x, fine.y - 1, tpl, 1), cost(f, fine.x, fine.y + 1, tpl, 1)), 0, th - 1);
        vx = nx - cx; vy = ny - cy; cx = nx; cy = ny;
        const g = grab(f, fine.x, fine.y); // refresh the patch, faster when the surroundings are changing
        const mix = fine.c < 22 ? 0.1 : 0.25;
        for (let i = 0; i < g.length; i++) tpl[i] = tpl[i] * (1 - mix) + g[i] * mix;
      }
      out[f] = { x: cx, y: cy, ok };
      job.progress = Math.min(0.99, ++done / total);
      if (done % 8 === 0) await new Promise(setImmediate);
    }
    return out;
  };

  const fw = [], bw = [];
  for (let i = 0; i < A.length; i++) {
    fw.push(await runFrom(A[i], 1, i + 1 < A.length ? A[i + 1].f : n - 1));
    bw.push(await runFrom(A[i], -1, i > 0 ? A[i - 1].f : 0));
  }
  const pts = new Array(n);
  for (let f = 0; f < n; f++) {
    if (f <= A[0].f) { pts[f] = bw[0][f]; continue; }
    const last = A.length - 1;
    if (f >= A[last].f) { pts[f] = fw[last][f]; continue; }
    let i = 0;
    while (A[i + 1].f < f) i++;
    if (A[i + 1].f === f) { pts[f] = fw[i + 1][f]; continue; }
    const a = fw[i][f], b = bw[i + 1][f], u = (f - A[i].f) / (A[i + 1].f - A[i].f);
    // A pass that has lost the target says nothing useful while the other one still has it.
    const both = a.ok === b.ok;
    const wa = (1 - u) * (both || a.ok ? 1 : 0) + 1e-6, wb = u * (both || b.ok ? 1 : 0) + 1e-6;
    const apart = Math.hypot(a.x - b.x, a.y - b.y) > 1.5 * hp; // the two passes ended up on different things
    pts[f] = { x: (a.x * wa + b.x * wb) / (wa + wb), y: (a.y * wa + b.y * wb) / (wa + wb),
      ok: (wa >= wb ? a.ok : b.ok) && !(a.ok && b.ok && apart) ? 1 : 0 };
  }
  // Light smoothing takes the last bit of jitter out of the path (fix points stay exactly where they were put).
  const sm = pts.map((p, i) => {
    const l = pts[Math.max(0, i - 1)], r = pts[Math.min(n - 1, i + 1)];
    return byFrame.has(i) ? p : { x: (l.x + 2 * p.x + r.x) / 4, y: (l.y + 2 * p.y + r.y) / 4 };
  });
  return { start, fps: F, ok: pts.map((p) => p.ok).join(''),
    pts: sm.map((p) => [+((p.x + 0.5) / tw).toFixed(5), +((p.y + 0.5) / th).toFixed(5)]) };
}

// Followed stickers make long filter graphs; those go to ffmpeg in a file rather than on the command line.
async function withGraph(graph, fn) {
  if (graph.length < 6000) return fn(['-filter_complex', graph]);
  const file = path.join(WORK, `fg-${newId()}.txt`);
  await fsp.writeFile(file, graph);
  try { return await fn(['-/filter_complex', file]); } finally { await rm(file); }
}
// Still pictures are read once; animated ones are fed in as a stream of frames so time-based filters can work on them.
const overlayInputs = (o) => (o.overlays || []).flatMap((v) => (v.dyn
  ? ['-loop', '1', '-framerate', String(o.fps), '-t', (o.clipDur + 1).toFixed(3), '-i', v.file] : ['-i', v.file]));

// Quick low-res video of the loop exactly as it will be cut (crop, crossfade, morph or bounce, frame rate),
// played through three times so the seam can be judged before spending time on the real encode.
async function makePreview(job, video, o) {
  const frame = frameOf(video, o.crop);
  const even = (n) => Math.max(2, Math.round(n / 2) * 2);
  const w = even(Math.min(frame.width, 480));
  const h = even(w * frame.height / frame.width);
  const chain = `${frame.filter}setpts=PTS/${o.speed},fps=${o.fps},scale=${w}:${h}:flags=bicubic,setsar=1${tonemap(video.info)}`;
  await prepareMorph(job, video, o, chain, w, h);
  const graph = loopGraph(chain, o, w, h);
  const repeats = o.outDur <= 20 ? 3 : 1;
  const name = `pv-${newId()}.mp4`;
  job.message = '';
  try {
  await withGraph(`${graph}${repeats > 1 ? `,loop=loop=${repeats - 1}:size=32767` : ''},format=yuv420p`, (fg) => run('ffmpeg',
    ['-v', 'error', '-y', '-ss', o.start.toFixed(3), '-t', o.dur.toFixed(3), '-i', video.path, ...overlayInputs(o), ...fxInputs(o), ...morphInputs(o, w, h), ...fg,
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-an', '-movflags', '+faststart',
      '-progress', 'pipe:1', '-nostats', path.join(WORK, name)], {
      job,
      onStdout: (d) => {
        const m = /out_time_(?:us|ms)=(\d+)/.exec(d.toString());
        if (m) job.progress = clamp(Number(m[1]) / 1e6 / (o.outDur * repeats), 0, 0.99);
      },
    }));
  } finally { await dropMorph(o); }
  if (video.preview) await rm(path.join(WORK, video.preview));
  video.preview = name;
  return { url: `/preview/${name}`, outDur: o.outDur, repeats };
}

// ---------- analysis ----------
// Encodes a short sample of the selection at every fps/compression combination and returns a size
// model: bytes-per-second at a reference width, plus how size grows with width (size ∝ width^p).

async function analyze(job, video, start, dur, encoder, crop, speed) {
  const info = video.info;
  const frame = frameOf(video, crop);
  const levels = ENCODERS[encoder];
  const chunk = clamp(1.2 * speed, 0.3, 6); // source seconds per sample chunk (about 1.2 s of GIF each)
  const parts = dur <= chunk * 3 + 0.3
    ? [[start, dur]]
    : [0, (dur - chunk) / 2, dur - chunk].map((o) => [start + o, chunk]);
  const sampleDur = parts.reduce((a, p) => a + p[1], 0) / speed;
  const even = (n) => Math.max(2, Math.round(n / 2) * 2);
  const ws = even(Math.min(frame.width, 640));
  const hs = even(ws * frame.height / frame.width);
  const sample = path.join(WORK, `${job.id}-sample.mp4`);

  try {
    job.message = 'Sampling the selection';
    const args = ['-v', 'error', '-y'];
    for (const [s, t] of parts) args.push('-ss', s.toFixed(3), '-t', t.toFixed(3), '-i', video.path);
    const src = parts.length > 1
      ? parts.map((_, i) => `[${i}:v]`).join('') + `concat=n=${parts.length}:v=1:a=0,`
      : '[0:v]';
    args.push('-filter_complex',
      `${src}${frame.filter}setpts=PTS/${speed},fps=${Math.min(info.fps, 60).toFixed(3)},scale=${ws}:${hs}:flags=lanczos,setsar=1${tonemap(info)}`,
      '-c:v', 'libx264', '-crf', '10', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-an', sample);
    await run('ffmpeg', args, { job });

    // Slowing down spreads the source frames out, so higher GIF frame rates would only repeat frames.
    const fpsList = fpsOptions(Math.min(info.fps * speed, 60));
    const w2 = Math.min(ws, 480);
    const w1 = Math.round(w2 * 2 / 3);
    const midFps = fpsList[Math.min(1, fpsList.length - 1)];

    const tasks = [];
    for (const c of levels) {
      for (const f of fpsList) tasks.push({ c, f, w: w1 });
      tasks.push({ c, f: midFps, w: w2, forExponent: true });
    }
    let done = 0;
    job.message = 'Test-encoding options';
    const sizes = await pool(tasks, encoder === 'gifski' ? Math.max(2, PARALLEL >> 1) : PARALLEL, async (t) => {
      const h = Math.max(2, Math.round(t.w * frame.height / frame.width));
      let bytes;
      if (encoder === 'gifski') {
        bytes = await runGifski(job, ['-v', 'error', '-i', sample,
          '-vf', `fps=${t.f},scale=${t.w}:${h}:flags=lanczos:out_color_matrix=bt709`], t.c, t.f, t.w, h, null);
      } else {
        const filter = `fps=${t.f},scale=${t.w}:${h}:flags=lanczos${t.c.denoise ? ',' + DENOISE : ''},split[a][b];` +
          `[a]palettegen=max_colors=${t.c.colors}:stats_mode=full[p];` +
          `[b][p]paletteuse=dither=${t.c.dither}:diff_mode=rectangle`;
        ({ bytes } = await run('ffmpeg',
          ['-v', 'error', '-i', sample, '-filter_complex', filter, '-f', 'gif', 'pipe:1'], { job }));
      }
      job.progress = ++done / tasks.length;
      return bytes;
    });

    const rates = {};
    const comps = [];
    for (const c of levels) {
      rates[c.id] = {};
      let s1 = 0, s2 = 0;
      tasks.forEach((t, i) => {
        if (t.c !== c) return;
        if (t.forExponent) s2 = sizes[i];
        else {
          rates[c.id][t.f] = sizes[i] / sampleDur;
          if (t.f === midFps) s1 = sizes[i];
        }
      });
      const p = w2 > w1 && s1 > 0 && s2 > 0 ? clamp(Math.log(s2 / s1) / Math.log(w2 / w1), 1.0, 2.3) : 1.8;
      comps.push({ id: c.id, label: c.label, desc: c.desc, q: c.q, p });
    }
    return { encoder, start, dur, w1, fpsList, comps, rates };
  } finally {
    await rm(sample);
  }
}

// ---------- final encode ----------
// Encodes at the estimated width, measures the real file, and adjusts the width until the GIF lands
// just under the target (or at source resolution, whichever comes first).

async function encodeOnce(job, video, o, comp, w, file) {
  const info = video.info;
  const frame = frameOf(video, o.crop);
  const h = Math.max(2, Math.round(w * frame.height / frame.width));
  const gifski = o.encoder === 'gifski';
  const matrix = gifski && !info.hdr ? ':out_color_matrix=bt709' : ''; // the tone-map chain already ends in bt709
  const chain = `${frame.filter}setpts=PTS/${o.speed},fps=${o.fps},scale=${w}:${h}:flags=lanczos${matrix},setsar=1` +
    `${tonemap(info)}${comp.denoise ? ',' + DENOISE : ''}`;
  const label = job.message;
  await prepareMorph(job, video, o, chain, w, h);
  job.message = label;
  try {
  const graph = loopGraph(chain, o, w, h) +
    (gifski && (o.overlays.length || o.fx || o.morph) ? ',scale=out_color_matrix=bt709,format=yuv444p' : ''); // back from RGB for gifski
  const input = ['-ss', o.start.toFixed(3), '-t', o.dur.toFixed(3), '-i', video.path, ...overlayInputs(o), ...fxInputs(o), ...morphInputs(o, w, h)];
  const progress = (t) => { job.progress = clamp(t / o.outDur, 0, 0.99); };
  if (gifski) {
    await withGraph(graph, (fg) => runGifski(job, ['-v', 'error', ...input, ...fg, '-progress', 'pipe:2', '-nostats'],
      comp, o.fps, w, h, file, progress, o.repeat));
    return { size: (await fsp.stat(file)).size, height: h };
  }
  const pal = file + '.png';
  try {
    await withGraph(`${graph},palettegen=max_colors=${comp.colors}:stats_mode=full`, (fg) => run('ffmpeg',
      ['-v', 'error', '-y', ...input, ...fg, '-frames:v', '1', '-update', '1', pal], { job }));
    await withGraph(`${graph}[x];[x][${extraInputs(o) + 1}:v]paletteuse=dither=${comp.dither}:diff_mode=rectangle`, (fg) => run('ffmpeg',
      ['-v', 'error', '-y', ...input, '-i', pal, ...fg, '-loop', o.repeat ? '0' : '-1', '-progress', 'pipe:1', '-nostats', file], {
        job,
        onStdout: (d) => {
          const m = /out_time_(?:us|ms)=(\d+)/.exec(d.toString());
          if (m) progress(Number(m[1]) / 1e6);
        },
      }));
  } finally {
    await rm(pal);
  }
  return { size: (await fsp.stat(file)).size, height: h };
  } finally { await dropMorph(o); }
}

async function encodeGif(job, video, o) {
  const info = frameOf(video, o.crop); // width limit is the cropped picture
  const comp = ENCODERS[o.encoder].find((c) => c.id === o.comp);
  const T = o.targetBytes;
  const outId = newId();
  let p = clamp(o.p || 1.8, 0.8, 2.5);
  let w = clamp(Math.round(o.width), 16, info.width);
  let lo = null; // best attempt at or under target
  let hi = null; // smallest attempt over target
  let prev = null;
  const tried = new Set();
  let attempts = 0;

  try {
    while (attempts < 6) {
      attempts++;
      job.progress = 0;
      job.message = `Pass ${attempts}: encoding at ${w}px wide`;
      const file = path.join(WORK, `${outId}-${attempts}.gif`);
      const { size, height } = await encodeOnce(job, video, o, comp, w, file);
      tried.add(w);
      if (size <= T) {
        if (lo) await rm(lo.file);
        lo = { w, height, size, file };
      } else {
        if (!hi || w < hi.w) hi = { w, size };
        await rm(file);
      }
      if (lo && (lo.size >= 0.92 * T || lo.w >= info.width)) break;

      if (prev && prev.w !== w && prev.size !== size) {
        p = clamp(Math.log(size / prev.size) / Math.log(w / prev.w), 0.8, 2.5);
      }
      prev = { w, size };
      const min = lo ? lo.w + 1 : 16;
      const max = hi ? hi.w - 1 : info.width;
      if (min > max) break;
      let next = Math.round(w * Math.pow(0.97 * T / size, 1 / p));
      if (next < min || next > max) next = lo && hi ? Math.round((lo.w + hi.w) / 2) : clamp(next, min, max);
      if (tried.has(next)) break;
      w = next;
    }
    if (!lo) throw new Error('Could not get under the target size even at a tiny resolution. Try a shorter clip, lower frame rate, or a bigger target.');
    const name = `${outId}.gif`;
    await fsp.rename(lo.file, path.join(OUT, name));
    return {
      url: `/out/${name}`,
      downloadName: `${crypto.randomBytes(5).toString('hex')}.gif`,
      size: lo.size, width: lo.w, height: lo.height, fps: o.fps, dur: o.outDur, start: o.start,
      loop: o.loop, fade: o.fade, speed: o.speed, repeat: o.repeat, cropped: !!o.crop, overlay: o.overlays.length > 0, filtered: !!o.fx,
      comp: comp.label, encoder: o.encoder, targetBytes: T, attempts, requestedWidth: Math.round(o.width),
    };
  } catch (e) {
    if (lo) await rm(lo.file);
    throw e;
  }
}

// ---------- video editor ----------
// The editor tab arranges clips, pictures and sounds on layered tracks. Its media is kept alongside the
// GIF maker's uploads (same ids, same folder) with a `kind`, and a finished edit is rendered in one
// ffmpeg run: every clip is its own input, pictures are stacked onto a plain background from the
// bottom track up, and the sound of every clip is mixed together.

const STILLS = ['png', 'mjpeg', 'webp', 'bmp', 'tiff', 'jpeg2000', 'jpegxl', 'av1', 'hevc'];

async function probeMedia(file) {
  const { stdout } = await run('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file], { collect: true });
  const j = JSON.parse(stdout.toString());
  const streams = j.streams || [];
  const v = streams.find((x) => x.codec_type === 'video' && !(x.disposition && x.disposition.attached_pic));
  const hasAudio = streams.some((x) => x.codec_type === 'audio');
  const format = String(j.format && j.format.format_name || '');
  if (!v) {
    const duration = Number(j.format && j.format.duration) || 0;
    if (!hasAudio || !(duration > 0)) throw new Error('This file has no picture or sound that can be used.');
    return { kind: 'audio', hasAudio: true, info: { duration, size: Number(j.format.size) || 0 } };
  }
  // A still picture: an image format, or a single frame with no running time.
  const frames = Number(v.nb_frames) || 0;
  const still = /image2|_pipe$|^(png|jpeg|webp|bmp|tiff)/.test(format) && v.codec_name !== 'gif' && frames <= 1 && STILLS.includes(v.codec_name) &&
    !(Number(j.format.duration) > 0.2 && !/image2|_pipe/.test(format));
  if (still) {
    let rot = 0;
    for (const sd of v.side_data_list || []) if (sd.rotation != null) rot = Number(sd.rotation);
    const [width, height] = Math.abs(rot) % 180 === 90 ? [v.height, v.width] : [v.width, v.height];
    if (!(width > 0 && height > 0)) throw new Error('Could not read this picture.');
    return { kind: 'image', hasAudio: false, info: { width, height, duration: 0, hdr: null, codec: v.codec_name, size: Number(j.format.size) || 0 } };
  }
  return { kind: 'video', hasAudio, info: await probe(file) };
}

// GIFs cannot be seeked or played like video, so one is turned into a near-lossless working video.
async function gifToVideo(file, out, info) {
  await run('ffmpeg', ['-v', 'error', '-y', '-i', file,
    '-vf', `fps=${Math.min(info.fps, 50).toFixed(3)},scale=out_color_matrix=bt709:out_range=tv,format=yuv444p`,
    '-c:v', 'libx264', '-crf', '6', '-preset', 'veryfast', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709',
    '-an', '-movflags', '+faststart', out]);
  return { ...(await probe(out)), codec: 'gif', size: info.size };
}

async function handleMediaUpload(req, res, url) {
  const name = (url.searchParams.get('name') || 'file').slice(0, 200);
  const ext = (/^\.[a-z0-9]{1,5}$/.exec(path.extname(name).toLowerCase()) || ['.bin'])[0];
  const id = newId();
  const file = path.join(UPLOADS, id + ext);
  await pipeline(req, fs.createWriteStream(file));
  let m, work = file, converted = false;
  try {
    m = await probeMedia(file);
    if (m.kind === 'video' && m.info.codec === 'gif') {
      work = path.join(UPLOADS, id + '.mp4');
      m.info = await gifToVideo(file, work, m.info);
      await rm(file);
      converted = true;
    }
  } catch (e) {
    await rm(file);
    if (work !== file) await rm(work);
    throw httpError(400, e.message);
  }
  const media = { id, name, path: work, kind: m.kind, hasAudio: m.hasAudio, info: m.info, converted };
  videos.set(id, media);
  await fsp.writeFile(path.join(UPLOADS, id + '.json'), JSON.stringify(media));
  json(res, 200, { id, name, kind: m.kind, hasAudio: m.hasAudio, info: m.info, playUrl: converted ? `/source/${id}` : null });
}

const MAX_EDIT = 600; // seconds

async function parseEdit(body) {
  const num = (v, lo, hi, what) => {
    v = Number(v);
    if (!Number.isFinite(v) || v < lo || v > hi) throw httpError(400, `Bad edit settings (${what})`);
    return v;
  };
  const even = (n) => Math.round(n / 2) * 2;
  const p = { w: even(num(body.w, 16, 3840, 'width')), h: even(num(body.h, 16, 3840, 'height')), fps: num(body.fps || 30, 1, 60, 'frame rate'),
    bg: /^#[0-9a-f]{6}$/i.test(body.bg || '') ? body.bg.slice(1) : '000000', clips: [], fx: parseFx(body.fx) };
  if (!Array.isArray(body.clips) || !body.clips.length) throw httpError(400, 'There is nothing on the timeline yet.');
  if (body.clips.length > 200) throw httpError(400, 'That is too many clips — 200 at most.');
  for (const c of body.clips) {
    const media = await getVideo(c.media);
    const kind = media.kind || 'video';
    const o = { media, kind, start: num(c.start, 0, MAX_EDIT, 'start'), dur: num(c.dur, 0.03, MAX_EDIT, 'length'), in: 0,
      layer: Math.round(num(c.layer || 0, 0, 100, 'track')), volume: num(c.volume ?? 1, 0, 4, 'volume'), muted: !!c.muted };
    if (kind !== 'image') {
      o.in = num(c.in || 0, 0, media.info.duration, 'trim');
      o.dur = Math.min(o.dur, media.info.duration - o.in);
      if (o.dur < 0.03) continue;
    }
    if (kind !== 'audio') {
      const b = c.box || {};
      if (c.morph != null && c.blur == null) o.morph = num(c.morph, 0.1, 3, 'transition'); // morphs in from the clip before it on its track
      if (c.crop) { // how much is cut from each side of the clip's picture
        const k = ['l', 't', 'r', 'b'].map((n) => num(c.crop[n] || 0, 0, 0.96, 'crop'));
        if (k[0] + k[2] > 0.96 || k[1] + k[3] > 0.96) throw httpError(400, 'Bad crop');
        if (k.some((v) => v > 0.0005)) o.crop = k;
      }
      if (c.mask) { // how much of the clip is hidden from each side; the rest stays where it is
        const k = ['l', 't', 'r', 'b'].map((n) => num(c.mask[n] || 0, 0, 0.96, 'mask'));
        if (k[0] + k[2] > 0.96 || k[1] + k[3] > 0.96) throw httpError(400, 'Bad mask');
        if (k.some((v) => v > 0.0005)) o.mask = k;
      }
      o.box = { x: num(b.x ?? 0.5, -5, 6, 'position'), y: num(b.y ?? 0.5, -5, 6, 'position'), w: num(b.w ?? 1, 0.005, 20, 'size'), h: num(b.h ?? 1, 0.005, 20, 'size') };
      if (c.blur != null && kind === 'image') { // a lasso blur: its picture is the shape to blur inside, and it may move along a path
        o.blur = num(c.blur, 0.0005, 0.5, 'blur');
        o.crop = o.mask = undefined;
        if (c.path) {
          if (!Array.isArray(c.path.pts) || c.path.pts.length < 2 || c.path.pts.length > 200) throw httpError(400, 'Bad edit settings (blur path)');
          o.path = { dt: num(c.path.dt, 0.001, 1e3, 'blur path'), pts: c.path.pts.map((q) => [num(q[0], -5, 6, 'blur path'), num(q[1], -5, 6, 'blur path')]) };
        }
      }
    }
    p.clips.push(o);
  }
  p.crf = body.quality === 'high' ? 12 : 18; // 'high' for a joined clip that is worked on further
  p.total = Math.max(...p.clips.map((c) => c.start + c.dur));
  if (!(p.total > 0.05)) throw httpError(400, 'There is nothing on the timeline yet.');
  if (p.total > MAX_EDIT) throw httpError(400, `Edits are limited to ${MAX_EDIT / 60} minutes.`);
  return p;
}

// How one clip's picture is cut, sized and placed on the canvas. Shared by the export itself and by
// the pictures a morph is made from, so the two line up exactly.
function clipPlace(c, p) {
  const bw = Math.max(2, Math.round(c.box.w * p.w)), bh = Math.max(2, Math.round(c.box.h * p.h));
  const x = Math.round(c.box.x * p.w - bw / 2), y = Math.round(c.box.y * p.h - bh / 2);
  // A mask keeps only part of the clip's picture, which is then laid down where that part belongs.
  const ml = c.mask ? Math.round(c.mask[0] * bw) : 0, mt = c.mask ? Math.round(c.mask[1] * bh) : 0;
  const mw = c.mask ? Math.max(1, bw - ml - Math.round(c.mask[2] * bw)) : bw, mh = c.mask ? Math.max(1, bh - mt - Math.round(c.mask[3] * bh)) : bh;
  const hide = c.mask ? `,crop=${mw}:${mh}:${ml}:${mt}` : '';
  const cut = c.crop ? `crop=iw*${(1 - c.crop[0] - c.crop[2]).toFixed(5)}:ih*${(1 - c.crop[1] - c.crop[3]).toFixed(5)}:iw*${c.crop[0].toFixed(5)}:ih*${c.crop[1].toFixed(5)},` : '';
  const chain = `fps=${p.fps.toFixed(3)},${cut}scale=${bw}:${bh}:force_original_aspect_ratio=increase:flags=bicubic,crop=${bw}:${bh}${hide},setsar=1` +
    (c.kind === 'video' ? tonemap(c.media.info) : '');
  return { bw, bh, x, y, chain, px: x + ml, py: y + mt };
}

// Morph transitions. A clip marked `morph` is reshaped out of the clip that ends where it starts, on
// the same track: for that long, centred on the cut, the two are bent towards each other and mixed
// (see morph.js) instead of one simply replacing the other. The outgoing clip runs on past its end
// and the incoming one starts before its beginning, using the footage either side of the cut; where
// a file has no more footage there, its last or first picture is held.
// The in-between pictures are made here, at the size of the whole canvas, and read by the export as
// one more input that is laid over the two clips for the length of the transition. They are worked on
// as the video's own brightness and colour values, never as RGB. For those to mean the same thing here
// and in the export, both must settle on the same colour standard: when any clip says which one it
// uses, both are pinned to BT.709 (`pin`, which ffmpeg then converts every clip to); when none does,
// nothing is converted in either and the values pass straight through.
async function prepareJoins(job, p) {
  const F = p.fps, size = p.w * p.h * 3, made = [];
  const pics = p.clips.filter((c) => c.kind !== 'audio' && !c.blur);
  const joins = [];
  for (const b of pics) {
    if (!b.morph) continue;
    const a = pics.find((c) => c !== b && c.layer === b.layer && Math.abs(c.start + c.dur - b.start) < 0.03);
    const n = a ? Math.round(Math.min(b.morph, a.dur, b.dur) * F) : 0;
    if (n >= 2) joins.push({ a, b, n });
  }
  let pin = '';
  if (joins.length) {
    for (const c of pics) {
      if (c.kind !== 'video') continue;
      if (c.media.csp === undefined) {
        const { stdout } = await run('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=color_space', '-of', 'csv=p=0', c.media.path], { collect: true });
        c.media.csp = stdout.toString().trim().split(/[\r\n,]/)[0] || 'unknown';
      }
      if (c.media.info.hdr || !['unknown', 'unspecified', 'N/A'].includes(c.media.csp)) pin = ':color_spaces=bt709:color_ranges=tv';
    }
  }
  try {
    for (const [k, jn] of joins.entries()) {
      const { a, b, n } = jn, half = n / (2 * F), len = n / F;
      if (job) job.message = joins.length > 1 ? `Working out morph ${k + 1} of ${joins.length}` : 'Working out the morph';
      // The window's pictures of one clip, laid on the background as in the export. `from` is where in the file they begin.
      const grab = async (c, from) => {
        const file = path.join(WORK, `mj-${newId()}.raw`);
        made.push(file);
        const at = clipPlace(c, p);
        const input = c.kind === 'image' ? ['-loop', '1', '-framerate', F.toFixed(3), '-t', len.toFixed(3), '-i', c.media.path]
          : ['-ss', Math.max(0, from).toFixed(3), '-t', (len + Math.min(0, from)).toFixed(3), '-i', c.media.path];
        await withGraph(`color=c=0x${p.bg}:s=${p.w}x${p.h}:r=${F.toFixed(3)},format=yuv420p${pin}[bg];[0:v]${at.chain}[v];` +
          `[bg][v]overlay=x=${at.px}:y=${at.py}:shortest=1,format=yuv444p`,
          (fg) => run('ffmpeg', ['-v', 'error', '-y', ...input, ...fg, '-frames:v', String(n), '-f', 'rawvideo', file], { job }));
        const have = Math.min(n, Math.floor((await fsp.stat(file)).size / size));
        if (have < 1) throw new Error('Could not read the pictures for a morph transition.');
        return { fd: await fsp.open(file, 'r'), have, lead: c.kind === 'image' ? 0 : Math.min(n - 1, Math.round(Math.max(0, -from) * F)) };
      };
      const A = await grab(a, a.in + a.dur - half), B = await grab(b, b.in - half);
      const out = path.join(WORK, `mj-${newId()}.raw`);
      made.push(out);
      const fd = fs.openSync(out, 'w'), bufA = Buffer.allocUnsafe(size), bufB = Buffer.allocUnsafe(size), planes = Buffer.allocUnsafe(size), px = p.w * p.h;
      try {
        // Past the end of the outgoing file its last picture is held; before the start of the incoming one, its first.
        // The file holds brightness and the two colour values as separate planes; morph.js wants them side by
        // side per pixel, with brightness in the middle, where it counts most when movement is measured.
        const read = (src, buf, i) => {
          fs.readSync(src.fd.fd, planes, 0, size, clamp(i - src.lead, 0, src.have - 1) * size);
          for (let j = 0, o = 0; j < px; j++, o += 3) { buf[o] = planes[2 * px + j]; buf[o + 1] = planes[j]; buf[o + 2] = planes[px + j]; }
        };
        const write = (pic) => {
          for (let j = 0, o = 0; j < px; j++, o += 3) { planes[2 * px + j] = pic[o]; planes[j] = pic[o + 1]; planes[px + j] = pic[o + 2]; }
          fs.writeSync(fd, planes);
        };
        await morph.morphEach(n, (i) => { read(A, bufA, i); read(B, bufB, i); return [bufA, bufB]; }, p.w, p.h, write, async (done) => {
            if (job) { job.progress = 0.3 * (k + done) / joins.length; if (job.cancelled) throw new Error('cancelled'); }
            await new Promise(setImmediate); // lets the server answer while this runs
          });
      } finally {
        fs.closeSync(fd);
        await A.fd.close(); await B.fd.close();
      }
      jn.file = out;
      jn.at = b.start - half;
    }
  } catch (e) {
    await Promise.all(made.map(rm));
    throw e;
  }
  return { joins, files: made, pin };
}

async function renderEdit(job, p) {
  const args = [], parts = [], sounds = [];
  const F = p.fps.toFixed(3), T = p.total.toFixed(3);
  const { joins, files: joinFiles, pin } = await prepareJoins(job, p);
  const base = joins.length ? 0.3 : 0; // how much of the progress bar the morphs took
  if (job) job.message = '';
  p.clips.forEach((c, i) => {
    if (c.kind === 'image') args.push('-loop', '1', '-framerate', F, '-t', c.dur.toFixed(3), '-i', c.media.path);
    else args.push('-ss', c.in.toFixed(3), '-t', c.dur.toFixed(3), '-i', c.media.path);
    c.input = i;
  });
  parts.push(`color=c=0x${p.bg}:s=${p.w}x${p.h}:r=${F}:d=${T},format=yuv420p${pin}[b0]`);
  // Bottom track first; within a track, in the order they play.
  const pics = p.clips.filter((c) => c.kind !== 'audio').sort((a, b) => a.layer - b.layer || a.start - b.start);
  pics.forEach((c, k) => {
    const bw = Math.max(2, Math.round(c.box.w * p.w)), bh = Math.max(2, Math.round(c.box.h * p.h));
    const x = Math.round(c.box.x * p.w - bw / 2), y = Math.round(c.box.y * p.h - bh / 2);
    const end = c.start + c.dur;
    if (c.blur) {
      // A lasso blur: its shape is laid on black where the blur is at each moment, and the result says how
      // much of a blurred copy of the picture so far to show at each point.
      const on = `enable='between(t,${(c.start - 0.001).toFixed(3)},${(end - 0.001).toFixed(3)})'`;
      const at = c.path ? `x='W*(${posExpr(c, 'x', c.start)})-w/2':y='H*(${posExpr(c, 'y', c.start)})-h/2'` : `x=${x}:y=${y}`;
      parts.push(`[${c.input}:v]fps=${F},scale=${bw}:${bh}:flags=bicubic,format=rgba,setsar=1,setpts=PTS-STARTPTS+${c.start.toFixed(3)}/TB[v${k}]`);
      parts.push(`[b${k}]split=3[zk${k}][zu${k}][zz${k}];[zu${k}]gblur=sigma=${Math.max(0.3, c.blur * Math.min(p.w, p.h)).toFixed(2)}:${on}[zg${k}];` +
        `[zz${k}]format=gbrp,drawbox=x=0:y=0:w=iw:h=ih:color=black:t=fill[zb${k}];[zb${k}][v${k}]overlay=format=gbrp:${at}:eof_action=pass:${on},extractplanes=g[zm${k}];` +
        `[zg${k}][zm${k}]alphamerge[za${k}];[zk${k}][za${k}]overlay=eof_action=pass,format=yuv420p[b${k + 1}]`);
      return;
    }
    const at = clipPlace(c, p);
    parts.push(`[${c.input}:v]${at.chain},setpts=PTS-STARTPTS+${c.start.toFixed(3)}/TB[v${k}]`);
    const jn = joins.find((q) => q.b === c);
    parts.push(`[b${k}][v${k}]overlay=x=${at.px}:y=${at.py}:eof_action=pass:enable='between(t,${(c.start - 0.001).toFixed(3)},${(end - 0.001).toFixed(3)})'[b${jn ? `j${k}` : k + 1}]`);
    if (jn) { // the morph's pictures go over both clips, from before the cut to after it
      jn.input = p.clips.length + joins.indexOf(jn);
      parts.push(`[${jn.input}:v]${pin ? 'setparams=colorspace=bt709:range=tv,' : ''}format=yuv420p,setsar=1,setpts=PTS-STARTPTS+${jn.at.toFixed(3)}/TB[j${k}]`);
      parts.push(`[bj${k}][j${k}]overlay=eof_action=pass:enable='between(t,${(jn.at - 0.001).toFixed(3)},${(jn.at + jn.n / p.fps - 0.001).toFixed(3)})'[b${k + 1}]`);
    }
  });
  for (const jn of joins) args.push('-f', 'rawvideo', '-pix_fmt', 'yuv444p', '-s', `${p.w}x${p.h}`, '-framerate', F, '-i', jn.file);
  p.clips.forEach((c) => {
    if (c.kind === 'image' || !c.media.hasAudio || c.muted || c.volume <= 0) return;
    const n = sounds.length;
    parts.push(`[${c.input}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,volume=${c.volume.toFixed(3)},` +
      `adelay=${Math.round(c.start * 1000)}:all=1[a${n}]`);
    sounds.push(`[a${n}]`);
  });
  if (sounds.length) {
    parts.push(`${sounds.join('')}amix=inputs=${sounds.length}:normalize=0:dropout_transition=0,alimiter=limit=0.95,apad,atrim=0:${T}[aout]`);
  } else parts.push(`anullsrc=r=48000:cl=stereo,atrim=0:${T}[aout]`);

  // Filters go over the finished picture, captions and all.
  let picture = `[b${pics.length}]`;
  if (p.fx) {
    parts.push(`${picture}copy${fxGraph(p, p.w, p.h, p.clips.length + joins.length)},format=yuv420p[vout]`);
    args.push(...fxInputs(p));
    picture = '[vout]';
  }

  const id = newId(), file = path.join(OUT, `${id}.mp4`);
  try {
    await withGraph(parts.join(';'), (fg) => run('ffmpeg', ['-v', 'error', '-y', ...args, ...fg, '-map', picture, '-map', '[aout]', '-t', T,
      '-c:v', 'libx264', '-preset', 'fast', '-crf', String(p.crf || 18), '-pix_fmt', 'yuv420p', '-r', F, '-c:a', 'aac', '-b:a', '192k',
      '-movflags', '+faststart', '-progress', 'pipe:1', '-nostats', file], {
      job,
      onStdout: (d) => {
        const m = /out_time_(?:us|ms)=(\d+)/.exec(d.toString());
        if (m) job.progress = base + (1 - base) * clamp(Number(m[1]) / 1e6 / p.total, 0, 0.99);
      },
    }));
  } catch (e) {
    await rm(file);
    throw e;
  } finally {
    await Promise.all(joinFiles.map(rm));
  }
  // Also kept as an upload, so the GIFs tab can open it.
  const info = await probe(file);
  const video = { id, name: 'Video edit.mp4', path: file, kind: 'video', hasAudio: true, info, converted: true };
  videos.set(id, video);
  await fsp.writeFile(path.join(UPLOADS, id + '.json'), JSON.stringify(video));
  return { url: `/out/${id}.mp4`, id, name: video.name, info, size: (await fsp.stat(file)).size, encoders: Object.keys(ENCODERS), playUrl: `/source/${id}` };
}

// ---------- photo animations ----------
// The Photo animation tab draws its animation in the browser and sends it here as a run of pictures,
// each with how many frames it is held for and how many it then takes to dissolve into the next one.
// The last picture dissolves back into the first, so the clip loops. The pictures arrive as raw pixels,
// one request each, and go straight into the encoder; the result is a working video like any upload.

const SEQ_FPS = 30;
const seqs = new Map();

function seqStart(body) {
  const num = (v, what) => {
    v = Math.round(Number(v));
    if (!(v >= 16 && v <= 1920) || v % 2) throw httpError(400, `Bad photo animation settings (${what})`);
    return v;
  };
  const w = num(body.w, 'width'), h = num(body.h, 'height');
  for (const old of seqs.values()) seqDrop(old); // one at a time: a new one replaces whatever was left unfinished
  const id = newId(), file = path.join(UPLOADS, id + '.mp4');
  const enc = spawn('ffmpeg', ['-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${w}x${h}`, '-r', String(SEQ_FPS), '-i', 'pipe:0',
    '-vf', 'scale=out_color_matrix=bt709:out_range=tv,format=yuv444p',
    '-c:v', 'libx264', '-crf', '6', '-preset', 'veryfast', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709',
    '-an', '-movflags', '+faststart', file], { windowsHide: true });
  const q = { id, file, enc, w, h, size: w * h * 4, name: (typeof body.name === 'string' && body.name.trim() ? body.name.trim() : 'Photos').slice(0, 200),
    first: null, prev: null, frames: 0, err: '', mix: null, chain: Promise.resolve(), timer: null };
  enc.stderr.on('data', (d) => { q.err = (q.err + d).slice(-2000); });
  enc.stdin.on('error', () => {}); // the encoder exiting early surfaces through its exit code
  q.closed = new Promise((resolve) => {
    enc.on('error', () => resolve(1));
    enc.on('close', resolve);
  });
  seqs.set(id, q);
  seqTouch(q);
  return id;
}

// An animation that stops arriving is given up on.
function seqTouch(q) {
  clearTimeout(q.timer);
  q.timer = setTimeout(() => seqDrop(q), 120e3);
}

function seqDrop(q) {
  clearTimeout(q.timer);
  if (!seqs.delete(q.id)) return;
  q.enc.kill();
  q.closed.then(() => rm(q.file));
}

function seqGet(id) {
  const q = seqs.get(id);
  if (!q) throw httpError(404, 'This animation is no longer being made — please try again.');
  seqTouch(q);
  return q;
}

// Requests for one animation are handled strictly in the order they arrive.
function seqDo(q, fn) {
  const p = q.chain.then(fn);
  q.chain = p.catch(() => {});
  return p.catch((e) => { seqDrop(q); throw e; });
}

function seqWrite(q, buf) {
  return new Promise((resolve, reject) => {
    const fail = () => reject(new Error(`ffmpeg failed: ${q.err.trim().split(/\r?\n/).slice(-2).join(' | ') || 'could not write the clip'}`));
    if (!seqs.has(q.id) || q.enc.exitCode != null || q.enc.stdin.destroyed) return fail();
    q.frames++;
    q.enc.stdin.write(buf, (e) => (e ? fail() : resolve()));
  });
}

// Holds picture `a`, then dissolves it into `b`.
async function seqEmit(q, a, b) {
  for (let f = 0; f < a.hold; f++) await seqWrite(q, a.buf);
  if (!a.fade) return;
  if (!q.mix) q.mix = Buffer.alloc(q.size);
  const mix = q.mix, x = a.buf, y = b, size = q.size;
  for (let f = 0; f < a.fade; f++) {
    // With no hold the dissolve has to arrive at the next picture itself; with one, the hold shows it.
    const m = Math.round((f + 1) / (a.hold ? a.fade + 1 : a.fade) * 256);
    for (let i = 0; i < size; i++) mix[i] = x[i] + (((y[i] - x[i]) * m) >> 8);
    await seqWrite(q, mix);
  }
}

async function seqFrame(req, q, url) {
  const hold = Math.round(Number(url.searchParams.get('hold'))), fade = Math.round(Number(url.searchParams.get('fade')));
  if (!(hold >= 0 && hold <= MAX_CLIP * SEQ_FPS) || !(fade >= 0 && fade <= MAX_CLIP * SEQ_FPS) || hold + fade < 1) throw httpError(400, 'Bad photo animation timing');
  const chunks = [];
  let n = 0;
  for await (const c of req) {
    n += c.length;
    if (n > q.size) throw httpError(413, 'A picture of the animation is the wrong size');
    chunks.push(c);
  }
  if (n !== q.size) throw httpError(400, 'A picture of the animation is the wrong size');
  const buf = Buffer.concat(chunks);
  return seqDo(q, async () => {
    if (q.frames + hold + fade + (q.prev ? q.prev.hold + q.prev.fade : 0) > MAX_CLIP * SEQ_FPS + 1) throw httpError(400, `The animation would run longer than ${MAX_CLIP} seconds.`);
    if (q.prev) await seqEmit(q, q.prev, buf);
    else q.first = buf;
    q.prev = { buf, hold, fade };
  });
}

function seqEnd(q) {
  return seqDo(q, async () => {
    if (!q.prev) throw httpError(400, 'There are no photos to animate yet.');
    await seqEmit(q, q.prev, q.first);
    if (q.frames < SEQ_FPS / 2) throw httpError(400, 'The animation is too short — it needs to run for at least half a second.');
    q.enc.stdin.end();
    if (await q.closed !== 0) throw new Error(`ffmpeg failed: ${q.err.trim().split(/\r?\n/).slice(-2).join(' | ') || 'could not write the clip'}`);
    clearTimeout(q.timer);
    seqs.delete(q.id);
    const info = { ...(await probe(q.file)), codec: 'photos' };
    const video = { id: q.id, name: q.name, path: q.file, kind: 'video', hasAudio: false, info, converted: true };
    videos.set(q.id, video);
    await fsp.writeFile(path.join(UPLOADS, q.id + '.json'), JSON.stringify(video));
    return { id: q.id, name: video.name, info, size: (await fsp.stat(q.file)).size, encoders: Object.keys(ENCODERS), playUrl: `/source/${q.id}` };
  });
}

// ---------- http ----------

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.mjs': 'text/javascript; charset=utf-8', '.wasm': 'application/wasm', '.gif': 'image/gif', '.mp4': 'video/mp4', '.png': 'image/png' };

function json(res, status, body) {
  const s = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(s), 'Cache-Control': 'no-store' });
  res.end(s);
}

async function readJson(req) {
  const chunks = [];
  let n = 0;
  for await (const c of req) {
    n += c.length;
    if (n > 1e6) throw httpError(413, 'Request too large');
    chunks.push(c);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString() || '{}'); } catch { throw httpError(400, 'Bad JSON'); }
}

function sendFile(req, res, file, headers = {}) {
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return json(res, 404, { error: 'Not found' });
    let start = 0, end = st.size - 1, code = 200;
    const r = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    if (r && (r[1] || r[2])) {
      if (r[1] === '') start = Math.max(0, st.size - Number(r[2]));
      else {
        start = Number(r[1]);
        if (r[2]) end = Math.min(end, Number(r[2]));
      }
      if (start > end) {
        res.writeHead(416, { 'Content-Range': `bytes */${st.size}` });
        return res.end();
      }
      code = 206;
    }
    const h = { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Content-Length': end - start + 1, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-cache', ...headers };
    if (code === 206) h['Content-Range'] = `bytes ${start}-${end}/${st.size}`;
    res.writeHead(code, h);
    if (req.method === 'HEAD' || st.size === 0) return res.end();
    fs.createReadStream(file, { start, end }).pipe(res);
  });
}

function parseClip(video, body) {
  const start = Number(body.start), dur = Number(body.dur);
  if (!(start >= 0) || !(dur >= 0.2)) throw httpError(400, 'Bad selection');
  if (dur > MAX_CLIP + 0.01) throw httpError(400, `Selections are limited to ${MAX_CLIP} seconds.`);
  if (start + dur > video.info.duration + 0.25) throw httpError(400, 'Selection runs past the end of the video');
  return { start, dur };
}

// Captions and stickers arrive as one transparent PNG drawn by the browser.
function parseOverlays(list) {
  if (!Array.isArray(list)) return [];
  if (list.length > 24) throw httpError(400, 'That is too many captions and stickers — 24 at most.');
  const num = (v, lo, hi) => {
    v = Number(v);
    if (!Number.isFinite(v)) throw httpError(400, 'Bad caption/sticker settings');
    return clamp(v, lo, hi);
  };
  return list.map((v) => {
    const file = path.join(WORK, `${v.id}.png`);
    if (!/^ov-[a-f0-9]{16}$/.test(v.id) || !fs.existsSync(file)) throw httpError(400, 'A caption or sticker picture was not found — please try again.');
    const o = { file, wf: num(v.wf, 0.0005, 30), hf: num(v.hf, 0.0005, 30), x: num(v.x ?? 0.5, -20, 20), y: num(v.y ?? 0.5, -20, 20) };
    if (v.blur != null) o.blur = num(v.blur, 0.0005, 0.5); // a lasso blur: its picture is the shape to blur inside
    if (Array.isArray(v.win) && v.win.length && v.win.length <= 40) o.win = v.win.map((r) => [num(r[0], 0, 1e4), num(r[1], 0, 1e4)]);
    if (v.dyn) {
      const keys = (a, lo, hi) => {
        if (!Array.isArray(a) || !a.length || a.length > 80) throw httpError(400, 'Bad caption/sticker keyframes');
        return a.map((k) => [num(k[0], -1e4, 1e4), num(k[1], lo, hi)]).sort((p, q) => p[0] - q[0]);
      };
      Object.assign(o, { dyn: true, size: keys(v.size, 0.001, 1.001), rot: keys(v.rot, -36000, 36000),
        fadeIn: num(v.fadeIn || 0, 0, 30), fadeOut: num(v.fadeOut || 0, 0, 30) });
      if (v.mask) {
        const mk = v.mask;
        if (!Array.isArray(mk.keys) || !mk.keys.length || mk.keys.length > 80 || !Array.isArray(mk.box) || mk.box.length !== 4) throw httpError(400, 'Bad caption/sticker mask');
        o.mask = { fade: !!mk.fade, pw: Math.round(num(mk.pw, 2, 8192)), ph: Math.round(num(mk.ph, 2, 8192)), box: mk.box.map((n) => num(n, 0, 1)),
          keys: mk.keys.map((k) => [num(k[0], -1e4, 1e4), num(k[1], 0, 1), num(k[2], 0, 1), num(k[3], 0, 1), num(k[4], 0, 1)]).sort((p, q) => p[0] - q[0]) };
      }
    }
    if (v.path && Array.isArray(v.path.pts) && v.path.pts.length >= 2 && v.path.pts.length <= 200) {
      o.path = { dt: num(v.path.dt, 0.001, 1e3), pts: v.path.pts.map((p) => [num(p[0], -20, 20), num(p[1], -20, 20)]) };
    }
    return o;
  });
}

async function route(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  const post = req.method === 'POST';
  let m;

  if (post && p === '/api/upload') return handleUpload(req, res, url);

  if (post && p === '/api/media') return handleMediaUpload(req, res, url);

  if (post && p === '/api/edit/render') {
    const edit = await parseEdit(await readJson(req));
    const job = createJob('edit', edit.crf === 12 ? 'join' : 'edit', (j) => renderEdit(j, edit));
    return json(res, 200, { jobId: job.id });
  }

  if (post && p === '/api/joinfind') {
    const body = await readJson(req);
    const side = async (c) => {
      const video = await getVideo(c && c.media);
      if (video.kind === 'audio') throw httpError(400, 'Only clips with a picture can be matched.');
      const still = video.kind === 'image', max = still ? MAX_EDIT : video.info.duration;
      const from = clamp(Number(c.from) || 0, 0, max), to = clamp(Number(c.to) || 0, 0, max);
      if (!(to - from > 0.1)) throw httpError(400, 'Bad clip range');
      return { video, from, to };
    };
    const a = await side(body.a), b = await side(body.b);
    const job = createJob('joinfind', 'joinfind', (j) => findJoin(j, a, b));
    return json(res, 200, { jobId: job.id });
  }

  if (post && p === '/api/sequence/start') return json(res, 200, { id: seqStart(await readJson(req)) });

  if (post && (m = /^\/api\/sequence\/([a-f0-9]{16})\/(frame|end|cancel)$/.exec(p))) {
    if (m[2] === 'cancel') {
      if (seqs.has(m[1])) seqDrop(seqs.get(m[1]));
      return json(res, 200, {});
    }
    const q = seqGet(m[1]);
    if (m[2] === 'end') return json(res, 200, await seqEnd(q));
    await seqFrame(req, q, url);
    return json(res, 200, {});
  }

  if (post && p === '/api/overlay') {
    const chunks = [];
    let n = 0;
    for await (const c of req) {
      n += c.length;
      if (n > 30e6) throw httpError(413, 'The caption/sticker layer is too large');
      chunks.push(c);
    }
    const buf = Buffer.concat(chunks);
    if (buf.length < 60 || buf.readUInt32BE(0) !== 0x89504e47) throw httpError(400, 'Bad overlay image');
    const name = `ov-${newId()}`;
    await fsp.writeFile(path.join(WORK, `${name}.png`), buf);
    return json(res, 200, { overlay: name });
  }

  if (post && p === '/api/analyze') {
    const body = await readJson(req);
    const video = await getVideo(body.id);
    const { start, dur } = parseClip(video, body);
    const encoder = body.encoder || 'ffmpeg';
    if (!Object.hasOwn(ENCODERS, encoder)) throw httpError(400, 'That encoder is not available');
    const crop = parseCrop(video, body.crop);
    const job = createJob('analyze', video.id, (j) => analyze(j, video, start, dur, encoder, crop, parseSpeed(body.speed)));
    return json(res, 200, { jobId: job.id });
  }

  if (post && p === '/api/encode') {
    const body = await readJson(req);
    const video = await getVideo(body.id);
    const o = { ...parseClip(video, body), encoder: body.encoder || 'ffmpeg', fps: Number(body.fps), comp: body.comp, width: Number(body.width),
      targetBytes: Number(body.targetBytes), p: Number(body.p) };
    if (!Object.hasOwn(ENCODERS, o.encoder)) throw httpError(400, 'That encoder is not available');
    if (!ENCODERS[o.encoder].some((c) => c.id === o.comp)) throw httpError(400, 'Bad compression level');
    o.crop = parseCrop(video, body.crop);
    o.repeat = body.repeat !== false;
    o.overlays = parseOverlays(body.overlays);
    o.fx = parseFx(body.fx);
    applyTiming(o, body);
    if (!(o.fps >= 1 && o.fps <= 50) || !(o.width >= 16) || !(o.targetBytes >= 50e3)) throw httpError(400, 'Bad encode settings');
    const job = createJob('encode', video.id, (j) => encodeGif(j, video, o));
    return json(res, 200, { jobId: job.id });
  }

  if (post && p === '/api/preview') {
    const body = await readJson(req);
    const video = await getVideo(body.id);
    const o = { ...parseClip(video, body), crop: parseCrop(video, body.crop), fps: clamp(Number(body.fps) || 25, 1, 50),
      overlays: parseOverlays(body.overlays), fx: parseFx(body.fx) };
    applyTiming(o, body);
    const job = createJob('preview', video.id, (j) => makePreview(j, video, o));
    return json(res, 200, { jobId: job.id });
  }

  if (post && p === '/api/track') {
    const body = await readJson(req);
    const video = await getVideo(body.id);
    const { start, dur } = parseClip(video, body);
    const anchors = (Array.isArray(body.anchors) ? body.anchors : []).slice(0, 60)
      .map((a) => ({ t: Number(a.t), x: Number(a.x), y: Number(a.y) }));
    if (!anchors.length || !anchors.every((a) => [a.t, a.x, a.y].every(Number.isFinite))) throw httpError(400, 'Bad point to follow');
    const size = clamp(Number(body.size) || 0.1, 0.01, 1);
    const job = createJob('track', video.id, (j) => trackPoint(j, video, start, dur, anchors, size));
    return json(res, 200, { jobId: job.id });
  }

  if (post && p === '/api/loopfind') {
    const body = await readJson(req);
    const video = await getVideo(body.id);
    const { start, dur } = parseClip(video, body);
    const crop = parseCrop(video, body.crop);
    const job = createJob('loopfind', video.id, (j) => findLoop(j, video, start, dur, crop));
    return json(res, 200, { jobId: job.id });
  }

  if (post && (m = /^\/api\/proxy\/([a-f0-9]{16})$/.exec(p))) {
    const video = await getVideo(m[1]);
    const out = path.join(WORK, `${video.id}-proxy.mp4`);
    const job = createJob('proxy', video.id, async (j) => {
      await run('ffmpeg', ['-v', 'error', '-y', '-i', video.path,
        '-vf', `scale='trunc(min(1280,iw)/2)*2':-2${tonemap(video.info)},format=yuv420p`,
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-an', '-movflags', '+faststart',
        '-progress', 'pipe:1', '-nostats', out], {
        job: j,
        onStdout: (d) => {
          const t = /out_time_(?:us|ms)=(\d+)/.exec(d.toString());
          if (t) j.progress = clamp(Number(t[1]) / 1e6 / video.info.duration, 0, 0.99);
        },
      });
      return { url: `/proxy/${video.id}` };
    });
    return json(res, 200, { jobId: job.id });
  }

  if (post && (m = /^\/api\/cancel\/([a-f0-9]{16})$/.exec(p))) {
    const job = jobs.get(m[1]);
    if (job && job.state === 'running') cancelJob(job);
    return json(res, 200, {});
  }

  if ((m = /^\/api\/job\/([a-f0-9]{16})$/.exec(p))) {
    const job = jobs.get(m[1]);
    if (!job) throw httpError(404, 'Job not found');
    return json(res, 200, { state: job.state, progress: job.progress, message: job.message, result: job.result, error: job.error });
  }

  if ((m = /^\/thumb\/([a-f0-9]{16})$/.exec(p))) {
    const video = await getVideo(m[1]);
    const t = clamp(Number(url.searchParams.get('t')) || 0, 0, Math.max(0, video.info.duration - 0.1));
    const { stdout } = await run('ffmpeg', ['-v', 'error', '-ss', t.toFixed(2), '-i', video.path, '-frames:v', '1',
      '-vf', `scale=-2:72${tonemap(video.info)}`, '-f', 'image2pipe', '-c:v', 'mjpeg', '-q:v', '6', 'pipe:1'], { collect: true });
    res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': stdout.length, 'Cache-Control': 'max-age=3600' });
    return res.end(stdout);
  }

  if ((m = /^\/preview\/(pv-[a-f0-9]{16}\.mp4)$/.exec(p))) return sendFile(req, res, path.join(WORK, m[1]));

  if ((m = /^\/source\/([a-f0-9]{16})$/.exec(p))) {
    const video = await getVideo(m[1]);
    if (!video.converted) throw httpError(404, 'Not found');
    return sendFile(req, res, video.path);
  }

  if ((m = /^\/proxy\/([a-f0-9]{16})$/.exec(p))) return sendFile(req, res, path.join(WORK, `${m[1]}-proxy.mp4`));

  if ((m = /^\/out\/([a-f0-9]{16}\.(?:gif|mp4))$/.exec(p))) {
    const dl = url.searchParams.get('dl');
    const headers = dl ? { 'Content-Disposition': `attachment; filename="${dl.replace(/[^\w\-. ]+/g, '')}"` } : {};
    return sendFile(req, res, path.join(OUT, m[1]), headers);
  }

  if (req.method === 'GET' || req.method === 'HEAD') {
    const file = path.join(PUBLIC, path.normalize(p === '/' ? 'index.html' : decodeURIComponent(p)));
    if (!file.startsWith(PUBLIC + path.sep)) throw httpError(403, 'Forbidden');
    return sendFile(req, res, file);
  }
  throw httpError(404, 'Not found');
}

const server = http.createServer((req, res) => {
  // Local-only tool: reject requests that arrive under another hostname or from another site.
  const okHosts = [`localhost:${PORT}`, `127.0.0.1:${PORT}`];
  const origin = req.headers.origin;
  if (!okHosts.includes(req.headers.host) || (origin && !okHosts.includes(origin.replace(/^https?:\/\//, '')))) {
    return json(res, 403, { error: 'Forbidden' });
  }
  route(req, res).catch((e) => {
    if (res.headersSent) return res.destroy();
    json(res, e.status || 500, { error: e.message || 'Server error' });
  });
});

async function main() {
  for (const d of [UPLOADS, WORK, OUT]) {
    await fsp.mkdir(d, { recursive: true });
    // Tidy up: drop the app's own copies and outputs once they are more than two days old.
    for (const f of await fsp.readdir(d)) {
      const file = path.join(d, f);
      const st = await fsp.stat(file).catch(() => null);
      if (st && st.isFile() && Date.now() - st.mtimeMs > 48 * 3600e3) await rm(file);
    }
  }
  for (const tool of ['ffmpeg', 'ffprobe']) {
    await run(tool, ['-version']).catch(() => {
      console.error(`\n${tool} was not found on PATH. Install FFmpeg (winget install Gyan.FFmpeg) and restart.\n`);
      process.exit(1);
    });
  }
  server.listen(PORT, '127.0.0.1', () => console.log(`GIF Maker running at http://localhost:${PORT} (encoders: ${Object.keys(ENCODERS).join(', ')})`));
}

main();
