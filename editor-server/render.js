'use strict';
// Editor server — render jobs.
// Takes the same "compose" plan n8n used to send to vidIQ (format, scenes, overlays, music,
// soundEffects), downloads the clips, builds the video with FFmpeg, and uploads the MP4 to a
// signed upload link (Supabase Storage). One job at a time; status is kept on disk.
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const clips = require('./clips.js');
const LIB = require('./library.js');   // R5 (doc 274): every transition, look, light and shot effect

const WORK = process.env.EDITOR_WORK || '/opt/editor/work';
const FONT = process.env.EDITOR_FONT || '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf';
const FORMATS = { vertical: [1080, 1920], landscape: [1920, 1080], square: [1080, 1080] };
const ID_RE = /^[A-Za-z0-9_-]{6,80}$/;
const HDR_TRC = new Set(['arib-std-b67', 'smpte2084']);

const jobs = new Map();
const queue = [], quickQueue = [];   // R6 (doc 276): a one-shot change has its own lane, so it never waits behind a whole edit
let busy = false, quickBusy = false;

const PYBIN = () => path.join(process.env.EDITOR_VENV || '/opt/editor/venv', 'bin/python');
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
    lit: j.lit ?? null,
    kept: j.kept ?? null,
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
    if (!isHttps(s && s.source) && !(s && s.source === undefined && s.piece && ID_RE.test(String(s.piece.job || '')))) errs.push(`scene ${i + 1}: source must be an https link`);
    const d = Number(s && s.duration);
    if (!(d > 0 && d <= 240)) errs.push(`scene ${i + 1}: duration 0-240`);
    total += d || 0;
    if (s && s.type && !['video', 'image'].includes(s.type)) errs.push(`scene ${i + 1}: type video or image`);
    if (s && s.split && !isHttps(s.split.source)) errs.push(`scene ${i + 1}: split.source must be an https link`);
    if (s && s.popup && !isBox(s.popup.box)) errs.push(`scene ${i + 1}: popup.box must be [ymin, xmin, ymax, xmax] from 0 to 1000`);
    if (s && s.pointer && !isBox(s.pointer.box)) errs.push(`scene ${i + 1}: pointer.box must be [ymin, xmin, ymax, xmax] from 0 to 1000`);
    if (s && s.zoom && s.zoom.focus !== undefined && !isBox(s.zoom.focus)) errs.push(`scene ${i + 1}: zoom.focus must be [ymin, xmin, ymax, xmax] from 0 to 1000`);
  });
  if (total > 240) errs.push('total length over 240 s');
  if (c.overlays && (!Array.isArray(c.overlays) || c.overlays.length > 50)) errs.push('overlays: at most 50');
  if (c.music && !isHttps(c.music.audioUrl)) errs.push('music.audioUrl must be an https link');
  // 🎤 the owner's voice-over (doc 254): one audio file read by ElevenLabs, placed at a second of the video
  if (c.voiceover !== undefined) {
    if (!c.voiceover || !isHttps(c.voiceover.audioUrl)) errs.push('voiceover.audioUrl must be an https link');
    else if (!(Number(c.voiceover.startAtSeconds || 0) >= 0 && Number(c.voiceover.startAtSeconds || 0) <= 60) || !(Number(c.voiceover.volume === undefined ? 1 : c.voiceover.volume) >= 0 && Number(c.voiceover.volume === undefined ? 1 : c.voiceover.volume) <= 2)) errs.push('voiceover: startAtSeconds 0-60, volume 0-2');
  }
  if (c.captions && c.captions.words !== undefined && (!Array.isArray(c.captions.words) || c.captions.words.length > 400)) errs.push('captions.words: a list of at most 400 words');
  if (c.logo && (typeof c.logo.b64 !== 'string' || !/^[A-Za-z0-9+/=]{100,1400000}$/.test(c.logo.b64) || !['image/png', 'image/jpeg', 'image/webp'].includes(c.logo.mime))) errs.push('logo: b64 (base64, up to about 1 MB) and mime png / jpeg / webp');
  if (c.fx !== undefined) {   // T4 (doc 246): the video's look and beat effects
    if (!c.fx || typeof c.fx !== 'object' || Array.isArray(c.fx)) errs.push('fx must be an object');
    else {
      if (c.fx.strobe !== undefined && (!Array.isArray(c.fx.strobe) || c.fx.strobe.length > 32)) errs.push('fx.strobe: a list of at most 32 seconds');
      if (c.fx.match !== undefined && (!c.fx.match || !Array.isArray(c.fx.match.L) || c.fx.match.L.length !== 7 || !Array.isArray(c.fx.match.tint) || c.fx.match.tint.length !== 3 || !(Number(c.fx.match.chroma) >= 0))) errs.push('fx.match: the colours of the reference {L, chroma, tint}');
      if (c.fx.glow !== undefined && (!Array.isArray(c.fx.glow) || c.fx.glow.length > 8)) errs.push('fx.glow: a list of at most 8 moments');
    }
  }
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
  (j.compose.quick ? quickQueue : queue).push(j);
  pump(!!j.compose.quick);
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

async function pump(quick) {
  if (quick ? quickBusy : busy) return;
  const j = (quick ? quickQueue : queue).shift();
  if (!j) return;
  if (quick) quickBusy = true; else busy = true;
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
  if (quick) quickBusy = false; else busy = false;
  tidyJobs();
  setImmediate(() => pump(quick));
}
// R6: finished shots are kept 30 days, so one shot can be changed without making the others again; then the folder goes
function tidyJobs() {
  try { const dir = path.join(WORK, 'jobs'); for (const f of fs.readdirSync(dir)) { if (!ID_RE.test(f)) continue; const j = jobs.get(f); if (j && (j.state === 'queued' || j.state === 'running')) continue;
    if (Date.now() - fs.statSync(path.join(dir, f, 'job.json')).mtimeMs > 30 * 86400000) { fs.rmSync(path.join(dir, f), { recursive: true, force: true }); jobs.delete(f); } } } catch {}
}
// a finished shot of an earlier video of this server ({job, n}), or null
function pieceOf(ref) {
  if (!ref || !ID_RE.test(String(ref.job || '')) || !Number.isInteger(ref.n) || ref.n < 0 || ref.n > 59) return null;
  const f = path.join(jobDir(ref.job), `piece${String(ref.n).padStart(2, '0')}.mp4`);
  try { return fs.statSync(f).size > 1000 ? f : null; } catch { return null; }
}

