'use strict';
// Editor server — render jobs.
// Takes the same "compose" plan n8n used to send to vidIQ (format, scenes, overlays, music,
// soundEffects), downloads the clips, builds the video with FFmpeg, and uploads the MP4 to a
// signed upload link (Supabase Storage). One job at a time; status is kept on disk.
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const WORK = process.env.EDITOR_WORK || '/opt/editor/work';
const FONT = process.env.EDITOR_FONT || '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf';
const FORMATS = { vertical: [1080, 1920], landscape: [1920, 1080], square: [1080, 1080] };
const ID_RE = /^[A-Za-z0-9_-]{6,80}$/;
const HDR_TRC = new Set(['arib-std-b67', 'smpte2084']);

const jobs = new Map();
const queue = [];
let busy = false;

const jobDir = (id) => path.join(WORK, 'jobs', id);
const round = (n, d = 2) => Math.round(n * 10 ** d) / 10 ** d;

function run(cmd, args, timeout = 600000) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout, maxBuffer: 32 * 1024 * 1024 }, (err, out, errOut) => {
      if (err) {
        const tail = String(errOut || err.message || '').trim().split('\n').slice(-4).join(' | ');
        return reject(new Error(`${path.basename(cmd)} failed: ${tail}`.slice(0, 600)));
      }
      resolve(String(out || ''));
    });
  });
}

function view(j) {
  return {
    ok: true,
    job_id: j.id,
    state: j.state,            // queued | running | done | failed
    step: j.step,
    progress: j.progress,
    error: j.error || null,
    warnings: j.warnings || [],
    length: j.length ?? null,
    seconds: j.seconds ?? null,
    bytes: j.bytes ?? null,
    video_url: j.state === 'done' ? (j.publicUrl || null) : null,
    created: j.created,
    finished: j.finished || null,
  };
}
function persist(j) {
  try { fs.writeFileSync(path.join(jobDir(j.id), 'job.json'), JSON.stringify(view(j))); } catch {}
}
function setStep(j, step, progress) { j.step = step; j.progress = progress; persist(j); }

// ---------------------------------------------------------------- checks
function isHttps(u) {
  if (typeof u !== 'string' || u.length > 4096) return false;
  if (/^https:\/\/\S+$/.test(u)) return true;
  return process.env.EDITOR_ALLOW_HTTP === '1' && /^http:\/\/(127\.0\.0\.1|localhost)[:/]\S*$/.test(u); // local tests only
}

const isBox = (b) => Array.isArray(b) && b.length === 4 && b.every((x) => typeof x === 'number' && x >= 0 && x <= 1000) && b[2] > b[0] && b[3] > b[1];
function validate(b) {
  const errs = [];
  if (!b || typeof b !== 'object') return ['body must be JSON'];
  if (!ID_RE.test(String(b.job_id || ''))) errs.push('job_id: 6-80 letters, numbers, - or _');
  const c = b.compose;
  if (!c || typeof c !== 'object') return errs.concat('compose missing');
  if (c.format && !FORMATS[c.format]) errs.push('compose.format must be vertical, landscape or square');
  if (!Array.isArray(c.scenes) || !c.scenes.length || c.scenes.length > 50) errs.push('compose.scenes: 1-50');
  let total = 0;
  (c.scenes || []).forEach((s, i) => {
    if (!isHttps(s && s.source)) errs.push(`scene ${i + 1}: source must be an https link`);
    const d = Number(s && s.duration);
    if (!(d > 0 && d <= 240)) errs.push(`scene ${i + 1}: duration 0-240`);
    total += d || 0;
    if (s && s.type && !['video', 'image'].includes(s.type)) errs.push(`scene ${i + 1}: type video or image`);
    if (s && s.split && !isHttps(s.split.source)) errs.push(`scene ${i + 1}: split.source must be an https link`);
    if (s && s.popup && !isBox(s.popup.box)) errs.push(`scene ${i + 1}: popup.box must be [ymin, xmin, ymax, xmax] from 0 to 1000`);
    if (s && s.zoom && s.zoom.focus !== undefined && !isBox(s.zoom.focus)) errs.push(`scene ${i + 1}: zoom.focus must be [ymin, xmin, ymax, xmax] from 0 to 1000`);
  });
  if (total > 240) errs.push('total length over 240 s');
  if (c.overlays && (!Array.isArray(c.overlays) || c.overlays.length > 50)) errs.push('overlays: at most 50');
  if (c.music && !isHttps(c.music.audioUrl)) errs.push('music.audioUrl must be an https link');
  if (c.logo && (typeof c.logo.b64 !== 'string' || !/^[A-Za-z0-9+/=]{100,1400000}$/.test(c.logo.b64) || !['image/png', 'image/jpeg', 'image/webp'].includes(c.logo.mime))) errs.push('logo: b64 (base64, up to about 1 MB) and mime png / jpeg / webp');
  if (c.music && c.music.duck !== undefined && (!Array.isArray(c.music.duck) || c.music.duck.length > 12)) errs.push('music.duck: a list of at most 12 moments');
  if (!b.upload || !isHttps(b.upload.put_url)) errs.push('upload.put_url must be an https link');
  if (b.upload && b.upload.public_url && !isHttps(b.upload.public_url)) errs.push('upload.public_url must be an https link');
  return errs;
}

// ---------------------------------------------------------------- api
function submit(body) {
  const errs = validate(body);
  if (errs.length) return { code: 400, body: { ok: false, error: errs.join('; ') } };
  const id = body.job_id;
  const existing = getJob(id);
  if (existing) return { code: 200, body: existing };
  fs.mkdirSync(path.join(jobDir(id), 'src'), { recursive: true });
  const j = {
    id, state: 'queued', step: 'waiting', progress: 0, warnings: [],
    compose: body.compose, putUrl: body.upload.put_url, publicUrl: body.upload.public_url || null,
    created: new Date().toISOString(),
  };
  jobs.set(id, j);
  persist(j);
  queue.push(j);
  pump();
  return { code: 202, body: view(j) };
}