// ---------------------------------------------------------------- fonts (S4d; T2 doc 241: + serif, sans)
// Every font is SIL Open Font License, fetched once into WORK/fonts from the @expo-google-fonts npm packages.
const FONTS = {
  serif: { file: 'PlayfairDisplay-SemiBold.ttf', pkg: 'playfair-display', ver: '0.4.2', path: '600SemiBold/PlayfairDisplay_600SemiBold.ttf' },
  sans: { file: 'Montserrat-SemiBold.ttf', pkg: 'montserrat', ver: '0.4.2', path: '600SemiBold/Montserrat_600SemiBold.ttf' },
  // doc 301: pro lettering (two sizes, fonts that belong together)
  inst: { file: 'InstrumentSerif-Regular.ttf', pkg: 'instrument-serif', ver: '0.4.1', path: '400Regular/InstrumentSerif_400Regular.ttf' },
  insti: { file: 'InstrumentSerif-Italic.ttf', pkg: 'instrument-serif', ver: '0.4.1', path: '400Regular_Italic/InstrumentSerif_400Regular_Italic.ttf' },
  tight5: { file: 'InterTight-Medium.ttf', pkg: 'inter-tight', ver: '0.4.2', path: '500Medium/InterTight_500Medium.ttf' },
  tight8: { file: 'InterTight-ExtraBold.ttf', pkg: 'inter-tight', ver: '0.4.2', path: '800ExtraBold/InterTight_800ExtraBold.ttf' },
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
  // T4 part 2 (doc 247)
  shutter: ['-f', 'lavfi', '-i', "aevalsrc='(random(0)*2-1)*(exp(-160*t)+0.8*gte(t,0.07)*exp(-140*max(0,t-0.07)))':d=0.3:s=48000", '-af', 'highpass=f=1200,lowpass=f=9000,volume=1.4'],
  boom: ['-f', 'lavfi', '-i', "aevalsrc='0.9*sin(2*PI*(36*t+4.5*(1-exp(-6*t))))*exp(-2*t)+0.35*(random(0)*2-1)*exp(-18*t)':d=2:s=48000", '-af', 'lowpass=f=2500'],
  glitch: ['-f', 'lavfi', '-i', "aevalsrc='0.7*(random(0)*2-1)*lt(mod(t,0.06),0.03)+0.4*sin(2*PI*880*t)*gte(mod(t,0.09),0.045)':d=0.4:s=48000", '-af', 'acrusher=bits=5:mode=log:aa=0,highpass=f=200,afade=t=out:st=0.3:d=0.1'],
  pop: ['-f', 'lavfi', '-i', "aevalsrc='0.9*sin(2*PI*(220*t+30*(1-exp(-25*t))))*exp(-28*t)':d=0.22:s=48000", '-af', 'highpass=f=120'],
  swoosh: ['-f', 'lavfi', '-i', 'anoisesrc=d=0.35:c=white:a=0.7:r=48000', '-af', 'highpass=f=900,lowpass=f=9000,afade=t=in:d=0.12:curve=exp,afade=t=out:st=0.12:d=0.23,volume=1.4'],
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

// a zoom that stays centred (or aimed): crop's own centre uses the size the piece started with, so x and y are worked out from the zoom itself (T4 fix)
function zoomCrop(W, H, Z, fx = 0.5, fy = 0.5) {
  const zw = `trunc(${W}*${Z}/2)*2`, zh = `trunc(${H}*${Z}/2)*2`;
  return `scale=w='${zw}':h='${zh}':eval=frame:flags=bicubic,crop=${W}:${H}:x='(${zw}-${W})*${round(fx, 3)}':y='(${zh}-${H})*${round(fy, 3)}'`;
}
// zoom on one piece (S4d): punch = a quick zoom-in that holds; push = a slow push-in over the whole piece
// R4 (doc 272): a close-up made from a wider shot, cut from the full-size clip. The part (face, hands, shoes…) decides how far it goes in, and the frame follows it while it moves
const cropMax = (sw, sh) => Math.max(2.6, Math.min(3.8, 3 * Math.min(sw / 1080, sh / 1920)));   // doc 286: checked by eye, a WhatsApp clip (480 px) at 2.2-2.8× is still a good close-up on a phone; 1080p goes to 3×, 4K to 3.8×
function cropPlan(z, info, W, H, path_) {
  const sw = Number(info && info.width) || W, sh = Number(info && info.height) || H, f0 = Math.max(W / sw, H / sh), most = cropMax(sw, sh);
  const box = isBox(z.focus) ? z.focus : null, bw = box ? ((box[3] - box[1]) / 1000) * sw * f0 / W : 0, bh = box ? ((box[2] - box[0]) / 1000) * sh * f0 / H : 0;
  let want = Number(z.amount) || 1.5;
  if (box && z.part === 'face') want = 0.34 / Math.max(0.02, bh);   // the face fills about a third of the height, like a filmed close-up
  else if (box && z.part === 'detail') want = Math.max(1.8, Math.min(0.8 / Math.max(0.02, bw), 0.4 / Math.max(0.02, bh)));
  else if (!box && z.part === 'detail') want = 1.35;   // the part was not found: stay careful
  if (z.exact) want = Number(z.amount) || 1.5;   // R6 (doc 276): the owner chose how close
  const Z = Math.max(box && z.part === 'face' && !z.exact ? 1 : 1.15, Math.min(most, want)), zw = Math.round((W * Z) / 2) * 2, zh = Math.round((H * Z) / 2) * 2;
  const ox = (sw * f0 - W) / 2, oy = (sh * f0 - H) / 2, high = z.part === 'detail' ? 0.5 : z.part === 'body' ? 0.3 : 0.42;   // where the part sits in the frame
  const X = (cx) => `(((${cx})*${round(sw * f0, 2)}-${round(ox, 2)})*${round(Z, 4)}-${W / 2})`, Y = (cy) => `(((${cy})*${round(sh * f0, 2)}-${round(oy, 2)})*${round(Z, 4)}-${round(H * high, 1)})`;
  let cx = box ? String((box[1] + box[3]) / 2000) : '0.5', cy = box ? String((box[0] + box[2]) / 2000) : z.part === 'detail' ? '0.5' : '0.3';
  if (path_ && path_.ok) { const T = `clip(t,${path_.from},${path_.to})`, q = (v) => `${v[0]}+(${v[1]})*${T}+(${v[2]})*${T}*${T}`; cx = q(path_.x); cy = q(path_.y); }
  return { Z, limited: want > most * 1.25, filter: `scale=${zw}:${zh}:force_original_aspect_ratio=increase:flags=lanczos,crop=${zw}:${zh},crop=${W}:${H}:x='clip(${X(cx)},0,${zw - W})':y='clip(${Y(cy)},0,${zh - H})'` + (Z * f0 > 2.4 ? ',cas=0.45,unsharp=7:7:0.5:5:5:0' : Z * f0 > 1.05 ? ',unsharp=5:5:0.4' : '') };
}
// R4 (doc 273): open the shadows on the person, the way an editor relights a dark shot. Bright sky, white clothes and black stay; the light fades away from her
function relight(o, W, H, at) {
  const a = Math.round(o.mask[0] * 255), b = Math.round(o.mask[1] * 255);
  const spot = at ? `*(0.25+0.75*exp(-pow((X/W-(${at.x}))/${round(Math.max(0.16, Math.min(0.45, 1.9 * at.h)), 3)},2)-pow(max(0,abs(Y/H-(${at.y})-${round(1.2 * at.h, 3)})-${round(1.2 * at.h, 3)})/${round(Math.max(0.2, Math.min(0.6, 2.6 * at.h)), 3)},2)))` : '';
  return `format=gbrp,split=3[la][lb][lc];[lb]lut3d=file=${o.cube}:interp=tetrahedral[ld];[lc]format=gray,scale=${Math.round(W / 16) * 2}:${Math.round(H / 16) * 2},guided=radius=5:eps=0.02:guidance=off,` +
    `geq=lum='255*clip((${b}-p(X,Y))/${b - a},0,1)${spot}',gblur=sigma=1.6,scale=${W}:${H}:flags=bicubic,format=gbrp[lm];[la][ld][lm]maskedmerge,format=yuv420p`;
}
function zoomFilter(z, W, H, d, aim) {
  if (!z || !['punch', 'push', 'pull', 'pan_left', 'pan_right', 'pan_up', 'pan_down', 'pulse', 'sway'].includes(z.kind)) return null;
  const D1 = round(Math.max(0.5, d), 3), pr = `min(1,t/${D1})`;
  if (z.kind === 'pull') return zoomCrop(W, H, `(1+${round(Math.max(0.05, Math.min(0.35, (Number(z.amount) || 1.14) - 1)), 3)}*(1-${pr}))`, aim ? aim.fx : 0.5, aim ? aim.fy : 0.5);   // R5: camera moves
  if (z.kind === 'pulse') { const g = Math.max(0.25, Math.min(2, Number(z.every) || 0.5)); return zoomCrop(W, H, `(1+0.07*exp(-mod(t,${round(g, 3)})*7))`, aim ? aim.fx : 0.5, aim ? aim.fy : 0.5); }
  if (z.kind !== 'punch' && z.kind !== 'push') {   // a little closer, then the frame travels
    const A2 = 1.16, sw = Math.round((W * A2) / 2) * 2, sh = Math.round((H * A2) / 2) * 2, ex = `(${pr}*${pr}*(3-2*${pr}))`;
    const x = z.kind === 'pan_right' ? ex : z.kind === 'pan_left' ? `(1-${ex})` : z.kind === 'sway' ? '(0.5+0.35*sin(t*1.7))' : '0.5', y = z.kind === 'pan_down' ? ex : z.kind === 'pan_up' ? `(1-${ex})` : z.kind === 'sway' ? '(0.5+0.25*sin(t*1.1+1))' : '0.5';
    return `scale=${sw}:${sh}:flags=lanczos,crop=${W}:${H}:x='${sw - W}*${x}':y='${sh - H}*${y}'`;
  }
  const A = Math.max(1.02, Math.min(1.3, Number(z.amount) || (z.kind === 'punch' ? 1.12 : 1.06)));
  const at = Math.max(0, Math.min(d, Number(z.at) || 0)), dur = Math.max(0.08, Math.min(2, Number(z.duration) || 0.22));
  const Z = z.kind === 'punch' ? `(1+${round(A - 1, 3)}*min(1,max(0,(t-${round(at, 3)})/${round(dur, 3)})))` : `(1+${round(A - 1, 3)}*min(1,t/${round(Math.max(0.5, d), 3)}))`;
  return zoomCrop(W, H, Z, aim ? aim.fx : 0.5, aim ? aim.fy : 0.5);
}

// toolbox T3 (doc 242): where a detail box (Gemini, 0-1000 of the source picture) lands in the finished frame
function boxIn(box, sw, sh, W, H, layout) {
  const f = layout === 'fit' || layout === 'blur_fill' ? Math.min(W / sw, H / sh) : Math.max(W / sw, H / sh), ox = (sw * f - W) / 2, oy = (sh * f - H) / 2;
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
  const out = await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type,width,height,color_transfer,duration,avg_frame_rate:stream_tags=rotate:stream_side_data=rotation', '-of', 'json', file], 60000);
  const p = JSON.parse(out);
  const v = (p.streams || []).find((s) => s.codec_type === 'video');
  const a = (p.streams || []).find((s) => s.codec_type === 'audio');
  const dur = Number(p.format && p.format.duration) || Number(v && v.duration) || null;
  const rot = Math.abs(Number((v && v.tags && v.tags.rotate) || ((v && v.side_data_list || []).find((x) => x.rotation != null) || {}).rotation) || 0) % 180;
  const fr = String((v && v.avg_frame_rate) || '').split('/').map(Number), fps = fr[0] > 0 ? fr[0] / (fr[1] || 1) : null;
  return { hasVideo: !!v, hasAudio: !!a, duration: dur, fps: fps && fps < 300 ? fps : null, trc: v && v.color_transfer || null, width: v && (rot === 90 ? v.height : v.width), height: v && (rot === 90 ? v.width : v.height) };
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
  // T4: a horizontal clip sits whole in the middle over a blurred, darker copy of itself (no cropping, no black bars)
  if (layout === 'blur_fill') return `split[bfa][bfb];[bfa]scale=${Math.round(W / 4)}:${Math.round(H / 4)}:force_original_aspect_ratio=increase,crop=${Math.round(W / 4)}:${Math.round(H / 4)},gblur=sigma=12,eq=brightness=-0.08:saturation=0.9,scale=${W}:${H}[bfg];` +
    `[bfb]scale=${W}:${H}:force_original_aspect_ratio=decrease:flags=lanczos[bff];[bfg][bff]overlay=(W-w)/2:(H-h)/2`;
  return layout === 'fit'
    ? `scale=${W}:${H}:force_original_aspect_ratio=decrease:flags=lanczos,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:black`
    : `scale=${W}:${H}:force_original_aspect_ratio=increase:flags=lanczos,crop=${W}:${H}`;
}

const hdrFilter = (trc) =>
  `zscale=tin=${trc}:min=bt2020nc:pin=bt2020:t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,` +
  'tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv';

// T4 (doc 246): every transition and its usual length. circle, dissolve and slide use the last frame of the piece before (a second pass)
const TDEF = { whip: 0.14, zoom_in: 0.28, blink: 0.12, zoom_blur: 0.3, circle: 0.45, slide: 0.22, spin: 0.35, glitch: 0.25, light_leak: 0.4, dissolve: 0.4, fade: 0.4, wipe: 0.4, dip_to_black: 0.4 };
for (const set of [LIB.X, LIB.MASKS, LIB.WARPS, LIB.IN]) for (const [k, v] of Object.entries(set)) TDEF[k] = v[0];
const TPREV = new Set(['circle', 'dissolve', 'slide', ...Object.keys(LIB.X), ...Object.keys(LIB.MASKS), ...Object.keys(LIB.WARPS)]);
function transitionOf(s, d) {
  const t = s && s.transitionIn;
  if (!t || !t.kind || t.kind === 'cut') return null;
  const kind = t.kind === 'flash' ? 'wipe' : t.kind;
  const td = Math.min(Math.max(Number(t.duration) || TDEF[kind] || 0.4, 0.08), 2, d / 2);
  return { kind, d: round(td, 3) };
}
// a warm, bright glow (light leak, zoom-blur burst, beat glow); E goes 0 → 1 → 0
const glowEq = (E, s = 1) => `eq=brightness='${round(0.2 * s, 3)}*(${E})':gamma_r='1+${round(0.5 * s, 3)}*(${E})':gamma_g='1+${round(0.12 * s, 3)}*(${E})':gamma_b='1-${round(0.3 * s, 3)}*(${E})':saturation='1+0.3*(${E})':eval=frame`;
const glitchFx = (on) => [`rgbashift=rh=-30:bh=30:rv=8:enable='${on}*lt(mod(t,0.1),0.05)'`, `rgbashift=gh=22:bv=-12:enable='${on}*gte(mod(t,0.1),0.05)'`,
  `noise=alls=45:allf=t:enable='${on}'`, `eq=contrast=1.35:saturation=1.4:enable='${on}'`];
// the filters a transition adds at the start of its piece (tin) and at the end of the piece before (tnext)
function transitionFx(tin, tnext, d, W, H, zf) {
  const f = [];
  const zoom = (Z) => zoomCrop(W, H, Z) + ',setsar=1';
  if (tin) {
    const td = tin.d, E = `max(0,1-t/${td})`, on = `enable='lt(t,${td})'`;
    if (LIB.IN[tin.kind]) f.push(...LIB.IN[tin.kind][1](E, on, td));
    else if (tin.kind === 'zoom_in' && !zf) f.push(zoomInFilter(W, H, td), 'setsar=1');
    else if (tin.kind === 'whip') f.push(`avgblur=sizeX=70:sizeY=1:${on}`);
    else if (['fade', 'dip_to_black', 'blink'].includes(tin.kind)) f.push(`fade=t=in:st=0:d=${td}`);
    else if (tin.kind === 'wipe') f.push(`fade=t=in:st=0:d=${td}:color=white`);
    else if (tin.kind === 'zoom_blur') { if (!zf) f.push(zoom(`(1+0.6*pow(${E},2))`)); f.push(`gblur=sigma=22:enable='lt(t,${round(td * 0.4, 3)})'`, `gblur=sigma=8:enable='between(t,${round(td * 0.4, 3)},${round(td * 0.75, 3)})'`, glowEq(E)); }
    else if (tin.kind === 'spin') f.push(`rotate=a='-0.5*pow(${E},2)':c=black:${on}`, zoom(`(1+0.9*${E})`), `gblur=sigma=10:enable='lt(t,${round(td * 0.6, 3)})'`);   // turn first, then zoom so no black corner shows
    else if (tin.kind === 'glitch') f.push(...glitchFx(`lt(t,${td})`));
    else if (tin.kind === 'light_leak') f.push(glowEq(E, 1.4), `gblur=sigma=14:enable='lt(t,${round(td * 0.4, 3)})'`);
  }
  if (tnext) {
    const w = round(Math.min(tnext.d, d / 2), 3), a = round(d - w, 3), E = `max(0,(t-${a})/${w})`, on = `enable='gt(t,${a})'`;
    if (LIB.IN[tnext.kind]) f.push(...LIB.IN[tnext.kind][2](E, on, w));
    else if (tnext.kind === 'whip') f.push(`avgblur=sizeX=70:sizeY=1:${on}`);
    else if (tnext.kind === 'dip_to_black') f.push(`fade=t=out:st=${a}:d=${w}`);
    else if (tnext.kind === 'blink') { const b = round(Math.min(w, 0.08), 3); f.push(`fade=t=out:st=${round(d - b, 3)}:d=${b}`); }
    else if (tnext.kind === 'zoom_blur') f.push(zoom(`(1+0.5*pow(${E},2))`), `gblur=sigma=10:enable='gt(t,${round(d - w * 0.6, 3)})'`, `gblur=sigma=22:enable='gt(t,${round(d - w * 0.3, 3)})'`, glowEq(E));
    else if (tnext.kind === 'spin') f.push(`rotate=a='0.5*pow(${E},2)':c=black:${on}`, zoom(`(1+0.9*${E})`), `gblur=sigma=10:enable='gt(t,${round(d - w * 0.5, 3)})'`);
    else if (tnext.kind === 'glitch') f.push(...glitchFx(`gt(t,${a})`));
    else if (tnext.kind === 'light_leak') f.push(glowEq(E, 1.4));
  }
  return f;
}
// R5: takes the shake out of one piece of a clip (vid.stab: measure, then correct with a small automatic zoom so no edge shows; FFmpeg's own deshake if it is missing)
async function steady(file, info, st, need, dir, k) {
  const out = path.join(dir, `steady${k}.mp4`), trf = path.join(dir, `steady${k}.trf`), pre = info.trc && HDR_TRC.has(info.trc) ? hdrFilter(info.trc) + ',' : '';
  const cut = ['-ss', String(st), '-t', String(round(need + 0.3, 3)), '-i', file], enc = ['-map', '0:v:0', '-map', '0:a:0?', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '14', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '192k', out];
  const base = ['-y', '-hide_banner', '-loglevel', 'error'];
  try {
    await run('ffmpeg', [...base, ...cut, '-map', '0:v:0', '-vf', `vidstabdetect=shakiness=7:accuracy=12:result=${trf}`, '-f', 'null', '-'], 300000);
    await run('ffmpeg', [...base, ...cut, '-vf', `vidstabtransform=input=${trf}:smoothing=18:optzoom=1:interpol=bicubic,${pre}format=yuv420p`, ...enc], 300000);
  } catch { await run('ffmpeg', [...base, ...cut, '-vf', `deshake=edge=mirror,crop=iw*0.94:ih*0.94,${pre}format=yuv420p`, ...enc], 300000); }
  return { file: out, info: await probe(out) };
}
// circle reveal, dissolve and slide: the last frame of the piece before is laid over the start of this piece
async function prevPass(out, prev, tin, W, H, dir, k) {
  const png = path.join(dir, `last${k}.png`), td = tin.d;
  if (prev) await run('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-sseof', '-0.1', '-i', prev, '-frames:v', '1', '-update', '1', png], 60000);
  else await run('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', `color=black:s=${W}x${H}`, '-frames:v', '1', png], 60000);
  const R = round(Math.hypot(W / 2, H / 2) * 1.02, 1);
  let fc, one = false;
  const g = LIB.graph(tin.kind, round(Math.max(2, Math.round(td * 30)) / 30, 4), W, H);
  if (g) {   // R5: a library transition on the first moments of the piece, the rest joined back untouched
    const n = Math.max(2, Math.round(td * 30)); one = !!g.one;
    fc = `[0:v]split=2[n1][n2];[n1]trim=end_frame=${n},setpts=PTS-STARTPTS[nh];[1:v]trim=end_frame=${n},setpts=PTS-STARTPTS[ol];${g.fc.replace('[o]', '[ol]').replace('[n]', '[nh]')},trim=end_frame=${n},setpts=PTS-STARTPTS,format=yuv420p[s1];[n2]trim=start_frame=${n},setpts=PTS-STARTPTS,format=yuv420p,setsar=1[s2];[s1][s2]concat=n=2:v=1:a=0,format=yuv420p[v]`;
  } else if (tin.kind === 'dissolve') fc = `[1:v]format=rgba,fade=t=out:st=0:d=${td}:alpha=1[o];[0:v][o]overlay=eof_action=pass,format=yuv420p[v]`;
  else if (tin.kind === 'circle') fc = `[1:v]format=rgba,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='if(lt(hypot(X-W/2,Y-H/2),${R}*pow(min(1,T/${td}),1.4)),0,255)'[o];[0:v][o]overlay=eof_action=pass,format=yuv420p[v]`;
  else fc = `[1:v]format=yuv420p,setsar=1[a];[0:v]split[n1][n2];[n1]trim=duration=${td},setpts=PTS-STARTPTS[nh];[a][nh]hstack=inputs=2,crop=${W}:${H}:x='${W}*(1-pow(1-min(1,t/${td}),3))':y=0,avgblur=sizeX=40:sizeY=1,setsar=1[s1];` +
    `[n2]trim=start=${td},setpts=PTS-STARTPTS[s2];[s1][s2]concat=n=2:v=1:a=0,format=yuv420p[v]`;
  const tmp = out.replace(/\.mp4$/, '_t.mp4');
  await run('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-i', out, ...(one ? ['-filter_complex_threads', '1'] : []), '-loop', '1', '-framerate', '30', '-t', String(td + 0.1), '-i', png, '-filter_complex', fc,
    '-map', '[v]', '-map', '0:a', '-c:a', 'copy', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p', '-r', '30', '-video_track_timescale', '30000', tmp], 300000);
  fs.renameSync(tmp, out);
}
// T4: the look of the whole video
const LOOKS = {
  warm: 'colorbalance=rs=0.06:gs=0.02:bs=-0.06:rm=0.05:gm=0.01:bm=-0.05,eq=saturation=1.12:contrast=1.04',
  cool: 'colorbalance=rs=-0.05:bs=0.06:rm=-0.03:bm=0.05,eq=saturation=1.05:contrast=1.04',
  punchy: 'eq=contrast=1.14:saturation=1.28:brightness=0.01,unsharp=5:5:0.6',
  film: "curves=all='0/0.05 0.5/0.5 1/0.94',colorbalance=rs=0.03:bs=-0.02:rh=0.02:bh=-0.03,eq=saturation=0.9",
  bw: 'hue=s=0,eq=contrast=1.18',
  golden: 'colorbalance=rs=0.1:gs=0.04:bs=-0.1:rm=0.06:bm=-0.06,eq=saturation=1.18:brightness=0.02', ...LIB.LOOKS };
// ---------------------------------------------------------------- T4 part 2 (doc 247): caption looks, text animations, pointers (libass)
// libass sizes a font by its full line height, drawtext by its em: these factors make the same size look the same (measured)
const ASSF = { anton: ['Anton', 1.735], sans: ['Montserrat SemiBold', 1.533], serif: ['Playfair Display SemiBold', 1.429], '': ['DejaVu Sans', 1.164] };
const CAP_LOOKS = new Set(['box', 'karaoke', 'outline', 'neon']);
const TEXT_ANIMS = new Set(['typewriter', 'slide_up', 'bounce', 'scale_in']);
const NAMED = { white: 'FFFFFF', black: '000000', yellow: 'FFD400', red: 'FF2D2D', pink: 'FF3CF0', cyan: '18E6FF', gold: 'F5C542', orange: 'FF8A00' };
function assColor(css, def) {
  const s = String(css || '').trim().toLowerCase();
  let m = s.match(/^#([0-9a-f]{3})$/), hex = m ? m[1].split('').map((x) => x + x).join('') : null, a = 0;
  if (!hex) { m = s.match(/^#([0-9a-f]{6})([0-9a-f]{2})?$/); if (m) { hex = m[1]; if (m[2]) a = 255 - parseInt(m[2], 16); } }
  if (!hex && NAMED[s]) hex = NAMED[s].toLowerCase();
  if (!hex) hex = def;
  return `&H${a.toString(16).padStart(2, '0')}${hex.slice(4, 6)}${hex.slice(2, 4)}${hex.slice(0, 2)}&`.toUpperCase();
}
const assEsc = (s) => String(s).replace(/[{}\\]/g, '').replace(/\n/g, ' ');
const assTime = (x) => { const v = Math.max(0, x), h = Math.floor(v / 3600), m = Math.floor((v % 3600) / 60), s = v % 60; return `${h}:${String(m).padStart(2, '0')}:${s.toFixed(2).padStart(5, '0')}`; };
const assFont = (name) => ASSF[ASSF[name] ? name : ''];
function assFile(W, H, events) {
  return `[Script Info]\nScriptType: v4.00+\nPlayResX: ${W}\nPlayResY: ${H}\nScaledBorderAndShadow: yes\nWrapStyle: 0\n\n[V4+ Styles]\n` +
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\n' +
    `Style: D,Anton,120,&H00FFFFFF,&H00FFFFFF,&H00000000,&H80000000,0,0,0,0,100,100,0,0,1,6,0,5,${Math.round(W * 0.06)},${Math.round(W * 0.06)},0,1\n` +
    `Style: BX,Montserrat SemiBold,100,&H00111111,&H00111111,&H00FFFFFF,&H00FFFFFF,0,0,0,0,100,100,0,0,3,${Math.round(W * 0.018)},0,5,${Math.round(W * 0.06)},${Math.round(W * 0.06)},0,1\n\n` +
    '[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n' +
    events.map((e) => `Dialogue: ${e.layer || 0},${assTime(e.a)},${assTime(e.b)},${e.style || 'D'},,0,0,0,,${e.text}`).join('\n') + '\n';
}
// captions as short phrases (2-3 words) in one of four looks; karaoke lights up the word being said
function captionEvents(words, look, font, size, y, total, W, H) {
  const ev = [], per = look === 'karaoke' || look === 'box' ? 3 : 2, groups = [];
  let g = [];
  const clean = (w) => String(w.w || '').replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}'!?]+$/gu, '');
  words.forEach((w, i) => {
    const s0 = Number(w.s), e0 = Math.max(Number(w.e), s0 + 0.12);
    if (!(s0 >= 0) || s0 >= total || !clean(w)) return;
    if (g.length && (g.length >= per || s0 - g[g.length - 1].e > 0.5)) { groups.push(g); g = []; }
    g.push({ w: clean(w), s: s0, e: e0 });
  });
  if (g.length) groups.push(g);
  const [fam, k] = assFont(look === 'box' ? 'sans' : font), fs = Math.round(size * k * (look === 'box' ? 0.72 : 1));
  const up = (s) => (look === 'box' ? s : s.toUpperCase());
  const pos = `\\an5\\pos(${Math.round(W / 2)},${Math.round(y * H)})`;
  // doc 301: clean heavy letters, no outline: a soft shade under them; the words not said yet are see-through, the one being said comes forward
  const PF = TTF.get(path.join(WORK, 'fonts', FONTS.tight8.file)), pk = PF ? PF.k : 1.21, ps = Math.round(size * 0.92), pro = `\\fnInter Tight ExtraBold\\b0\\fs${Math.round(ps * pk)}\\fsp${round(-ps * 0.018, 1)}\\bord0\\shad0`;
  const shade = (a, b, txt) => [[0.34, 0.16, 0.24, 0], [0.5, 0.04, 0.09, 1]].forEach(([al, bo, bl, layer]) => { const h = Math.round(255 * (1 - al)).toString(16).padStart(2, '0').toUpperCase(); ev.push({ a, b, layer, text: `{${pos}${pro}\\1c&H000000&\\3c&H000000&\\1a&H${h}&\\3a&H${h}&\\bord${Math.round(ps * bo)}\\blur${Math.round(ps * bl)}}${txt}` }); });
  groups.forEach((g, gi) => {
    const a = g[0].s, b = Math.min(total, gi + 1 < groups.length ? groups[gi + 1][0].s : g[g.length - 1].e + 0.4, g[g.length - 1].e + 0.6);
    if (look === 'karaoke') g.forEach((w, i) => {
      const wa = i ? w.s : a, wb = i + 1 < g.length ? g[i + 1].s : b;
      if (wb - wa < 0.04) return;
      shade(wa, wb, g.map((x) => assEsc(x.w)).join(' ')); ev.push({ a: wa, b: wb, layer: 2, text: `{${pos}${pro}\\1c&HFFFFFF&}` + g.map((x, j) => `{\\1a&H${j <= i ? '00' : '78'}&}${assEsc(x.w)}`).join(' ') });
    });
    else if (look === 'box') ev.push({ a, b, style: 'BX', text: `{${pos}\\fn${fam}\\fs${fs}\\fscx85\\fscy85\\t(0,120,\\fscx100\\fscy100)}` + assEsc(up(g.map((x) => x.w).join(' '))) });
    else if (look === 'outline') { const t = assEsc(up(g.map((x) => x.w).join(' '))); ev.push({ a, b, layer: 0, text: `{${pos}\\fn${fam}\\fs${fs}\\1c&H000000&\\3c&H000000&\\1a&HA0&\\3a&HA0&\\bord${Math.round(fs / 14)}\\blur${Math.round(fs / 9)}\\shad0}${t}` }, { a, b, layer: 1, text: `{${pos}\\fn${fam}\\fs${fs}\\bord0\\shad0\\fad(70,0)}${t}` }); }
    else {   // neon: a soft coloured glow under crisp white letters
      const txt = assEsc(up(g.map((x) => x.w).join(' ')));
      ev.push({ a, b, layer: 0, text: `{${pos}\\fn${fam}\\fs${fs}\\c&HF03CFF&\\3c&HF03CFF&\\bord${Math.round(fs / 7)}\\blur${Math.round(fs / 6)}\\shad0\\fad(120,120)}${txt}` },
        { a, b, layer: 1, text: `{${pos}\\fn${fam}\\fs${fs}\\c&HFFFFFF&\\3c&HF03CFF&\\bord2\\blur1\\shad0\\fad(120,120)}${txt}` });
    }
  });
  return ev;
}
const lumaOf = (c) => { const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(String(c || '#FFFFFF')); return m ? 0.2126 * parseInt(m[1], 16) + 0.7152 * parseInt(m[2], 16) + 0.0722 * parseInt(m[3], 16) : 255; };
// how much of the picture behind a text is as bright as the words (0 to 1), the worst of 5 moments
async function brightBehind(file, b, at, dur, W, H) {
  const x = Math.max(0, Math.min(W - 16, Math.round(b.x))), y = Math.max(0, Math.min(H - 16, Math.round(b.y))), w = Math.max(16, Math.min(W - x, Math.round(b.w))), h = Math.max(16, Math.min(H - y, Math.round(b.h)));
  let worst = 0;
  for (const q of [0.15, 0.35, 0.55, 0.75, 0.92]) {
    const buf = await new Promise((ok) => execFile('ffmpeg', ['-v', 'error', '-ss', String(round(at + dur * q, 3)), '-i', file, '-frames:v', '1', '-vf', `crop=${w}:${h}:${x}:${y},scale=64:16,format=gray`, '-f', 'rawvideo', '-'], { timeout: 20000, encoding: 'buffer', maxBuffer: 1 << 20 }, (e, o) => ok(e ? null : o)));
    if (buf && buf.length) { let n = 0; for (const v of buf) if (v > 165) n++; worst = Math.max(worst, n / buf.length); }
  }
  return worst;
}
// doc 299: thin words on a busy pattern (a printed cape, a shelf) cannot be read: the calm free place wins (an empty wall)
async function calmPlace(file, p, hT, wT, at, dur, keep) {
  const C = [p.y + p.h / 2, 0.72, 0.16, 0.64, 0.24, 0.78, 0.11], sum = C.map(() => 0); let n = 0;
  for (const q of [0.2, 0.5, 0.85]) {
    const buf = await new Promise((ok) => execFile('ffmpeg', ['-v', 'error', '-ss', String(round(at + dur * q, 3)), '-i', file, '-frames:v', '1', '-vf', 'scale=180:320,format=gray', '-f', 'rawvideo', '-'], { timeout: 20000, encoding: 'buffer', maxBuffer: 1 << 20 }, (e, o) => ok(e ? null : o)));
    if (!buf || buf.length < 57600) continue;
    n++; const x0 = Math.round((0.5 - wT / 2) * 180), x1 = Math.round((0.5 + wT / 2) * 180);
    C.forEach((c, i) => { let t = 0, m = 0; for (let y = Math.max(0, Math.round((c - hT / 2) * 320)); y < Math.min(319, Math.round((c + hT / 2) * 320)); y++) for (let x = x0; x < Math.min(179, x1); x++) { const o = y * 180 + x; t += Math.abs(buf[o] - buf[o + 1]) + Math.abs(buf[o] - buf[o + 180]); m++; } sum[i] += t / Math.max(1, m); });
  }
  if (!n) return null;
  const R = keep.filter((r) => r.a < at + dur - 0.05 && r.b > at + 0.05), on = (c) => R.reduce((m, r) => Math.max(m, Math.max(0, Math.min(0.5 + wT / 2, r.x + r.w) - Math.max(0.5 - wT / 2, r.x)) * Math.max(0, Math.min(c + hT / 2, r.y + r.h) - Math.max(c - hT / 2, r.y)) / (wT * hT)), 0);
  const B = sum.map((v) => v / n), free = C.map((c, i) => ({ c, b: B[i], i })).filter((z) => z.i && on(z.c) < 0.06).sort((x, y) => x.b - y.b)[0];
  return { now: round(B[0], 1), to: B[0] > 26 && free && free.b < B[0] * 0.5 ? free.c - p.h / 2 : null, best: free ? [round(free.c, 2), round(free.b, 1)] : null };
}
// ---------------------------------------------------------------- doc 301: pro lettering: the small words in a light line, the words that count huge, sized to the width with the font's own measures
const TTF = new Map();
function ttf(file) {
  if (TTF.has(file)) return TTF.get(file);
  const b = fs.readFileSync(file), T = {}; for (let i = 0, n = b.readUInt16BE(4); i < n; i++) { const o = 12 + i * 16; T[b.toString('latin1', o, o + 4)] = b.readUInt32BE(o + 8); }
  const upm = b.readUInt16BE(T.head + 18), nh = b.readUInt16BE(T.hhea + 34), O = T['OS/2'], up = b.readUInt16BE(O + 74) / upm, dn = b.readUInt16BE(O + 76) / upm, cap = b.readUInt16BE(O) >= 2 ? b.readInt16BE(O + 88) / upm : 0.7;
  let map = null; for (let i = 0, n = b.readUInt16BE(T.cmap + 2); i < n; i++) { const s = T.cmap + b.readUInt32BE(T.cmap + 4 + i * 8 + 4); if (b.readUInt16BE(s) === 4) { map = s; break; } }
  const gid = (c) => { if (map == null || c > 0xFFFF) return 0; const sc = b.readUInt16BE(map + 6); for (let i = 0; i < sc; i += 2) { if (c > b.readUInt16BE(map + 14 + i)) continue; const st = b.readUInt16BE(map + 16 + sc + i); if (c < st) return 0; const d = b.readUInt16BE(map + 16 + 2 * sc + i), r0 = map + 16 + 3 * sc + i, r = b.readUInt16BE(r0); if (!r) return (c + d) & 0xFFFF; const g = b.readUInt16BE(r0 + r + 2 * (c - st)); return g ? (g + d) & 0xFFFF : 0; } return 0; };
  const o = { up, dn, k: up + dn, cap, has: (s) => Array.from(s).every((ch) => ch === ' ' || gid(ch.codePointAt(0)) > 0), width: (s) => Array.from(s).reduce((t, ch) => t + b.readUInt16BE(T.hmtx + Math.min(gid(ch.codePointAt(0)), nh - 1) * 4) / upm, 0) };
  TTF.set(file, o); return o;
}
const SMALL_W = /^(a|an|the|of|to|for|in|on|at|by|with|from|and|or|is|are|was|it|its|this|that|these|those|my|your|our|his|her|their|i|you|we|he|they|one|just|so|did|do|does|can|will|has|have|had|be|not|me|him|us|them|she's|here|there|now|how|what|when|where|why|who|le|la|les|l|un|une|des|du|de|d|et|ou|est|a|au|aux|en|dans|sur|avec|pour|par|ce|cette|ces|ton|ta|tes|votre|vos|mon|ma|mes|nos|notre|qui|que|comment|el|los|las|una|y|con|para|tu|su|mi|por)$/i;
// "Wait for the back view" -> "wait for the" small, "back view" big; "Everyone stopped for this one" -> "Everyone stopped" big, "for this one" small under it; a name alone is all big
function splitWords(text) {
  const w = text.replace(/\s+([?!:;,.])/g, '\u00A0$1').split(' ').filter(Boolean), bare = (x) => x.replace(/[^\p{L}\p{N}]/gu, ''); if (w.length < 2 || (w.length === 2 && !w.some((x) => SMALL_W.test(bare(x))))) return { pre: [], big: w, post: [] };
  const runs = []; let r = null; w.forEach((x, i) => { if (SMALL_W.test(bare(x))) { r = null; return; } if (!r) runs.push(r = [i, i]); else r[1] = i; if (/[,;:.!?]$/.test(x)) r = null; });
  if (!runs.length) return { pre: w.slice(0, -1), big: w.slice(-1), post: [] };
  const len = (a, z) => w.slice(a, z + 1).join(' ').length; runs.forEach((q) => { while (q[1] > q[0] && (q[1] - q[0] > 2 || len(q[0], q[1]) > 17)) q[0]++; });
  const b = runs.reduce((m, q) => len(q[0], q[1]) >= len(m[0], m[1]) ? q : m), cut = (a) => a.map((x, i) => i === a.length - 1 ? x.replace(/[,;:]$/, '') : x);
  return { pre: cut(w.slice(0, b[0])), big: cut(w.slice(b[0], b[1] + 1)), post: w.slice(b[1] + 1) };
}
const PRO = {
  elegant: { s: 'insti', b: 'inst', sSize: [104, 78], bMax: [310, 196], bSp: -0.026, sSp: -0.01, gap: 0.22, upper: false },
  bold: { s: 'insti', b: 'anton', sSize: [112, 82], bMax: [330, 200], bSp: -0.004, sSp: -0.01, gap: 0.17, upper: true },
  clean: { s: 'tight5', b: 'tight8', sSize: [76, 58], bMax: [226, 148], bSp: -0.032, sSp: -0.025, gap: 0.16, upper: false },
};
const PRO_FAM = { insti: 'Instrument Serif\\i1', inst: 'Instrument Serif\\i0', anton: 'Anton\\i0', tight5: 'Inter Tight Medium\\i0', tight8: 'Inter Tight ExtraBold\\i0' };
// the lines with their sizes and baselines; null when a letter is missing in the fonts (Arabic, Chinese…): then the plain way is used
function proLayout(text, type, hook, files, W, H) {
  const P = PRO[type], fs_ = files[P.s], fb = files[P.b]; if (!fs_ || !fb) return null; const S = ttf(fs_), B = ttf(fb), u = Math.min(W, H) / 1080, q = hook ? 0 : 1; const { pre, big, post } = splitWords(text);
  const low = (x, i) => /^I('|\u2019|$)/.test(x) ? x : P.upper || (i === 0 && !/^[\p{Lu}]{2,}$/u.test(x)) ? x.toLowerCase() : x; const line = (a, first) => a.map((x, i) => type === 'clean' ? x : low(x, first ? i : 1)).join(' '); let sm = line(pre, true), sm2 = line(post, false), bg = big.join(' '); if (P.upper) { bg = bg.toUpperCase(); sm = sm.replace(/\bi\b/g, 'I'); sm2 = sm2.replace(/\bi\b/g, 'I'); } else if (!pre.length && type !== 'clean') bg = bg.charAt(0).toUpperCase() + bg.slice(1);
  if (!S.has(sm + sm2) || !B.has(bg)) return null;
  const w = (F, s, sp) => F.width(s) + sp * Array.from(s).length, room = W * (hook ? 0.86 : 0.74), fit = (l, max) => Math.min(max, room / Math.max(0.1, w(B, l, P.bSp)));
  let L = [bg], size = fit(bg, P.bMax[q] * u); const bw = bg.split(' ');
  if (bw.length > 1 && size < P.bMax[q] * u * 0.66) { let best = null; for (let i = 1; i < bw.length; i++) { const l = [bw.slice(0, i).join(' '), bw.slice(i).join(' ')], z = Math.min(...l.map((x) => fit(x, P.bMax[q] * u))); if (!best || z > best.z) best = { l, z }; } if (best.z > size * 1.25) { L = best.l; size = Math.min(best.z, P.bMax[q] * u * 0.9); } }
  const out = []; let y = 0;
  const light = (sm, first) => { let ls = [sm], z = P.sSize[q] * u; if (w(S, sm, P.sSp) * z > room) { const t = sm.split(' '); if (t.length > 5) { const m = Math.ceil(t.length / 2); ls = [t.slice(0, m).join(' '), t.slice(m).join(' ')]; } z = Math.min(z, ...ls.map((l) => room / w(S, l, P.sSp))); }
    if (!first) y += z * (0.34 + P.gap);
    ls.forEach((l, i) => { y += i ? z * 1.0 : S.cap * z; out.push({ t: l, f: P.s, F: S, size: z, sp: P.sSp, base: y, w: w(S, l, P.sSp) * z, small: true }); }); if (first) y += z * P.gap + size * 0.04; };
  if (sm) light(sm, true);
  L.forEach((l, i) => { y += i ? size * (type === 'bold' ? B.cap * 1.12 : 0.86) : size * (type === 'bold' ? B.cap : Math.max(B.cap, 0.72)); out.push({ t: l, f: P.b, F: B, size, sp: P.bSp, base: y, w: w(B, l, P.bSp) * size }); });
  if (sm2) light(sm2, false);
  const tail = /[gjpqy,;]/.test(out[out.length - 1].t) ? 0.2 * out[out.length - 1].size : 0.02 * size;
  return { lines: out, h: y + tail, w: Math.max(...out.map((l) => l.w)) };
}
function proEvents(L, top, W, H, a, b, o) {
  const ev = [], f = Math.round, hex = (x) => Math.round(255 * (1 - x)).toString(16).padStart(2, '0').toUpperCase();
  L.lines.forEach((l) => { const fz = l.size * l.F.k, y = top + l.base - l.F.up * l.size, cx = W / 2 + (l.sp * l.size) / 2, late = o.hook || l.small ? 0 : 0.09, a0 = a + late;
    const base = `\\an8\\fn${PRO_FAM[l.f]}\\b0\\fs${round(fz, 1)}\\fsp${round(l.sp * l.size, 2)}`, pos = o.hook ? `\\pos(${f(cx)},${f(y)})` : `\\move(${f(cx)},${f(y + H * 0.014)},${f(cx)},${f(y)},0,240)`, fade = o.hook ? '\\fad(0,120)' : '\\fad(160,120)';
    const sh = (al, bo, bl, layer) => ev.push({ a: a0, b, layer, text: `{${base}\\1c&H000000&\\3c&H000000&\\1a&H${hex(al)}&\\3a&H${hex(al)}&\\bord${f(bo)}\\blur${f(bl)}\\shad0${pos}${fade}}${assEsc(l.t)}` });
    const r = Math.max(6, l.size * 0.05), d = Math.max(0, Math.min(1, o.bright)); sh(0.10 + d * 0.15, r * 3.4, r * 5, 0); sh(0.12 + d * 0.2, r * 0.7, r * 1.6, 1);   // a soft pool of shade, never a visible shadow
    ev.push({ a: a0, b, layer: 2, text: `{${base}\\1c${assColor(l.small ? '#FFFFFF' : o.color || '#FFFFFF', 'ffffff')}\\bord0\\shad0${o.hook ? '' : '\\blur6\\t(0,200,\\blur0)'}${pos}${fade}}${assEsc(l.t)}` }); });
  return ev;
}
// one on-screen text with an animation (typewriter, slide up, bounce, scale in) and/or a look (box, neon)
function textEvent(o, lines, fsPx, W, H, x0, boxW, sw) {
  const st = o.style || {}, a = Number(o.start) || 0, b = a + (Number(o.duration) || 0);
  const [fam, k] = assFont(st.font), fs = Math.round(fsPx * k), p = o.position || { y: 0.4, height: 0.2 };
  const cy = Math.round(((Number(p.y) || 0) + (Number(p.height) || 0) / 2) * H);
  const an = st.textAlign === 'left' ? 4 : st.textAlign === 'right' ? 6 : 5, cx = an === 4 ? x0 : an === 6 ? x0 + Math.round(boxW) : x0 + Math.round(boxW / 2);
  const box = st.look === 'box' || !!st.background, neon = st.look === 'neon';
  let tags = `\\an${an}\\fn${fam}\\fs${fs}\\c${assColor(box ? (st.color && st.color !== '#FFFFFF' ? st.color : '#111111') : st.color, 'ffffff')}`;
  if (!box) tags += `\\3c${assColor(neon ? (st.glowColor || '#FF3CF0') : st.strokeColor, neon ? 'ff3cf0' : '000000')}\\bord${neon ? 2 : sw}` + (st.shadow ? '\\shad3\\4c&H73000000&' : '\\shad0');
  else if (st.background) tags += `\\3c${assColor(st.background, 'ffffff')}`;
  const anim = st.animate, dur = Math.round((b - a) * 1000);
  let move = `\\pos(${cx},${cy})`, extra = `\\fad(0,150)`;
  if (anim === 'slide_up') { move = `\\move(${cx},${cy + Math.round(H * 0.045)},${cx},${cy},0,260)`; extra = '\\fad(150,150)'; }
  else if (anim === 'bounce') extra += '\\fscx40\\fscy40\\t(0,170,\\fscx118\\fscy118)\\t(170,290,\\fscx94\\fscy94)\\t(290,370,\\fscx100\\fscy100)';
  else if (anim === 'scale_in') extra += '\\fscx0\\fscy0\\t(0,240,0.5,\\fscx100\\fscy100)';
  else if (anim === 'fade') extra = `\\fad(${Math.min(300, Math.round(dur / 3))},${Math.min(300, Math.round(dur / 3))})`;
  let body = lines.map(assEsc).join('\\N');
  if (anim === 'typewriter') {   // one letter after another, about 45 ms each, finished within 1.4 s
    const chars = Array.from(lines.map(assEsc).join('\n')), cs = Math.max(15, Math.min(45, Math.floor(Math.min(1400, dur * 0.6) / Math.max(1, chars.length))));
    body = chars.map((ch, i) => ch === '\n' ? '\\N' : `{\\alpha&HFF&\\t(${i * cs},${i * cs + 1},\\alpha&H00&)}${ch}`).join('');
  }
  const ev = [{ a, b, layer: 2, style: box ? 'BX' : 'D', text: `{${tags}${move}${extra}}${body}` }];
  if (st.shade > 0) {   // doc 292: two soft dark layers behind the words, no hard edge
    const al = (x) => Math.round(255 * (1 - Math.min(1, x))).toString(16).padStart(2, '0').toUpperCase(), core = `\\an${an}\\fn${fam}\\fs${fs}\\c&H000000&\\3c&H000000&\\shad0`, txt = anim === 'typewriter' ? body : lines.map(assEsc).join('\\N');
    ev.unshift({ a, b, layer: 0, text: `{${core}\\1a&H${al(st.shade * 0.4)}&\\3a&H${al(st.shade * 0.4)}&\\bord${Math.round(fs * 0.3)}\\blur${Math.round(fs * 0.42)}${move}${extra}}${txt}` },
      { a, b, layer: 1, text: `{${core}\\1a&H${al(st.shade * 0.75)}&\\3a&H${al(st.shade * 0.75)}&\\bord${Math.max(3, Math.round(fs * 0.09))}\\blur${Math.max(3, Math.round(fs * 0.08))}${move}${extra}}${txt}` });
  }
  if (neon) ev.unshift({ a, b, layer: 1, text: `{${tags.replace(/\\bord\d+/, '')}\\c&HF03CFF&\\bord${Math.round(fs / 7)}\\blur${Math.round(fs / 6)}${move}${extra}}${anim === 'typewriter' ? body : lines.map(assEsc).join('\\N')}` });
  return ev;
}
// the pointer (T4 part 2): a circle drawn around the detail, an arrow pointing at it from the side with more room, or both
function pointerEvents(pt, W, H) {
  const k = 0.5523, rx = Math.max(60, pt.rw * 0.62), ry = Math.max(60, pt.rh * 0.62), col = assColor(pt.color, 'ffd400'), ev = [];
  const f = (n) => Math.round(n);
  if (pt.kind !== 'arrow') {
    const d = `m ${f(rx)} 0 b ${f(rx + k * rx)} 0 ${f(2 * rx)} ${f(ry - k * ry)} ${f(2 * rx)} ${f(ry)} b ${f(2 * rx)} ${f(ry + k * ry)} ${f(rx + k * rx)} ${f(2 * ry)} ${f(rx)} ${f(2 * ry)} b ${f(rx - k * rx)} ${f(2 * ry)} 0 ${f(ry + k * ry)} 0 ${f(ry)} b 0 ${f(ry - k * ry)} ${f(rx - k * rx)} 0 ${f(rx)} 0`;
    ev.push({ a: pt.a, b: pt.b, layer: 3, text: `{\\an5\\pos(${f(pt.cx)},${f(pt.cy)})\\1a&HFF&\\3c${col}\\bord${f(W * 0.007)}\\shad0\\fscx70\\fscy70\\t(0,220,\\fscx100\\fscy100)\\fad(100,200)\\p1}${d}{\\p0}` });
  }
  if (pt.kind !== 'circle') {
    let ux = W / 2 - pt.cx, uy = H / 2 - pt.cy, n = Math.hypot(ux, uy);
    if (n < 40) { ux = 0; uy = 1; n = 1; }
    ux /= n; uy /= n;
    const R = Math.max(rx, ry) + 30 + 75 * ((1.7 * Math.min(W, H)) / 1080), m = W * 0.14;
    const px = Math.max(m, Math.min(W - m, pt.cx + ux * R)), py = Math.max(m, Math.min(H - m, pt.cy + uy * R));
    const ang = round((Math.atan2(uy, -ux) * 180) / Math.PI, 1);   // the arrow (drawn pointing right) turned to point back at the detail
    const S = (1.7 * Math.min(W, H)) / 1080, q = (n) => f(n * S);   // about 255 px long on a 1080-wide video
    ev.push({ a: pt.a, b: pt.b, layer: 3, text: `{\\an5\\move(${f(px + ux * 60)},${f(py + uy * 60)},${f(px)},${f(py)},0,260)\\frz${ang}\\c${col}\\3c&H000000&\\bord${f(W * 0.005)}\\shad2\\4c&H80000000&\\fad(120,200)\\p1}m 0 ${q(-11)} l ${q(90)} ${q(-11)} l ${q(90)} ${q(-34)} l ${q(150)} 0 l ${q(90)} ${q(34)} l ${q(90)} ${q(11)} l 0 ${q(11)}{\\p0}` });
  }
  return ev;
}
// doc 295: where a part (a face, the braids) really is in the finished picture, also inside a close-up; x, y, w, h from 0 to 1
function seenAt(box, info, W, H, zoom, cz, layout) {
  const sw = Number(info && info.width), sh = Number(info && info.height); if (!isBox(box) || !(sw > 0) || !(sh > 0)) return null;
  if (!cz) { const r = boxRect(box, sw, sh, W, H, layout); return { x: (r.cx - r.rw / 2) / W, y: (r.cy - r.rh / 2) / H, w: r.rw / W, h: r.rh / H }; }
  const f0 = Math.max(W / sw, H / sh), ox = (sw * f0 - W) / 2, oy = (sh * f0 - H) / 2, Z = cz.Z, zw = W * Z, zh = H * Z, fb = isBox(zoom.focus) ? zoom.focus : null, high = zoom.part === 'detail' ? 0.5 : zoom.part === 'body' ? 0.3 : 0.42;
  const cx = fb ? (fb[1] + fb[3]) / 2000 : 0.5, cy = fb ? (fb[0] + fb[2]) / 2000 : 0.3, left = Math.max(0, Math.min(zw - W, (cx * sw * f0 - ox) * Z - W / 2)), top = Math.max(0, Math.min(zh - H, (cy * sh * f0 - oy) * Z - H * high));
  const X = (v) => (((v / 1000) * sw * f0 - ox) * Z - left) / W, Y = (v) => (((v / 1000) * sh * f0 - oy) * Z - top) / H;
  return { x: X(box[1]), y: Y(box[0]), w: X(box[3]) - X(box[1]), h: Y(box[2]) - Y(box[0]) };
}
// a text never sits on a face (or on the thing a close-up shows) when there is a free place
function textPlace(p, hT, a, b, keep) {
  const R = keep.filter((r) => r.a < b - 0.05 && r.b > a + 0.05); if (!R.length) return null;
  const wT = 0.72, hit = (c) => R.reduce((m, r) => { const ix = Math.max(0, Math.min(0.5 + wT / 2, r.x + r.w) - Math.max(0.5 - wT / 2, r.x)), iy = Math.max(0, Math.min(c + hT / 2, r.y + r.h) - Math.max(c - hT / 2, r.y)); return m + (ix * iy) / (wT * hT) * r.k * Math.min(1, (r.b - r.a) / Math.max(0.3, b - a)); }, 0);
  const now = p.y + p.h / 2, h0 = hit(now); if (h0 < 0.06) return null;
  const best = [0.72, 0.16, 0.64, 0.24, 0.78, 0.11].map((c, i) => [hit(c) + i * 0.012, c]).sort((x, y) => x[0] - y[0])[0];
  return best[0] < h0 - 0.05 ? best[1] - p.h / 2 : null;
}
function boxRect(box, sw, sh, W, H, layout) {
  const f = layout === 'fit' || layout === 'blur_fill' ? Math.min(W / sw, H / sh) : Math.max(W / sw, H / sh), c = boxIn(box, sw, sh, W, H, layout);
  return { cx: c.fx * W, cy: c.fy * H, rw: ((box[3] - box[1]) / 1000) * sw * f, rh: ((box[2] - box[0]) / 1000) * sh * f };
}
function gradeFx(fx, total, W, H, warnings) {
  if (!fx) return [];
  const f = [];
  if (fx.look) { if (LOOKS[fx.look]) f.push(typeof LOOKS[fx.look] === 'function' ? LOOKS[fx.look](W, H) : LOOKS[fx.look]); else warnings.push(`look "${String(fx.look).slice(0, 12)}" not known; left out`); }
  const beats = (Array.isArray(fx.strobe) ? fx.strobe : []).map(Number).filter((x) => x >= 0 && x < total).sort((a, b) => a - b).slice(0, 32);
  if (beats.length) { const S = beats.map((b) => `gte(t,${round(b, 3)})*exp(-(t-${round(b, 3)})/0.07)`).join('+'); f.push(`eq=brightness='0.2*(${S})':contrast='1+0.15*(${S})':eval=frame`); }
  const glows = (Array.isArray(fx.glow) ? fx.glow : []).map((g) => ({ a: Number(g && g.at), d: Math.max(0.2, Math.min(3, Number(g && g.duration) || 0.6)) })).filter((g) => g.a >= 0 && g.a < total).slice(0, 8);
  if (glows.length) f.push(glowEq(glows.map((g) => `sin(PI*clip((t-${round(g.a, 3)})/${round(g.d, 3)},0,1))`).join('+'), 1.2));
  if (fx.vignette) f.push('vignette=angle=PI/5');
  const g = Math.max(0, Math.min(1, Number(fx.grain) || 0));
  if (g > 0) f.push(`noise=alls=${Math.round(6 + 14 * g)}:allf=t`);
  if (fx.bars) { const bh = Math.round(H * (W < H ? 0.07 : 0.1)); f.push(`drawbox=x=0:y=0:w=${W}:h=${bh}:color=black:t=fill`, `drawbox=x=0:y=${H - bh}:w=${W}:h=${bh}:color=black:t=fill`); }
  return f;
}
// toolbox T1 (doc 240): the zoom-through transition = the piece starts 35 % bigger and snaps back
const zoomInFilter = (W, H, td) => zoomCrop(W, H, `(1+0.35*max(0,1-t/${td}))`);
// atempo takes 0.5 to 2: chain it for slower or faster
function atempoChain(sp) { const out = []; let r = sp; while (r > 2) { out.push('atempo=2'); r /= 2; } while (r < 0.5) { out.push('atempo=0.5'); r /= 0.5; } out.push('atempo=' + round(r, 4)); return out.join(','); }

// ---------------------------------------------------------------- the job
async function processJob(j) {
  const c = j.compose;
  const [W, H] = FORMATS[c.format] || FORMATS.vertical;
  const dir = jobDir(j.id);
  const src = path.join(dir, 'src');
  const scenes = c.scenes.map((s) => ({ ...s, duration: Number(s.duration), type: s.type || 'video' }));
  // doc 299: every cut lands exactly on a picture (30 a second), counted from the start of the video: before, each shot was rounded up and the last cuts came 0.1 s late, off the beat
  { let acc = 0, fr = 0; scenes.forEach((s) => { acc += s.duration; const e = Math.max(fr + 1, Math.round(acc * 30)); s._n = e - fr; s.duration = s._n / 30; fr = e; }); }
  const total = round(scenes.reduce((a, s) => a + s.duration, 0), 3);
  const hasBed = !!(c.music || c.voiceover);
  if (c.captions && c.captions.style && !['none', 'words'].includes(c.captions.style)) j.warnings.push('captions: only word-by-word captions are supported; left out');

  // 1. download every distinct file once
  setStep(j, 'downloading', 2);
  const files = new Map();
  // R6 (doc 276): shots that did not change are taken as they are; a changed shot without its raw clip is made from its own finished shot
  scenes.forEach((s, k) => { const f = s.keep === true && pieceOf(s.piece); if (f) { s._keep = f; return; }
    if (!s.source) { const g = pieceOf(s.piece); if (!g) throw new Error(`shot ${k + 1}: its clip is not kept any more`); s.source = 'piece:' + s.piece.job + ':' + s.piece.n; s._file = g; } });
  j.kept = scenes.filter((s) => s._keep).length;
  for (const s of scenes) if (s._file && !files.has(s.source)) files.set(s.source, { file: s._file, info: await probe(s._file) });
  const want = [...scenes.filter((s) => !s._keep).map((s) => s.source), ...scenes.filter((s) => !s._keep && s.split && s.split.source).map((s) => s.split.source)];
  const oldAudio = c.audio_from && ID_RE.test(String(c.audio_from.job || '')) && fs.existsSync(path.join(jobDir(c.audio_from.job), 'final.mp4')) ? path.join(jobDir(c.audio_from.job), 'final.mp4') : null;   // same length, same sound: the sound of the earlier video
  if (c.audio_from && !oldAudio) throw new Error('the sound of the earlier video is not kept any more');
  if (c.music) want.push(c.music.audioUrl);
  if (c.voiceover) want.push(c.voiceover.audioUrl);   // 🎤 doc 254
  const sfx = [];
  for (const e of (Array.isArray(c.soundEffects) ? c.soundEffects : [])) {
    if (e && SFX[e.builtin]) { const f = await builtinSfx(e.builtin); if (f) sfx.push(Object.assign({}, e, { file: f })); else j.warnings.push('sound effect ' + e.builtin + ' could not be made'); }
    else if (isHttps(e && e.audioUrl)) { sfx.push(e); want.push(e.audioUrl); } else j.warnings.push('sound effect skipped (only https links or the built-in ones: ' + Object.keys(SFX).join(' / ') + '): ' + String(e && (e.audioUrl || e.builtin)).slice(0, 60));
  }
  let n = 0;
  for (const url of want) {
    if (files.has(url)) continue;
    const file = path.join(src, 'f' + n++);
    if (c.quick) { const kept = await clips.keep(url).catch((e) => { throw new Error(`download ${n} failed: ${e.message}`); }); files.set(url, { file: kept, info: await probe(kept) }); continue; }   // the raw clip stays a day on the server: the next change is faster
    await download(url, file).catch((e) => { throw new Error(`download ${n} failed: ${e.message}`); });
    files.set(url, { file, info: await probe(file) });
    setStep(j, 'downloading', 2 + Math.round((18 * files.size) / new Set(want).size));
  }

  // 1b. R4 (doc 273): the light of every shot, measured before cutting
  let lights = null;
  if (c.light === true) {
    const at = [], spec = { dir, scenes: [], level: Number(c.level) >= 1 ? 1 : undefined };
    scenes.forEach((s, k) => { if (s._keep || s._file) return; const f = files.get(s.source); if (s.type === 'image' || s.split || !f.info.duration) return; const sp0 = Math.max(0.25, Math.min(4, Number(s.speed) || 1));
      at.push(k); spec.scenes.push({ file: f.file, start: Number(s.startFromSeconds) || 0, dur: round(s.duration * sp0, 3), pre: f.info.trc && HDR_TRC.has(f.info.trc) ? hdrFilter(f.info.trc) : null, box: s.light && isBox(s.light.box) ? s.light.box : null, at: Number(s.light && s.light.box_at) || 0, who: String((s.light && s.light.who) || '') }); });
    if (at.length) { const sf = path.join(dir, 'light.json'); fs.writeFileSync(sf, JSON.stringify(spec));
      try { const r = JSON.parse((await run(PYBIN(), ['-I', path.join(__dirname, 'clips.py'), '--light', sf], 600000)).trim().split('\n').pop()); if (r.ok) { lights = {}; r.scenes.forEach((o, i) => { if (o.cube && fs.existsSync(o.cube)) lights[at[i]] = o; }); } }
      catch (e) { j.warnings.push('light not checked: ' + String(e.message).slice(0, 80)); } }
    j.lit = lights ? Object.keys(lights).length : 0;
  }

  // 2. one clean piece per scene (same size, frame rate and sound format)
  const pieces = [], pointers = [], keepClear = [];
  let sceneAt = 0;
  for (let k = 0; k < scenes.length; k++) {
    const s = scenes[k];
    if (s._keep) {   // R6: this shot did not change
      const o = path.join(dir, `piece${String(k).padStart(2, '0')}.mp4`), pi = await probe(s._keep), d0 = round(s.duration, 3);
      if (Math.abs((pi.duration || 0) - d0) > 0.12) throw new Error(`shot ${k + 1}: the kept shot is ${round(pi.duration || 0, 2)} s, ${d0} s expected`);
      try { fs.linkSync(s._keep, o); } catch { fs.copyFileSync(s._keep, o); }
      if (s.pointer && isBox(s.pointer.box) && s.pointer.sw && s.pointer.sh) { const r = boxRect(s.pointer.box, Number(s.pointer.sw), Number(s.pointer.sh), W, H, s.layout), pa = Math.max(0, Number(s.pointer.at) || 0.2);
        pointers.push(Object.assign(r, { a: sceneAt + pa, b: sceneAt + Math.min(d0, pa + Math.max(0.6, Number(s.pointer.duration) || 1.5)), kind: ['circle', 'arrow', 'both'].includes(s.pointer.kind) ? s.pointer.kind : 'circle', color: s.pointer.color })); }
      sceneAt += s.duration; pieces.push(o); setStep(j, `scene ${k + 1} of ${scenes.length}`, 20 + Math.round((55 * (k + 1)) / scenes.length)); continue;
    }
    let { file, info } = files.get(s.source);
    const d = Math.floor(s.duration * 1000 - 1) / 1000;   // a hair less than the last picture's end: exactly s._n pictures
    const tin = transitionOf(s, d);
    const tnext = transitionOf(scenes[k + 1], scenes[k + 1] ? scenes[k + 1].duration : 1);
    const out = path.join(dir, `piece${String(k).padStart(2, '0')}.mp4`);
    // toolbox T1 (doc 240): speed (0.25 = slow motion … 4 = fast), freeze the last frame for some seconds, split before/after
    let sp = Math.max(0.25, Math.min(4, Number(s.speed) || 1));
    // T4 (doc 246): effects inside a shot
    const fx = s.fx && typeof s.fx === 'object' ? s.fx : {};
    let ramp = null;
    if (fx.ramp && s.type !== 'image' && !s.split) {
      const ra = Math.max(0.25, Math.min(4, Number(fx.ramp.from) || 1)), rb = Math.max(0.25, Math.min(4, Number(fx.ramp.to) || 1));
      if (Math.abs(ra - rb) >= 0.05) { ramp = { a: ra, b: rb, L: round((d * (rb - ra)) / Math.log(rb / ra), 3) }; if (sp !== 1) j.warnings.push(`scene ${k + 1}: speed ramp used instead of a fixed speed`); sp = 1; }
      else sp = ra;
    }
    const rev = !!fx.reverse && s.type !== 'image' && !s.split && d * sp <= 4.05;
    if (fx.reverse && !rev) j.warnings.push(`scene ${k + 1}: rewind left out (pictures, split screens and pieces over 4 s of footage)`);
    const fz = Math.max(0, Math.min(2, Number(s.freeze) || 0, d - 0.3));
    const split = s.split && s.split.source && files.get(s.split.source) && s.type !== 'image' ? s.split : null;
    if (fx.steady && s.type !== 'image' && !split && info.duration) {   // R5: a shaky hand-held shot is made steady first; everything after works on the steady copy
      const r = await steady(file, info, Math.max(0, Number(s.startFromSeconds) || 0), ramp ? ramp.L : (d - fz) * sp, dir, k).catch((e) => { j.warnings.push(`scene ${k + 1}: shake not removed (${String(e.message).slice(0, 80)})`); return null; });
      if (r) { file = r.file; info = r.info; s.startFromSeconds = 0; }
    }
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
      const need = ramp ? ramp.L : (d - fz) * sp;
      if (info.duration - st < need - 0.05) j.warnings.push(`scene ${k + 1}: clip ends early; last frame held`);
      args.push('-ss', String(st));
      if (rev) args.push('-t', String(round(need + 0.05, 3)));
      args.push('-i', file);
      if (split) { const s2 = files.get(split.source); args.push('-ss', String(Math.max(0, Number(split.startFromSeconds) || 0)), '-i', s2.file); }
      audioFromClip = info.hasAudio && !ramp && !rev && (hasBed ? s.keepNativeAudio === true : s.keepNativeAudio !== false);
      if (info.trc && HDR_TRC.has(info.trc)) vf.push(hdrFilter(info.trc));
    }
    if (split) vf.length = 0;   // the split's own fit is drawn below (each half)
    else {
      let cz = null, lt = null;
      const L0 = lights && lights[k];
      if (s.zoom && s.zoom.kind === 'crop' && info.width && info.duration && s.type !== 'image') {
        let follow = null;
        if (isBox(s.zoom.focus)) { try { follow = JSON.parse((await run(PYBIN(), ['-I', path.join(__dirname, 'clips.py'), file, '--track', JSON.stringify({ start: Number(s.startFromSeconds) || 0, dur: (d - fz) * sp, box: s.zoom.focus, at: Number(s.zoom.box_at) || 0 })], 120000)).trim().split('\n').pop()); } catch { follow = null; } }
        cz = cropPlan(s.zoom, info, W, H, follow);
        if (cz.limited) j.warnings.push(`scene ${k + 1}: close-up kept at ${round(cz.Z, 2)}× (more would be blurry)`);
      }
      vf.push(cz ? cz.filter : fitFilter(s.layout, W, H), 'setsar=1');
      const faceB = s.light && isBox(s.light.box) ? s.light.box : cz && s.zoom.part !== 'detail' && isBox(s.zoom.focus) ? s.zoom.focus : null, fr = faceB && seenAt(faceB, info, W, H, s.zoom, cz, s.layout), tr = cz && s.zoom.part === 'detail' && isBox(s.zoom.focus) ? seenAt(s.zoom.focus, info, W, H, s.zoom, cz, s.layout) : null;
      const hd = s.face && isBox(s.face.box) ? seenAt(s.face.box, info, W, H, s.zoom, cz, s.layout) : null; if (hd) keepClear.push({ x: hd.x - 0.02, y: hd.y - 0.015, w: hd.w + 0.04, h: hd.h + 0.05, a: sceneAt, b: sceneAt + d, k: 1 });   // doc 297: the head behind a text, on every shot (a little more room below: it moves)
      if (fr) keepClear.push(Object.assign(fr, { a: sceneAt, b: sceneAt + d, k: 1 })); if (tr) keepClear.push(Object.assign(tr, { a: sceneAt, b: sceneAt + d, k: 0.6 }));
      if (L0) {
        const bx = s.light && isBox(s.light.box) ? s.light.box : null;
        if (cz && s.zoom.part === 'face') lt = { x: '0.5', y: '0.4', h: 0.3 };
        else if (cz && s.zoom.part === 'body') lt = { x: '0.5', y: '0.3', h: 0.18 };
        else if (!cz && bx && s.layout !== 'blur_fill' && s.layout !== 'fit') {   // the light follows her while she walks
          const sw = Number(info.width), sh = Number(info.height), f0 = Math.max(W / sw, H / sh), ox = (sw * f0 - W) / 2, oy = (sh * f0 - H) / 2;
          let fl = null; try { fl = JSON.parse((await run(PYBIN(), ['-I', path.join(__dirname, 'clips.py'), file, '--track', JSON.stringify({ start: Number(s.startFromSeconds) || 0, dur: (d - fz) * sp, box: bx, at: Number(s.light.box_at) || 0 })], 120000)).trim().split('\n').pop()); } catch { fl = null; }
          const T = fl && fl.ok ? `clip(T,${fl.from},${fl.to})` : '0', q = (v, c0) => fl && fl.ok ? `(${v[0]}+(${v[1]})*${T}+(${v[2]})*${T}*${T})` : String(c0);
          lt = { x: `(${q(fl && fl.x, (bx[1] + bx[3]) / 2000)}*${round(sw * f0, 2)}-${round(ox, 2)})/${W}`, y: `(${q(fl && fl.y, (bx[0] + bx[2]) / 2000)}*${round(sh * f0, 2)}-${round(oy, 2)})/${H}`, h: ((bx[2] - bx[0]) / 1000) * sh * f0 / H };
        }
        vf.push(relight(L0, W, H, lt));
      }
    }
    const fitAt = split ? 0 : vf.length - (lights && lights[k] ? 3 : 2);   // what comes before the fit (HDR) is shared with the pop-up
    // 🐌 doc 292: a slowed shot needs more pictures than the camera filmed: they are drawn by following the movement (never two frames mixed: that showed the person twice)
    const slowest = ramp ? Math.min(ramp.a, ramp.b) : sp, src_fps = Math.min(120, info.fps || 30), times = slowest < 1 ? Math.ceil(30 / slowest / src_fps - 0.15) : 1;
    let vin = 0;
    if (times > 1 && !rev && !split && !s.popup && s.type !== 'image' && info.duration) {
      const need = ramp ? ramp.L : (d - fz) * sp, st = Math.max(0, Math.min(Number(s.startFromSeconds) || 0, info.duration - 0.2)), raw = path.join(dir, `slow${k}a.mkv`), fine = path.join(dir, `slow${k}b.mp4`);
      try {
        await run('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-ss', String(st), '-i', file, '-t', String(round(need + 0.15, 3)), '-map', '0:v:0', '-an', '-vf', [...vf, `fps=${round(src_fps, 3)}`, 'format=yuv420p'].join(','), '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '6', raw], 300000);
        const o = JSON.parse((await run(PYBIN(), ['-I', path.join(__dirname, 'slow.py'), raw, fine, String(Math.min(8, times))], 600000)).trim().split('\n').pop());
        if (!o.ok) throw new Error(o.error || 'no pictures');
        args.push('-i', fine); vin = 1; vf.length = 0; j.slow = (j.slow || 0) + 1;
      } catch (e) { j.warnings.push(`scene ${k + 1}: slow motion made with the camera's own pictures only (${String(e.message).slice(0, 80)})`); }
      try { fs.unlinkSync(raw); } catch {}
    }
    const timing = [];
    if (rev) timing.push('fps=30', 'format=yuv420p', 'reverse', 'setpts=PTS-STARTPTS');
    if (ramp) timing.push('setpts=PTS-STARTPTS', `setpts='(${ramp.L}/(${round(ramp.b - ramp.a, 4)}))*log((${ramp.a}+(${round(ramp.b - ramp.a, 4)})*T/${ramp.L})/${ramp.a})/TB'`);
    else if (sp !== 1 && !split) timing.push(`setpts=PTS/${round(sp, 4)}`);
    timing.push('fps=30', 'format=yuv420p');
    if (fx.motion_blur) timing.push("tmix=frames=3:weights='1 2 1'");
    if (fz > 0) timing.push(`trim=duration=${round(d - fz, 3)}`, 'setpts=PTS-STARTPTS');
    timing.push(`tpad=stop_mode=clone:stop_duration=${d}`);
    vf.push(...timing);
    let pop = null;
    if (s.popup && isBox(s.popup.box)) {
      if (split || s.type === 'image' || !info.duration) j.warnings.push(`scene ${k + 1}: pop-up left out (not on a split screen or a picture)`);
      else { pop = popupPlan(s.popup, info, d, W, H, s.layout); if (pop.error) { j.warnings.push(`scene ${k + 1}: pop-up left out (${pop.error})`); pop = null; } }
    }
    const aim = s.zoom && isBox(s.zoom.focus) && info.width ? boxIn(s.zoom.focus, Number(info.width), Number(info.height), W, H, s.layout) : null;
    const zf = s.zoom && s.zoom.kind === 'crop' ? null : zoomFilter(s.zoom, W, H, d, aim);
    if (zf) vf.push(zf, 'setsar=1');
    else if (s.zoom && s.zoom.kind !== 'crop') j.warnings.push(`scene ${k + 1}: zoom "${String(s.zoom.kind || s.zoom).slice(0, 12)}" not known; left out`);
    // camera shake on a hit (T4): a little zoom so the frame can move, strongest at the start, gone by the end
    if (fx.shake) {
      const A = Math.max(0.01, Math.min(0.06, Number(fx.shake.amount) || 0.03)), sa = round(Math.max(0, Math.min(d - 0.1, Number(fx.shake.at) || 0)), 3), sd = round(Math.max(0.15, Math.min(2, Number(fx.shake.duration) || 0.5)), 3);
      const E = `between(t,${sa},${round(sa + sd, 3)})*(1-(t-${sa})/${sd})`;
      vf.push(`scale=${Math.round((W * (1 + 2 * A)) / 2) * 2}:${Math.round((H * (1 + 2 * A)) / 2) * 2}:flags=bicubic`, `crop=${W}:${H}:x='${Math.round((W * 2 * A) / 2)}*(1+sin(t*53)*${E})':y='${Math.round((H * 2 * A) / 2)}*(1+sin(t*67+1)*${E})'`, 'setsar=1');
    }
    if (fx.effect) { if (LIB.SHOTFX[fx.effect]) vf.push(LIB.SHOTFX[fx.effect](W, H, d), 'setsar=1', 'format=yuv420p'); else j.warnings.push(`scene ${k + 1}: effect "${String(fx.effect).slice(0, 14)}" not known; left out`); }
    if (fx.light) { if (LIB.LIGHTS[fx.light]) vf.push(LIB.LIGHTS[fx.light](W, H, d), 'setsar=1', 'format=yuv420p'); else j.warnings.push(`scene ${k + 1}: light "${String(fx.light).slice(0, 14)}" not known; left out`); }
    if (tin && !TDEF[tin.kind]) j.warnings.push(`scene ${k + 1}: transition "${String(tin.kind).slice(0, 12)}" not known; cut used`);
    vf.push(...transitionFx(tin && TDEF[tin.kind] ? tin : null, tnext, d, W, H, zf));
    const nullIdx = split || vin ? 2 : 1;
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
    } else args.push('-t', String(d), '-map', `${vin}:v:0`, '-map', audioFromClip ? '0:a:0' : `${nullIdx}:a:0`, '-vf', vf.join(','));
    // sound moments (doc 239): nativeGain in dB turns this clip's own sound up or down (-20 to +12)
    const ng = Math.max(-20, Math.min(12, Number(s.nativeGain) || 0));
    if (audioFromClip) args.push('-af', 'aresample=48000,aformat=channel_layouts=stereo' + (s.cleanVoice === true ? ',highpass=f=85,afftdn=nr=14:nf=-32:tn=1' : '') + (ng ? `,volume=${round(ng, 2)}dB` : '') + (sp !== 1 ? ',' + atempoChain(sp) : '') + (fz > 0 ? `,atrim=duration=${round(d - fz, 3)}` : '') + ',apad,afade=t=in:d=0.02');
    args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-maxrate', '12M', '-bufsize', '24M', '-pix_fmt', 'yuv420p', '-r', '30',
      '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2', '-video_track_timescale', '30000', out);
    await run('ffmpeg', args, 900000).catch((e) => { throw new Error(`scene ${k + 1}: ${e.message}`); });
    if (s.pointer && isBox(s.pointer.box)) {   // T4 part 2: placed in the finished frame; the zoom must be off or aimed at the same detail
      const sameAim = !s.zoom || (isBox(s.zoom.focus) && s.zoom.focus.every((v, i) => Math.abs(v - s.pointer.box[i]) < 30));
      if (split || s.type === 'image' || !info.width || !sameAim || fx.shake) j.warnings.push(`scene ${k + 1}: pointer left out (${!sameAim ? 'the zoom does not aim at that detail' : 'not on a split screen, a picture or a shaking shot'})`);
      else {
        const r = boxRect(s.pointer.box, Number(info.width), Number(info.height), W, H, s.layout), pa = Math.max(0, Math.min(d - 0.5, Number(s.pointer.at) || 0.2));
        pointers.push(Object.assign(r, { a: sceneAt + pa, b: sceneAt + Math.min(d, pa + Math.max(0.6, Math.min(3, Number(s.pointer.duration) || 1.5))), kind: ['circle', 'arrow', 'both'].includes(s.pointer.kind) ? s.pointer.kind : 'circle', color: s.pointer.color }));
      }
    }
    sceneAt += s.duration;
    if (tin && TPREV.has(tin.kind)) await prevPass(out, pieces[k - 1] || null, tin, W, H, dir, k).catch((e) => j.warnings.push(`scene ${k + 1}: ${tin.kind} left out (${String(e.message).slice(0, 80)})`));
    pieces.push(out);
    setStep(j, `scene ${k + 1} of ${scenes.length}`, 20 + Math.round((55 * (k + 1)) / scenes.length));
  }

  // R4 (doc 272): bring the light and the tint of our clips near the owner's reference (one colour table per clip, applied under the text)
  const matchF = [];
  const level = Math.max(0, Math.min(1, Number(c.level) || 0));   // doc 295: no reference: every shot is corrected toward good light, the whites protected
  if ((c.fx && c.fx.match && Array.isArray(c.fx.match.L)) || level > 0) {
    setStep(j, 'colours', 76);
    const items = scenes.map((s, i) => ({ k: i, out: path.join(dir, `match${i}.cube`), files: [pieces[i]] }));   // one table per shot: the sun side and the shade side of a street differ
    const spec = path.join(dir, 'match.json');
    fs.writeFileSync(spec, JSON.stringify({ ref: c.fx && c.fx.match && Array.isArray(c.fx.match.L) ? c.fx.match : null, level: c.fx && c.fx.match && Array.isArray(c.fx.match.L) ? undefined : level, items: items.map(({ out, files: f }) => ({ out, files: f })) }));
    let res = null;
    try { res = JSON.parse((await run(PYBIN(), ['-I', path.join(__dirname, 'clips.py'), '--grade', spec], 300000)).trim().split('\n').pop()); } catch (e) { res = { ok: false, error: e.message }; }
    if (!res || !res.ok) j.warnings.push((level > 0 ? 'light not corrected: ' : 'colours not matched to the reference: ') + String((res && res.error) || 'no answer').slice(0, 100));
    else items.forEach((it, i) => {
      if (!res.done[i] || !fs.existsSync(it.out)) return;
      let t0 = 0; const on = [];
      scenes.forEach((s, k) => { const a = round(t0, 3), b = round(t0 + s.duration, 3); t0 += s.duration; if (k === it.k) on.push(`gte(t,${round(Math.max(0, a - 0.01), 3)})*lt(t,${round(b - 0.01, 3)})`); });
      matchF.push(`lut3d=file=${it.out}:interp=tetrahedral:enable='${on.join('+')}'`);
    });
  }

  // 3. join the pieces
  setStep(j, 'joining', 77);
  const list = path.join(dir, 'list.txt');
  fs.writeFileSync(list, pieces.map((p, k) => `file '${p}'\noutpoint ${(scenes[k].duration - 0.002).toFixed(4)}\nduration ${scenes[k].duration.toFixed(5)}`).join('\n') + '\n');
  const joined = path.join(dir, 'joined.mp4');
  await run('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', list, ...pieces.flatMap((p) => ['-i', p]), '-filter_complex',
    pieces.map((p, k) => `[${k + 1}:a:0]atrim=0:${scenes[k].duration.toFixed(5)},asetpts=PTS-STARTPTS,apad=whole_dur=${scenes[k].duration.toFixed(5)}[a${k}]`).join(';') + ';' + pieces.map((p, k) => `[a${k}]`).join('') + `concat=n=${pieces.length}:v=0:a=1[a]`,
    '-map', '0:v:0', '-map', '[a]', '-c:v', 'copy', '-bsf:v', "setts=pts='PTS-STARTPTS':dts='DTS-STARTPTS'", '-c:a', 'aac', '-b:a', '256k', '-video_track_timescale', '30000', joined], 600000);

  // 4. text, music, sound effects, loudness
  setStep(j, 'finishing', 82);
  const inputs = ['-i', joined];
  const fc = [];
  const draws = [];
  let li = 0;
  // fonts used by this video (Anton, the elegant serif, the clean sans), fetched once
  const fontOf = {};
  const capLook = c.captions && c.captions.style === 'words' && CAP_LOOKS.has(c.captions.look) ? c.captions.look : c.captions && c.captions.style === 'words' && !c.captions.style_override ? 'karaoke' : null;
  if (c.captions && c.captions.look && c.captions.look !== 'pop' && !capLook) j.warnings.push(`captions look "${String(c.captions.look).slice(0, 12)}" not known; the pop look is used`);
  for (const name of new Set([...(Array.isArray(c.overlays) ? c.overlays : []).map((o) => o && o.style && o.style.font), c.captions && c.captions.font, capLook && (capLook === 'box' ? 'sans' : c.captions.font || 'anton')].filter(Boolean))) {
    if (name !== 'anton' && !FONTS[name]) continue;
    fontOf[name] = await fontFile(name);
    if (!fontOf[name]) j.warnings.push(`${name} font could not be fetched; plain bold font used`);
  }
  const anton = fontOf.anton || null, proF = {};
  if (capLook === 'karaoke') { const f = await fontFile('tight8'); if (f) ttf(f); }
  for (const t of new Set((Array.isArray(c.overlays) ? c.overlays : []).map((o) => o && o.style && o.style.type).filter((t) => PRO[t]))) for (const n of [PRO[t].s, PRO[t].b]) if (!proF[n]) proF[n] = await fontFile(n);
  // word-by-word captions (T2): the speech in the edit's own sound, read by faster-whisper on this server
  const overlays = Array.isArray(c.overlays) ? c.overlays.slice() : [];
  const assEv = [];   // T4 part 2: everything drawn with libass
  if (c.captions && c.captions.style === 'words') {
    setStep(j, 'captions', 80);
    let words = null;
    if (process.env.EDITOR_ALLOW_HTTP === '1' && Array.isArray(c.captions.fake)) words = c.captions.fake;   // local tests only (no speech model here)
    else if (Array.isArray(c.captions.words)) words = c.captions.words.filter((w) => w && typeof w.w === 'string' && isFinite(Number(w.s)) && isFinite(Number(w.e))).slice(0, 400);   // 🎤 doc 254: the voice-over's exact words (no listening needed)
    else {
      const r = await run(path.join(process.env.EDITOR_VENV || '/opt/editor/venv', 'bin/python'), ['-I', path.join(__dirname, 'captions.py'), joined], 300000).catch((e) => ({ err: e.message }));
      try { const o = JSON.parse(String(r).trim().split('\n').pop()); if (o.ok) words = o.words; else j.warnings.push('captions left out: ' + String(o.error).slice(0, 100)); } catch { j.warnings.push('captions left out: ' + String((r && r.err) || 'no answer').slice(0, 100)); }
    }
    const cs = Object.assign({ fontSize: 96, color: '#FFFFFF', strokeColor: '#000000', strokeWidth: 7, textAlign: 'center', font: c.captions.font || 'anton', animate: 'pop' }, c.captions.style_override || {});
    const yc = Math.max(0.3, Math.min(0.8, Number(c.captions.y) || 0.6));
    if (capLook) assEv.push(...captionEvents((Array.isArray(words) ? words : []).slice(0, 160), capLook, cs.font, Math.min(110, Math.max(60, Number(cs.fontSize) || 96)), yc + 0.05, total, W, H));
    else (Array.isArray(words) ? words : []).slice(0, 160).forEach((w, i, all) => {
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
    if (PRO[st.type]) {   // doc 301
      const t = String(o.text || '').replace(/[\p{Extended_Pictographic}\u{FE0F}\u{200D}\u{1F3FB}-\u{1F3FF}*]/gu, '').replace(/\s+/g, ' ').trim(), at = Number(o.start) || 0, du = Number(o.duration) || 0; let L = null;
      try { L = t ? proLayout(t, st.type, !!st.hook, proF, W, H) : null; } catch (e) { j.warnings.push('pro lettering left out: ' + String(e.message).slice(0, 60)); }
      if (L) { const h = L.h / H, wT = Math.min(0.92, L.w / W), q = { y: (Number(p.y) || 0) + ((Number(p.height) || 0) - h) / 2, h };
        if (!o.fixed) { const g = keepClear.length ? textPlace(q, h * 0.96, at, at + du, keepClear) : null; if (g != null) { q.y = g; j.moved_text = (j.moved_text || 0) + 1; }
          const m = await calmPlace(joined, q, h, wT, at, du, keepClear).catch(() => null); if (process.env.EDITOR_DEBUG_TEXT && m) j.warnings.push('text "' + t + '" ' + JSON.stringify(m)); if (m && m.to != null) { q.y = m.to; j.moved_text = (j.moved_text || 0) + 1; } }
        q.y = Math.max(0.06, Math.min(0.86 - h, q.y));   // never under the app's own buttons
        const br = await brightBehind(joined, { x: (W - L.w) / 2, y: q.y * H, w: L.w, h: L.h }, at, du, W, H).catch(() => 0); if (br > 0.18) j.shaded = (j.shaded || 0) + 1;
        assEv.push(...proEvents(L, q.y * H, W, H, at, at + du, { hook: !!st.hook, color: st.color, bright: br })); continue; } }
    if (!o.fixed && !/^(BEFORE|AFTER)$/.test(String(o.text || '')) && keepClear.length && (c.overlays || []).includes(o)) { const g = textPlace({ y: Number(p.y) || 0, h: Number(p.height) || 0.1 }, Math.max(0.07, (Number(p.height) || 0.1) * 0.8), Number(o.start) || 0, (Number(o.start) || 0) + (Number(o.duration) || 0), keepClear); if (g != null) { p.y = Math.round(g * 1000) / 1000; j.moved_text = (j.moved_text || 0) + 1; } }
    const clean = String(o.text || '').replace(/[\p{Extended_Pictographic}\u{FE0F}\u{200D}\u{1F3FB}-\u{1F3FF}]/gu, '').replace(/[ \t]+/g, ' ').trim();
    if (clean !== String(o.text || '').trim()) j.warnings.push('emoji left out of on-screen text');
    const lines = wrap(clean, maxChars);
    if (!lines.length) continue;
    if (!o.fixed && !/^(BEFORE|AFTER)$/.test(String(o.text || '')) && (c.overlays || []).includes(o) && !st.background && !['box', 'neon'].includes(st.look)) {
      const g = await calmPlace(joined, { y: Number(p.y) || 0, h: Number(p.height) || 0.1 }, Math.max(0.06, lines.length * fs_ * 1.25 / H), Math.min(0.9, Math.max(...lines.map((l) => l.length)) * fs_ * 0.62 / W), Number(o.start) || 0, Number(o.duration) || 0, keepClear).catch(() => null);
      if (process.env.EDITOR_DEBUG_TEXT && g) j.warnings.push('text "' + clean + '" ' + JSON.stringify(g));
      if (g && g.to != null) { p.y = Math.round(g.to * 1000) / 1000; j.moved_text = (j.moved_text || 0) + 1; }
    }
    // 🔤 doc 292: white words on white clothes or a bright sky: looked at in the picture itself; then a soft dark shade goes behind them
    if (st.strokeWidth === 0 && !st.background && !['box', 'neon'].includes(st.look) && lumaOf(st.color) > 150) {
      const lhB = Math.round(fs_ * (Number(st.lineHeight) || 1.2)) * lines.length, wB = Math.min(boxW, Math.max(...lines.map((l) => l.length)) * fs_ * 0.66), xB = Math.round((Number(p.x) || 0) * W + (st.textAlign === 'left' ? 0 : st.textAlign === 'right' ? boxW - wB : (boxW - wB) / 2)), yB = Math.round((Number(p.y) || 0) * H + ((Number(p.height) || 0) * H - lhB) / 2);
      const br = await brightBehind(joined, { x: xB, y: yB, w: wB, h: lhB }, Number(o.start) || 0, Number(o.duration) || 0, W, H).catch(() => 0);
      if (br > 0.18) { j.shaded = (j.shaded || 0) + 1; assEv.push(...textEvent(Object.assign({}, o, { style: Object.assign({}, st, { shade: Math.min(1, 0.35 + br * 0.5) }) }), lines, fs_, W, H, Math.round((Number(p.x) || 0) * W), boxW, 0)); continue; }
    }
    if (TEXT_ANIMS.has(st.animate) || st.look === 'box' || st.look === 'neon') {   // T4 part 2: drawn with libass
      const bgA = st.background ? ffColor(st.background, null) : null;
      assEv.push(...textEvent(o, lines, fs_, W, H, Math.round((Number(p.x) || 0) * W), boxW, st.strokeWidth !== undefined ? Math.max(0, Number(st.strokeWidth) || 0) : (bgA ? 0 : Math.max(3, Math.round(fs_ / 12)))));
      continue;
    }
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
  for (const pt of pointers) assEv.push(...pointerEvents(pt, W, H));
  let assF = null;
  if (assEv.length) { const af = path.join(dir, 'subs.ass'); fs.writeFileSync(af, assFile(W, H, assEv)); assF = `ass=filename=${af}:fontsdir=${path.join(WORK, 'fonts')}`; }
  const vchain = [...matchF, ...gradeFx(c.fx, total, W, H, j.warnings), ...draws, ...(assF ? [assF] : [])];   // T4: the look and beat effects go under the text and logo
  if (oldAudio) { c.music = null; c.voiceover = null; sfx.length = 0; }
  const mix = ['[0:a]anull[a0]'];
  const mixIn = ['[a0]'];
  let idx = 1;
  if (c.music) {
    const m = c.music;
    const mi = idx++, bedf = path.join(dir, 'bed.wav'), late = Math.max(0, Number(m.startAtSeconds) || 0), trim0 = Math.max(0, Number(m.trimStartSeconds) || 0), bt = m.beat || {};
    let bed = null;   // 🎵 doc 292: the music is really heard from start to end
    if (!m.loop) { try { const o = JSON.parse((await run(PYBIN(), ['-I', path.join(__dirname, 'bed.py'), files.get(m.audioUrl).file, bedf, String(trim0), String(round(Math.max(1, total - late), 3)), String(Number(bt.bpm) || 0), bt.drop != null && isFinite(Number(bt.drop)) ? String(round(Number(bt.drop) + trim0 - late, 3)) : 'null', String(round(late, 3))], 120000)).trim().split('\n').pop()); if (!o.ok) throw new Error(o.error); bed = o; (o.said || []).forEach((x) => j.warnings.push('music: ' + x)); }
      catch (e) { j.warnings.push('music level not checked: ' + String(e.message).slice(0, 80)); } }
    if (bed) inputs.push('-i', bedf);
    else {
      if (m.loop) inputs.push('-stream_loop', '-1');
      if (trim0 > 0) inputs.push('-ss', String(trim0));
      inputs.push('-i', files.get(m.audioUrl).file);
    }
    const vol = m.volume !== undefined ? Number(m.volume) : 1;
    const delay = bed && bed.lead > 0 ? 0 : Math.round((Number(m.startAtSeconds) || 0) * 1000);   // doc 299: the song's own calm part already fills the start
    // sound moments (doc 239): the music dips under the real sound (an engine rev, a crowd), with short fades, then comes back
    const ducks = (Array.isArray(m.duck) ? m.duck : []).map((d) => ({ a: Number(d && d.start), b: Number(d && d.end), l: Math.max(0, Math.min(1, Number(d && d.level))), f: Math.max(0.05, Math.min(1, Number(d && d.fade) || 0.2)) }))
      .filter((d) => isFinite(d.a) && isFinite(d.b) && d.b > d.a && d.a >= 0 && d.b <= total + 1 && isFinite(d.l)).slice(0, 12);
    const duckExpr = ducks.map((d) => `(1-${round(1 - d.l, 3)}*clip(min((t-${round(d.a - d.f, 3)})/${d.f},(${round(d.b + d.f, 3)}-t)/${d.f}),0,1))`).join('*');
    mix.push(`[${mi}:a]aresample=48000,aformat=channel_layouts=stereo,volume=${vol}${delay ? `,adelay=${delay}|${delay}` : ''}${duckExpr ? `,volume='${duckExpr}':eval=frame` : ''}[m${mi}]`);
    mixIn.push(`[m${mi}]`);
  }
  if (c.voiceover) {   // 🎤 doc 254: the owner's voice on top, at its second
    const v = c.voiceover, vi = idx++;
    inputs.push('-i', files.get(v.audioUrl).file);
    const vdelay = Math.round((Number(v.startAtSeconds) || 0) * 1000), vvol = v.volume !== undefined ? Number(v.volume) : 1;
    mix.push(`[${vi}:a]aresample=48000,aformat=channel_layouts=stereo,volume=${vvol}${vdelay ? `,adelay=${vdelay}|${vdelay}` : ''}[vo${vi}]`);
    mixIn.push(`[vo${vi}]`);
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
    fc.push(`[0:v]${vchain.length ? vchain.join(',') : 'null'}[vt]`, `[vt][lg]overlay=x='${x}':y='${y}':eval=frame:shortest=1${en},format=yuv420p[v]`);
    logoV = true;
  } else if (vchain.length) fc.push(`[0:v]${vchain.join(',')},format=yuv420p[v]`);
  let oldIdx = -1;
  if (oldAudio) { oldIdx = idx++; inputs.push('-i', oldAudio); const oi = await probe(oldAudio), cut = (oi.duration || total) > total + 0.05; fc.push(`[${oldIdx}:a]${cut ? `atrim=duration=${total},afade=t=out:st=${round(Math.max(0, total - 0.6), 2)}:d=0.6` : 'anull'},apad=whole_dur=${total}[a]`); }
  else fc.push(...mix);
  if (!oldAudio) fc.push(`${mixIn.join('')}${mixIn.length > 1 ? `amix=inputs=${mixIn.length}:duration=first:normalize=0,` : ''}loudnorm=I=-14:TP=-1.5:LRA=11,aresample=48000[a]`);
  const final = path.join(dir, 'final.mp4');
  const finish = (graph) => run('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', ...inputs, '-filter_complex', graph,
    '-map', vchain.length || logoV ? '[v]' : '0:v', '-map', '[a]',
    ...(vchain.length || logoV ? ['-c:v', 'libx264', '-preset', c.quick ? 'veryfast' : 'medium', '-crf', c.quick ? '19' : '20', '-maxrate', '8M', '-bufsize', '16M', '-pix_fmt', 'yuv420p'] : ['-c:v', 'copy']),
    '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-t', String(total), '-movflags', '+faststart', final], 1200000);
  try { await finish(fc.join(';')); }
  catch (e0) { let e = e0;
    if (/NaN/.test(String(e.message))) {   // R5: a very short, silent video: the loudness filter has nothing to measure
      fc[fc.length - 1] = fc[fc.length - 1].replace('loudnorm=I=-14:TP=-1.5:LRA=11,', ''); e = null; await finish(fc.join(';')).catch((x) => { e = x; }); }
    if (!e) { /* done without it */ } else {   // the libass layer failed: finish without it rather than lose the video
    if (!assF) throw e;
    j.warnings.push('animated text, caption looks and pointers left out: ' + String(e.message).slice(0, 100));
    await finish(fc.join(';').split(',' + assF).join('').split(assF + ',').join('').split(assF).join('null'));
    }
  }
  // loudness: one quick correction so every video lands near -14 LUFS (TikTok/Reels level)
  const meas = oldAudio ? null : await measureLufs(final);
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

module.exports = { submit, getJob, _test: { validate, cropPlan, ffColor, wrap, builtinSfx, atempoChain, transitionFx, gradeFx, TDEF, LOOKS, assColor, captionEvents, textEvent, pointerEvents, assFile, SFX } };