function getJob(id) {
  if (!ID_RE.test(String(id || ''))) return null;
  const j = jobs.get(id);
  if (j) return view(j);
  try {
    const saved = JSON.parse(fs.readFileSync(path.join(jobDir(id), 'job.json'), 'utf8'));
    if (saved.state === 'queued' || saved.state === 'running') {
      saved.state = 'failed'; saved.error = 'server restarted during the job; send it again with a new job_id';
    }
    return saved;
  } catch { return null; }
}

async function pump() {
  if (busy) return;
  const j = queue.shift();
  if (!j) return;
  busy = true;
  const t0 = Date.now();
  j.state = 'running';
  try {
    await processJob(j);
    j.state = 'done';
    setStep(j, 'finished', 100);
  } catch (e) {
    j.state = 'failed';
    j.error = String(e && e.message || e).slice(0, 600);
  }
  j.seconds = round((Date.now() - t0) / 1000, 1);
  j.finished = new Date().toISOString();
  persist(j);
  try { fs.rmSync(path.join(jobDir(j.id), 'src'), { recursive: true, force: true }); } catch {}
  busy = false;
  setImmediate(pump);
}

// ---------------------------------------------------------------- fonts (S4d; T2 doc 241: + serif, sans)
// Every font is SIL Open Font License, fetched once into WORK/fonts from the @expo-google-fonts npm packages.
const FONTS = {
  serif: { file: 'PlayfairDisplay-SemiBold.ttf', pkg: 'playfair-display', ver: '0.4.2', path: '600SemiBold/PlayfairDisplay_600SemiBold.ttf' },
  sans: { file: 'Montserrat-SemiBold.ttf', pkg: 'montserrat', ver: '0.4.2', path: '600SemiBold/Montserrat_600SemiBold.ttf' },
};
const fontTry = {};
function fontFile(name) {
  if (name === 'anton') return antonFont();
  const F = FONTS[name]; if (!F) return Promise.resolve(null);
  const f = path.join(WORK, 'fonts', F.file);
  if (isTtf(f)) return Promise.resolve(f);
  if (fontTry[name]) return fontTry[name];
  fontTry[name] = (async () => {
    const dir = f + '.npm'; fs.mkdirSync(dir, { recursive: true });
    try {
      await run('curl', ['-fsSL', '--max-time', '90', '-o', path.join(dir, 'p.tgz'), `https://registry.npmjs.org/@expo-google-fonts/${F.pkg}/-/${F.pkg}-${F.ver}.tgz`], 100000);
      await run('tar', ['-xzf', path.join(dir, 'p.tgz'), '-C', dir, 'package/' + F.path], 60000);
      fs.copyFileSync(path.join(dir, 'package', F.path), f + '.part');
    } catch {}
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    if (isTtf(f + '.part')) { fs.renameSync(f + '.part', f); return f; }
    try { fs.unlinkSync(f + '.part'); } catch {}
    fontTry[name] = null; return null;
  })();
  return fontTry[name];
}
// Anton (bold condensed, SIL Open Font License) is fetched once into WORK/fonts on first use.
const ANTON = path.join(WORK, 'fonts', 'Anton-Regular.ttf');
let antonTry = null;
function isTtf(f) { try { const b = fs.readFileSync(f); return b.length > 50000 && b.readUInt32BE(0) === 0x00010000; } catch { return false; } }
function antonFont() {
  if (isTtf(ANTON)) return Promise.resolve(ANTON);
  if (antonTry) return antonTry;
  antonTry = (async () => {
    fs.mkdirSync(path.dirname(ANTON), { recursive: true });
    const tmp = ANTON + '.part';
    try { await run('curl', ['-fsSL', '--max-time', '60', '-o', tmp, 'https://github.com/google/fonts/raw/main/ofl/anton/Anton-Regular.ttf'], 70000); } catch {}
    if (!isTtf(tmp)) {   // second source: the same font file inside the npm package @expo-google-fonts/anton
      const dir = ANTON + '.npm'; fs.mkdirSync(dir, { recursive: true });
      try {
        await run('curl', ['-fsSL', '--max-time', '60', '-o', path.join(dir, 'p.tgz'), 'https://registry.npmjs.org/@expo-google-fonts/anton/-/anton-0.4.2.tgz'], 70000);
        await run('tar', ['-xzf', path.join(dir, 'p.tgz'), '-C', dir], 60000);
        fs.copyFileSync(path.join(dir, 'package', '400Regular', 'Anton_400Regular.ttf'), tmp);
      } catch {}
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    }
    if (isTtf(tmp)) { fs.renameSync(tmp, ANTON); return ANTON; }
    try { fs.unlinkSync(tmp); } catch {}
    antonTry = null;   // try again on the next video
    return null;
  })();
  return antonTry;
}

// ---------------------------------------------------------------- built-in sound effects (toolbox T1, doc 240)
// Made once by FFmpeg from noise and tones (nothing to download or license), kept in WORK/sfx.
const SFX = {
  whoosh: ['-f', 'lavfi', '-i', 'anoisesrc=d=0.5:c=pink:a=0.9:r=48000', '-af', 'highpass=f=250,lowpass=f=6000,afade=t=in:d=0.22:curve=exp,afade=t=out:st=0.22:d=0.28,volume=1.6'],
  impact: ['-f', 'lavfi', '-i', "aevalsrc='0.95*sin(2*PI*52*t)*exp(-5*t)+0.35*sin(2*PI*104*t)*exp(-9*t)+0.5*(random(0)*2-1)*exp(-45*t)':d=1.1:s=48000", '-af', 'lowpass=f=4000'],
  riser: ['-f', 'lavfi', '-i', "aevalsrc='0.35*sin(2*PI*(180*t+260*t*t/1.6))*(t/1.6)+0.25*(random(0)*2-1)*pow(t/1.6,2)':d=1.6:s=48000", '-af', 'highpass=f=150,afade=t=in:d=0.4'],
};
const sfxReady = {};
function builtinSfx(name) {
  if (!SFX[name]) return Promise.resolve(null);
  const f = path.join(WORK, 'sfx', name + '.wav');
  if (fs.existsSync(f) && fs.statSync(f).size > 1000) return Promise.resolve(f);
  if (!sfxReady[name]) sfxReady[name] = (async () => {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    try { await run('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', ...SFX[name], '-ac', '2', '-ar', '48000', f + '.wav'], 60000); fs.renameSync(f + '.wav', f); return f; }
    catch { sfxReady[name] = null; return null; }
  })();
  return sfxReady[name];
}

// zoom on one piece (S4d): punch = a quick zoom-in that holds; push = a slow push-in over the whole piece
function zoomFilter(z, W, H, d, aim) {
  if (!z || !['punch', 'push'].includes(z.kind)) return null;
  const A = Math.max(1.02, Math.min(1.3, Number(z.amount) || (z.kind === 'punch' ? 1.12 : 1.06)));
  const at = Math.max(0, Math.min(d, Number(z.at) || 0)), dur = Math.max(0.08, Math.min(2, Number(z.duration) || 0.22));
  const Z = z.kind === 'punch' ? `(1+${round(A - 1, 3)}*min(1,max(0,(t-${round(at, 3)})/${round(dur, 3)})))` : `(1+${round(A - 1, 3)}*min(1,t/${round(Math.max(0.5, d), 3)}))`;
  const at2 = aim ? `:x='(in_w-out_w)*${round(aim.fx, 3)}':y='(in_h-out_h)*${round(aim.fy, 3)}'` : '';
  return `scale=w='trunc(${W}*${Z}/2)*2':h='trunc(${H}*${Z}/2)*2':eval=frame:flags=bicubic,crop=${W}:${H}${at2}`;
}

// toolbox T3 (doc 242): where a detail box (Gemini, 0-1000 of the source picture) lands in the finished frame
function boxIn(box, sw, sh, W, H, layout) {
  const f = layout === 'fit' ? Math.min(W / sw, H / sh) : Math.max(W / sw, H / sh), ox = (sw * f - W) / 2, oy = (sh * f - H) / 2;
  const cx = ((box[1] + box[3]) / 2000) * sw, cy = ((box[0] + box[2]) / 2000) * sh;
  return { fx: Math.max(0, Math.min(1, (cx * f - ox) / W)), fy: Math.max(0, Math.min(1, (cy * f - oy) / H)) };
}
// the pop-up: a square close-up cut from the full-size source (sharp), white border, slides in on the side away from the detail
function popupPlan(p, info, d, W, H, layout) {
  const sw = Number(info.width), sh = Number(info.height);
  if (!(sw > 0 && sh > 0)) return { error: 'clip size unknown' };
  const b = p.box, bw = ((b[3] - b[1]) / 1000) * sw, bh = ((b[2] - b[0]) / 1000) * sh;
  let side = Math.min(Math.max(bw, bh) * 1.35, sw, sh);
  if (side < 220) return { error: 'the detail is too small to show sharp' };
  side = Math.floor(side / 2) * 2;
  const cx = ((b[1] + b[3]) / 2000) * sw, cy = ((b[0] + b[2]) / 2000) * sh;
  const x = Math.round(Math.max(0, Math.min(sw - side, cx - side / 2))), y = Math.round(Math.max(0, Math.min(sh - side, cy - side / 2)));
  const S = Math.round((W * 0.4) / 2) * 2, B = Math.max(6, Math.round(W * 0.009)), T = S + 2 * B, m = Math.round(W * 0.05);
  const left = boxIn(b, sw, sh, W, H, layout).fx > 0.5;   // the detail is on the right → the pop-up goes left
  const X = left ? m : W - m - T, OFF = left ? -T : W;
  const at = Math.max(0, Math.min(d - 1, Number(p.at) || 0.3)), end = round(Math.min(d - 0.2, at + Math.max(1, Math.min(3, Number(p.duration) || 2))), 3);
  const Y = Math.round(Math.max(0.05, Math.min(0.7, Number(p.y) || 0.09)) * H);
  const sl = 0.25, xs = `if(lt(t-${round(at, 3)},${sl}),${OFF}+(${X}-(${OFF}))*(t-${round(at, 3)})/${sl},if(gt(t,${round(end - 0.2, 3)}),${X}+(${OFF}-(${X}))*(t-${round(end - 0.2, 3)})/0.2,${X}))`;
  return { crop: `crop=${side}:${side}:${x}:${y},scale=${S}:${S}:flags=lanczos,setsar=1`, pad: `pad=${T}:${T}:${B}:${B}:white`,
    overlay: `overlay=x='${xs}':y=${Y}:enable='between(t,${round(at, 3)},${end})':eval=frame` };
}

// ---------------------------------------------------------------- helpers
async function download(url, file) {
  await run('curl', ['-fsSL', '--retry', '3', '--retry-delay', '2', '--max-time', '1200', '--max-filesize', '3000000000', '-o', file, url], 1260000);
  const size = fs.statSync(file).size;
  if (!size) throw new Error('downloaded file is empty');
  return size;
}

async function probe(file) {
  const out = await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type,width,height,color_transfer,duration:stream_tags=rotate:stream_side_data=rotation', '-of', 'json', file], 60000);
  const p = JSON.parse(out);
  const v = (p.streams || []).find((s) => s.codec_type === 'video');
  const a = (p.streams || []).find((s) => s.codec_type === 'audio');
  const dur = Number(p.format && p.format.duration) || Number(v && v.duration) || null;
  const rot = Math.abs(Number((v && v.tags && v.tags.rotate) || ((v && v.side_data_list || []).find((x) => x.rotation != null) || {}).rotation) || 0) % 180;
  return { hasVideo: !!v, hasAudio: !!a, duration: dur, trc: v && v.color_transfer || null, width: v && (rot === 90 ? v.height : v.width), height: v && (rot === 90 ? v.width : v.height) };
}

async function measureLufs(file) {
  try {
    const out = await new Promise((resolve) => {
      execFile('ffmpeg', ['-hide_banner', '-nostats', '-i', file, '-map', '0:a', '-af', 'ebur128', '-f', 'null', '-'], { timeout: 300000, maxBuffer: 64 * 1024 * 1024 },
        (err, o, e) => resolve(String(e || '')));
    });
    const m = out.match(/I:\s+(-?[\d.]+) LUFS\s*\n\s*Threshold[\s\S]*$/) || out.match(/I:\s+(-?[\d.]+) LUFS(?![\s\S]*I:\s+-?[\d.]+ LUFS)/);
    const v = m ? Number(m[1]) : NaN;
    return Number.isFinite(v) && v > -70 ? v : null;
  } catch { return null; }
}

function ffColor(css, fallback) {
  if (!css || typeof css !== 'string') return fallback;
  const s = css.trim();
  let m = s.match(/^#([0-9a-f]{3})$/i);
  if (m) return '0x' + m[1].split('').map((c) => c + c).join('');
  m = s.match(/^#([0-9a-f]{6})([0-9a-f]{2})?$/i);
  if (m) return '0x' + m[1] + (m[2] ? '@' + round(parseInt(m[2], 16) / 255) : '');
  m = s.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*([\d.]+)\s*)?\)$/i);
  if (m) {
    const hex = [m[1], m[2], m[3]].map((n) => Math.min(255, +n).toString(16).padStart(2, '0')).join('');
    return '0x' + hex + (m[4] !== undefined ? '@' + Math.max(0, Math.min(1, +m[4])) : '');
  }
  if (/^[a-z]{3,20}$/i.test(s)) return s.toLowerCase();
  return fallback;
}

function wrap(text, maxChars) {
  const out = [];
  for (const para of String(text).split(/\r?\n/)) {
    let line = '';
    for (const word of para.split(/\s+/).filter(Boolean)) {
      if (!line) line = word;
      else if ((line + ' ' + word).length <= maxChars) line += ' ' + word;
      else { out.push(line); line = word; }
      while (line.length > maxChars) { out.push(line.slice(0, maxChars)); line = line.slice(maxChars); }
    }
    if (line) out.push(line);
  }
  return out.slice(0, 8);
}

function fitFilter(layout, W, H) {
  return layout === 'fit'
    ? `scale=${W}:${H}:force_original_aspect_ratio=decrease:flags=lanczos,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:black`
    : `scale=${W}:${H}:force_original_aspect_ratio=increase:flags=lanczos,crop=${W}:${H}`;
}

const hdrFilter = (trc) =>
  `zscale=tin=${trc}:min=bt2020nc:pin=bt2020:t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,` +
  'tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv';

function transitionOf(s, d) {
  const t = s && s.transitionIn;
  if (!t || !t.kind || t.kind === 'cut') return null;
  const kind = t.kind === 'flash' ? 'wipe' : t.kind;
  const td = Math.min(Math.max(Number(t.duration) || (kind === 'whip' ? 0.14 : kind === 'zoom_in' ? 0.28 : 0.4), 0.1), 2, d / 2);
  return { kind, d: round(td) };
}
// toolbox T1 (doc 240): the zoom-through transition = the piece starts 35 % bigger and snaps back
const zoomInFilter = (W, H, td) => `scale=w='trunc(${W}*(1+0.35*max(0,1-t/${td}))/2)*2':h='trunc(${H}*(1+0.35*max(0,1-t/${td}))/2)*2':eval=frame:flags=bicubic,crop=${W}:${H}`;
// atempo takes 0.5 to 2: chain it for slower or faster
function atempoChain(sp) { const out = []; let r = sp; while (r > 2) { out.push('atempo=2'); r /= 2; } while (r < 0.5) { out.push('atempo=0.5'); r /= 0.5; } out.push('atempo=' + round(r, 4)); return out.join(','); }

// ---------------------------------------------------------------- the job
async function processJob(j) {
  const c = j.compose;
  const [W, H] = FORMATS[c.format] || FORMATS.vertical;
  const dir = jobDir(j.id);
  const src = path.join(dir, 'src');
  const scenes = c.scenes.map((s) => ({ ...s, duration: Number(s.duration), type: s.type || 'video' }));
  const total = round(scenes.reduce((a, s) => a + s.duration, 0));
  const hasBed = !!(c.music || c.voiceover);
  if (c.voiceover) j.warnings.push('voiceover is not supported yet; left out');
  if (c.captions && c.captions.style && !['none', 'words'].includes(c.captions.style)) j.warnings.push('captions: only word-by-word captions are supported; left out');

  // 1. download every distinct file once
  setStep(j, 'downloading', 2);
  const files = new Map();
  const want = [...scenes.map((s) => s.source), ...scenes.filter((s) => s.split && s.split.source).map((s) => s.split.source)];
  if (c.music) want.push(c.music.audioUrl);
  const sfx = [];
  for (const e of (Array.isArray(c.soundEffects) ? c.soundEffects : [])) {
    if (e && SFX[e.builtin]) { const f = await builtinSfx(e.builtin); if (f) sfx.push(Object.assign({}, e, { file: f })); else j.warnings.push('sound effect ' + e.builtin + ' could not be made'); }
    else if (isHttps(e && e.audioUrl)) { sfx.push(e); want.push(e.audioUrl); } else j.warnings.push('sound effect skipped (only https links or built-in whoosh / impact / riser): ' + String(e && (e.audioUrl || e.builtin)).slice(0, 60));
  }
  let n = 0;
  for (const url of want) {
    if (files.has(url)) continue;
    const file = path.join(src, 'f' + n++);
    await download(url, file).catch((e) => { throw new Error(`download ${n} failed: ${e.message}`); });
    files.set(url, { file, info: await probe(file) });
    setStep(j, 'downloading', 2 + Math.round((18 * files.size) / new Set(want).size));
  }

  // 2. one clean piece per scene (same size, frame rate and sound format)
  const pieces = [];
  for (let k = 0; k < scenes.length; k++) {
    const s = scenes[k];
    const { file, info } = files.get(s.source);
    const d = round(s.duration, 3);
    const tin = transitionOf(s, d);
    const tnext = transitionOf(scenes[k + 1], scenes[k + 1] ? scenes[k + 1].duration : 1);
    const out = path.join(dir, `piece${String(k).padStart(2, '0')}.mp4`);
    // toolbox T1 (doc 240): speed (0.25 = slow motion … 4 = fast), freeze the last frame for some seconds, split before/after
    const sp = Math.max(0.25, Math.min(4, Number(s.speed) || 1));
    const fz = Math.max(0, Math.min(2, Number(s.freeze) || 0, d - 0.3));
    const split = s.split && s.split.source && files.get(s.split.source) && s.type !== 'image' ? s.split : null;
    const vf = [];
    const args = ['-y', '-hide_banner', '-loglevel', 'error'];
    let audioFromClip = false;
    if (s.type === 'image' || !info.duration) {
      args.push('-loop', '1', '-t', String(d), '-i', file);
      if (s.kenBurns) j.warnings.push(`scene ${k + 1}: zoom on pictures not supported yet`);
    } else {
      let st = Math.max(0, Number(s.startFromSeconds) || 0);
      if (st > info.duration - 0.2) {
        j.warnings.push(`scene ${k + 1}: start ${st}s is past the clip end (${round(info.duration, 1)}s); moved`);
        st = Math.max(0, info.duration - d);
      }
      if (info.duration - st < (d - fz) * sp - 0.05) j.warnings.push(`scene ${k + 1}: clip ends early; last frame held`);
      args.push('-ss', String(st), '-i', file);
      if (split) { const s2 = files.get(split.source); args.push('-ss', String(Math.max(0, Number(split.startFromSeconds) || 0)), '-i', s2.file); }
      audioFromClip = info.hasAudio && (hasBed ? s.keepNativeAudio === true : s.keepNativeAudio !== false);
      if (info.trc && HDR_TRC.has(info.trc)) vf.push(hdrFilter(info.trc));
    }
    if (split) vf.length = 0;   // the split's own fit is drawn below (each half)
    else vf.push(fitFilter(s.layout, W, H), 'setsar=1');
    const fitAt = split ? 0 : vf.length - 2;   // what comes before the fit (HDR) is shared with the pop-up
    const timing = [];
    if (sp !== 1 && !split) timing.push(`setpts=PTS/${round(sp, 4)}`);
    timing.push(sp < 1 ? 'framerate=fps=30' : 'fps=30', 'format=yuv420p');
    if (fz > 0) timing.push(`trim=duration=${round(d - fz, 3)}`, 'setpts=PTS-STARTPTS');
    timing.push(`tpad=stop_mode=clone:stop_duration=${d}`);
    vf.push(...timing);
    let pop = null;
    if (s.popup && isBox(s.popup.box)) {
      if (split || s.type === 'image' || !info.duration) j.warnings.push(`scene ${k + 1}: pop-up left out (not on a split screen or a picture)`);
      else { pop = popupPlan(s.popup, info, d, W, H, s.layout); if (pop.error) { j.warnings.push(`scene ${k + 1}: pop-up left out (${pop.error})`); pop = null; } }
    }
    const aim = s.zoom && isBox(s.zoom.focus) && info.width ? boxIn(s.zoom.focus, Number(info.width), Number(info.height), W, H, s.layout) : null;
    const zf = zoomFilter(s.zoom, W, H, d, aim);
    if (zf) vf.push(zf, 'setsar=1');
    else if (s.zoom) j.warnings.push(`scene ${k + 1}: zoom "${String(s.zoom.kind || s.zoom).slice(0, 12)}" not known; left out`);
    if (tin && tin.kind === 'zoom_in' && !zf) vf.push(zoomInFilter(W, H, tin.d), 'setsar=1');
    if (tin && tin.kind === 'whip') vf.push(`avgblur=sizeX=70:sizeY=1:enable='lt(t,${tin.d})'`);
    if (tnext && tnext.kind === 'whip') vf.push(`avgblur=sizeX=70:sizeY=1:enable='gt(t,${round(Math.max(0, d - tnext.d), 3)})'`);
    if (tin && (tin.kind === 'fade' || tin.kind === 'wipe' || tin.kind === 'dip_to_black')) vf.push(`fade=t=in:st=0:d=${tin.d}${tin.kind === 'wipe' ? ':color=white' : ''}`);
    else if (tin && !['whip', 'zoom_in'].includes(tin.kind)) j.warnings.push(`scene ${k + 1}: transition "${String(tin.kind).slice(0, 12)}" not known; cut used`);
    if (tnext && tnext.kind === 'dip_to_black') vf.push(`fade=t=out:st=${round(Math.max(0, d - tnext.d))}:d=${tnext.d}`);
    const nullIdx = split ? 2 : 1;
    if (!audioFromClip) args.push('-f', 'lavfi', '-t', String(d), '-i', 'anullsrc=r=48000:cl=stereo');
    if (split) {   // before on top, after below: each half fills the width
      const half = `scale=${W}:${Math.round(H / 2)}:force_original_aspect_ratio=increase:flags=lanczos,crop=${W}:${Math.round(H / 2)},setsar=1`;
      const sp2 = sp !== 1 ? `,setpts=PTS/${round(sp, 4)}` : '';
      args.push('-filter_complex', `[0:v]${half}${sp2},fps=30[tp];[1:v]${half}${sp2},fps=30[bt];[tp][bt]vstack=inputs=2,${vf.join(',')}[v]`,
        '-t', String(d), '-map', '[v]', '-map', audioFromClip ? '0:a:0' : `${nullIdx}:a:0`);
    } else if (pop) {   // toolbox T3: the close-up rides on top of the piece
      const pre = vf.slice(0, fitAt), base = vf.slice(fitAt);
      args.push('-filter_complex', `[0:v]${pre.length ? pre.join(',') + ',' : ''}split=2[a][b];[a]${base.join(',')}[bg];[b]${pop.crop},${timing.join(',')},${pop.pad}[pp];[bg][pp]${pop.overlay},format=yuv420p[v]`,
        '-t', String(d), '-map', '[v]', '-map', audioFromClip ? '0:a:0' : `${nullIdx}:a:0`);
    } else args.push('-t', String(d), '-map', '0:v:0', '-map', audioFromClip ? '0:a:0' : `${nullIdx}:a:0`, '-vf', vf.join(','));
    // sound moments (doc 239): nativeGain in dB turns this clip's own sound up or down (-20 to +12)
    const ng = Math.max(-20, Math.min(12, Number(s.nativeGain) || 0));
    if (audioFromClip) args.push('-af', 'aresample=48000,aformat=channel_layouts=stereo' + (ng ? `,volume=${round(ng, 2)}dB` : '') + (sp !== 1 ? ',' + atempoChain(sp) : '') + (fz > 0 ? `,atrim=duration=${round(d - fz, 3)}` : '') + ',apad,afade=t=in:d=0.02');
    args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-maxrate', '12M', '-bufsize', '24M', '-pix_fmt', 'yuv420p', '-r', '30',
      '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2', '-video_track_timescale', '30000', out);
    await run('ffmpeg', args, 900000).catch((e) => { throw new Error(`scene ${k + 1}: ${e.message}`); });
    pieces.push(out);
    setStep(j, `scene ${k + 1} of ${scenes.length}`, 20 + Math.round((55 * (k + 1)) / scenes.length));
  }

  // 3. join the pieces
  setStep(j, 'joining', 77);
  const list = path.join(dir, 'list.txt');
  fs.writeFileSync(list, pieces.map((p) => `file '${p}'`).join('\n') + '\n');
  const joined = path.join(dir, 'joined.mp4');
  await run('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', joined], 600000);

  // 4. text, music, sound effects, loudness
  setStep(j, 'finishing', 82);
  const inputs = ['-i', joined];
  const fc = [];
  const draws = [];
  let li = 0;
  // fonts used by this video (Anton, the elegant serif, the clean sans), fetched once
  const fontOf = {};
  for (const name of new Set([...(Array.isArray(c.overlays) ? c.overlays : []).map((o) => o && o.style && o.style.font), c.captions && c.captions.font].filter(Boolean))) {
    if (name !== 'anton' && !FONTS[name]) continue;
    fontOf[name] = await fontFile(name);
    if (!fontOf[name]) j.warnings.push(`${name} font could not be fetched; plain bold font used`);
  }
  const anton = fontOf.anton || null;
  // word-by-word captions (T2): the speech in the edit's own sound, read by faster-whisper on this server
  const overlays = Array.isArray(c.overlays) ? c.overlays.slice() : [];
  if (c.captions && c.captions.style === 'words') {
    setStep(j, 'captions', 80);
    let words = null;
    if (process.env.EDITOR_ALLOW_HTTP === '1' && Array.isArray(c.captions.fake)) words = c.captions.fake;   // local tests only (no speech model here)
    else {
      const r = await run(path.join(process.env.EDITOR_VENV || '/opt/editor/venv', 'bin/python'), ['-I', path.join(__dirname, 'captions.py'), joined], 300000).catch((e) => ({ err: e.message }));
      try { const o = JSON.parse(String(r).trim().split('\n').pop()); if (o.ok) words = o.words; else j.warnings.push('captions left out: ' + String(o.error).slice(0, 100)); } catch { j.warnings.push('captions left out: ' + String((r && r.err) || 'no answer').slice(0, 100)); }
    }
    const cs = Object.assign({ fontSize: 96, color: '#FFFFFF', strokeColor: '#000000', strokeWidth: 7, textAlign: 'center', font: c.captions.font || 'anton', animate: 'pop' }, c.captions.style_override || {});
    const yc = Math.max(0.3, Math.min(0.8, Number(c.captions.y) || 0.6));
    (Array.isArray(words) ? words : []).slice(0, 160).forEach((w, i, all) => {
      const s0 = Number(w.s), e0 = Math.max(Number(w.e), s0 + 0.12), nx = all[i + 1] ? Number(all[i + 1].s) : e0 + 0.3;
      if (!(s0 >= 0) || s0 >= total) return;
      overlays.push({ kind: 'text', text: String(w.w || '').replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}'!?]+$/gu, '').toUpperCase(), start: s0, duration: round(Math.max(0.15, Math.min(nx, e0 + 0.25, total) - s0), 2),
        position: { x: 0.06, y: yc, width: 0.88, height: 0.1 }, style: Object.assign({}, cs, { color: i % 4 === 3 ? '#FFD400' : cs.color }) });
    });
    if (!(words || []).length) j.warnings.push('captions: no clear speech found, left out');
  }
  for (const o of overlays) {
    if (!o || o.kind !== 'text') { if (o) j.warnings.push(`${o.kind} overlay not supported yet; left out`); continue; }
    const st = o.style || {};
    const p = o.position || { x: 0.05, y: 0.4, width: 0.9, height: 0.2 };
    const floor = Math.round(W * 0.035);
    const fs_ = Math.max(floor, Math.round(Number(st.fontSize) || W * 0.06));
    const boxW = Math.max(0.1, Number(p.width) || 0.9) * W;
    const maxChars = Math.max(4, Math.floor((boxW * 0.95) / (fs_ * 0.58)));
    const clean = String(o.text || '').replace(/[\p{Extended_Pictographic}\u{FE0F}\u{200D}\u{1F3FB}-\u{1F3FF}]/gu, '').replace(/[ \t]+/g, ' ').trim();
    if (clean !== String(o.text || '').trim()) j.warnings.push('emoji left out of on-screen text');
    const lines = wrap(clean, maxChars);
    if (!lines.length) continue;
    const lh = Math.round(fs_ * (Number(st.lineHeight) || 1.2));
    const top = Math.max(0, Math.round((Number(p.y) || 0) * H + ((Number(p.height) || 0) * H - lines.length * lh) / 2));
    const x0 = Math.round((Number(p.x) || 0) * W);
    const a = round(Number(o.start) || 0, 3);
    const b = round(a + (Number(o.duration) || 0), 3);
    const color = ffColor(st.color, 'white');
    const bg = st.background ? ffColor(st.background, null) : null;
    const sw = st.strokeWidth !== undefined ? Math.max(0, Number(st.strokeWidth) || 0) : (bg ? 0 : Math.max(3, Math.round(fs_ / 12)));
    lines.forEach((line, i) => {
      const tf = path.join(dir, `text${li++}.txt`);
      fs.writeFileSync(tf, line);
      const x = st.textAlign === 'left' ? `${x0}` : st.textAlign === 'right' ? `${x0}+${Math.round(boxW)}-text_w` : `${x0}+(${Math.round(boxW)}-text_w)/2`;
      const font = fontOf[st.font] || FONT;
      const pop = st.animate === 'pop';   // starts 35 % bigger and see-through, settles in 0.18 s
      const soft = st.animate === 'fade';   // T2: fades in and out over 0.3 s (the elegant style)
      const size = pop ? `'${fs_}*(1+0.35*max(0,1-(t-${a})/0.18))'` : fs_;
      let d = `drawtext=fontfile=${font}:textfile=${tf}:expansion=none:fontsize=${size}:fontcolor=${color}:x=${x}:y=${top + i * lh}:enable='between(t,${a},${b})'`;
      if (pop) d += `:alpha='min(1,max(0,(t-${a})/0.12))'`;
      else if (soft) d += `:alpha='min(1,max(0,min((t-${a})/0.3,(${b}-t)/0.3)))'`;
      if (st.shadow) d += ':shadowcolor=black@0.55:shadowx=3:shadowy=3';
      if (sw > 0) d += `:borderw=${sw}:bordercolor=${ffColor(st.strokeColor, 'black')}`;
      if (bg) d += `:box=1:boxcolor=${bg}:boxborderw=${Math.round(fs_ * 0.3)}`;
      draws.push(d);
    });
  }
  const mix = ['[0:a]anull[a0]'];
  const mixIn = ['[a0]'];
  let idx = 1;
  if (c.music) {
    const m = c.music;
    const mi = idx++;
    if (m.loop) inputs.push('-stream_loop', '-1');
    if (Number(m.trimStartSeconds) > 0) inputs.push('-ss', String(Number(m.trimStartSeconds)));
    inputs.push('-i', files.get(m.audioUrl).file);
    const vol = m.volume !== undefined ? Number(m.volume) : 1;
    const delay = Math.round((Number(m.startAtSeconds) || 0) * 1000);
    // sound moments (doc 239): the music dips under the real sound (an engine rev, a crowd), with short fades, then comes back
    const ducks = (Array.isArray(m.duck) ? m.duck : []).map((d) => ({ a: Number(d && d.start), b: Number(d && d.end), l: Math.max(0, Math.min(1, Number(d && d.level))), f: Math.max(0.05, Math.min(1, Number(d && d.fade) || 0.2)) }))
      .filter((d) => isFinite(d.a) && isFinite(d.b) && d.b > d.a && d.a >= 0 && d.b <= total + 1 && isFinite(d.l)).slice(0, 12);
    const duckExpr = ducks.map((d) => `(1-${round(1 - d.l, 3)}*clip(min((t-${round(d.a - d.f, 3)})/${d.f},(${round(d.b + d.f, 3)}-t)/${d.f}),0,1))`).join('*');
    mix.push(`[${mi}:a]aresample=48000,aformat=channel_layouts=stereo,volume=${vol}${delay ? `,adelay=${delay}|${delay}` : ''}${duckExpr ? `,volume='${duckExpr}':eval=frame` : ''}[m${mi}]`);
    mixIn.push(`[m${mi}]`);
  }
  for (const e of sfx) {
    const si = idx++;
    inputs.push('-i', e.file || files.get(e.audioUrl).file);
    const delay = Math.round(Math.max(0, Number(e.atSeconds) || 0) * 1000);
    const vol = e.volume !== undefined ? Number(e.volume) : 0.5;
    mix.push(`[${si}:a]aresample=48000,aformat=channel_layouts=stereo,volume=${vol},adelay=${delay}|${delay}[s${si}]`);
    mixIn.push(`[s${si}]`);
  }
  // the client's logo (T2, doc 241)
  let logoV = false;
  if (c.logo && ['badge', 'watermark', 'moving', 'end_card'].includes(c.logo.style)) {
    const lf = path.join(dir, 'logo.' + (c.logo.mime === 'image/jpeg' ? 'jpg' : c.logo.mime === 'image/webp' ? 'webp' : 'png'));
    fs.writeFileSync(lf, Buffer.from(c.logo.b64, 'base64'));
    const li2 = idx++;
    inputs.push('-loop', '1', '-t', String(total), '-i', lf);
    const st_ = c.logo.style, clear = c.logo.transparent === true;
    // a logo on a white background: the white becomes see-through for the watermark and the moving logo
    const key = clear ? '' : 'colorkey=0xFFFFFF:0.3:0.15,';
    const white = 'lutrgb=r=255:g=255:b=255';   // a white logo over the video, like the salon's own videos
    let prep, x, y, en = '';
    if (st_ === 'badge') {   // the logo in a small white box, bottom right
      const bw = Math.round(W * 0.3);
      const flat = "format=rgba,geq=r='255-(255-r(X,Y))*alpha(X,Y)/255':g='255-(255-g(X,Y))*alpha(X,Y)/255':b='255-(255-b(X,Y))*alpha(X,Y)/255':a=255,";   // a see-through logo sits on white
      prep = `${clear ? flat : ''}scale=${bw - 24}:-1,pad=iw+24:ih+24:12:12:color=white,format=rgba`;
      x = `W-w-${Math.round(W * 0.035)}`; y = `H-h-${Math.round(H * 0.11)}`;
    } else if (st_ === 'watermark') {
      prep = `format=rgba,${key}scale=${Math.round(W * 0.5)}:-1,${white},colorchannelmixer=aa=0.85`;
      x = '(W-w)/2'; y = `${Math.round(H * 0.6)}`;
    } else if (st_ === 'moving') {
      prep = `format=rgba,${key}scale=${Math.round(W * 0.4)}:-1,${white},colorchannelmixer=aa=0.8`;
      x = `(W-w)/2+${Math.round(W * 0.22)}*sin(t*0.45)`; y = `${Math.round(H * 0.56)}+${Math.round(H * 0.05)}*sin(t*0.31+1)`;
    } else {   // end card: the logo big in the middle for the last 2 seconds
      const a0 = round(Math.max(0, total - 2), 2);
      prep = `format=rgba,${key}scale=${Math.round(W * 0.62)}:-1,${white},fade=t=in:st=${a0}:d=0.35:alpha=1`;
      x = '(W-w)/2'; y = '(H-h)/2'; en = `:enable='gte(t,${a0})'`;
    }
    fc.push(`[${li2}:v]${prep}[lg]`);
    fc.push(`[0:v]${draws.length ? draws.join(',') : 'null'}[vt]`, `[vt][lg]overlay=x='${x}':y='${y}':eval=frame:shortest=1${en},format=yuv420p[v]`);
    logoV = true;
  } else if (draws.length) fc.push(`[0:v]${draws.join(',')}[v]`);
  fc.push(...mix);
  fc.push(`${mixIn.join('')}${mixIn.length > 1 ? `amix=inputs=${mixIn.length}:duration=first:normalize=0,` : ''}loudnorm=I=-14:TP=-1.5:LRA=11,aresample=48000[a]`);
  const final = path.join(dir, 'final.mp4');
  await run('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', ...inputs, '-filter_complex', fc.join(';'),
    '-map', draws.length || logoV ? '[v]' : '0:v', '-map', '[a]',
    ...(draws.length || logoV ? ['-c:v', 'libx264', '-preset', 'medium', '-crf', '20', '-maxrate', '8M', '-bufsize', '16M', '-pix_fmt', 'yuv420p'] : ['-c:v', 'copy']),
    '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-t', String(total), '-movflags', '+faststart', final], 1200000);
  // loudness: one quick correction so every video lands near -14 LUFS (TikTok/Reels level)
  const meas = await measureLufs(final);
  if (meas !== null && Math.abs(meas + 14) > 0.7) {
    const fixed = path.join(dir, 'final2.mp4');
    const gain = round(Math.max(-20, Math.min(20, -14 - meas)), 2);
    await run('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-i', final, '-map', '0:v', '-map', '0:a', '-c:v', 'copy',
      '-af', `volume=${gain}dB,alimiter=limit=0.84:level=false`, '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-movflags', '+faststart', fixed], 600000);
    fs.renameSync(fixed, final);
  }
  const info = await probe(final);
  j.length = round(info.duration || 0, 2);
  j.bytes = fs.statSync(final).size;

  // 5. upload
  setStep(j, 'uploading', 92);
  await run('curl', ['-fsS', '--retry', '2', '--max-time', '900', '-X', 'PUT', '-H', 'Content-Type: video/mp4', '-H', 'x-upsert: true',
    '--data-binary', '@' + final, j.putUrl], 960000).catch((e) => { throw new Error('upload failed: ' + e.message); });
  if (Math.abs(j.length - total) > 0.6) j.warnings.push(`length ${j.length}s differs from plan ${total}s`);
}

module.exports = { submit, getJob, _test: { validate, ffColor, wrap, builtinSfx, atempoChain } };
