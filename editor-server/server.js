'use strict';
// Editor server — step 1: health check and a test render.
// Listens on 127.0.0.1:8080; Caddy puts HTTPS in front. Every call except /ping needs the
// header  x-editor-key: <the password from the setup script>.
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const render = require('./render');
const music = require('./music');
const voice = require('./voice');   // 🎤 the owner's voice (doc 253)
const clips = require('./clips');
const review = require('./review');
const draft = require('./draft');   // 🔎 ChatGPT looks at its own cut before it is rendered (doc 289)
const film = require('./film');   // 👀 the film ChatGPT watches before it plans and cuts (doc 284)
const copy = require('./copy');   // 📥 reads any camera's clip and makes the small copy Gemini watches (doc 290)
const links = require('./links');   // 🔗 video links: TikTok, Instagram, YouTube from a link, free (doc 260)

const KEY = (process.env.EDITOR_KEY || '').trim();
const KEY_OK = /^[A-Za-z0-9]{24,}$/.test(KEY);
const PORT = Number(process.env.EDITOR_PORT || 8080);
const STATE = process.env.EDITOR_STATE || '/var/lib/editor';
const HOME = process.env.HOME || '/home/editor';
const VENV = process.env.EDITOR_VENV || '/opt/editor/venv';
const REPO = process.env.EDITOR_REPO || '/opt/editor/repo';
const TOOLS = process.env.EDITOR_TOOLS || '/opt/editor/tools';
const WORK = process.env.EDITOR_WORK || '/opt/editor/work';
const FONT = '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf';

function sameKey(given) {
  if (!KEY_OK || typeof given !== 'string' || !given) return false;
  const a = crypto.createHash('sha256').update(given).digest();
  const b = crypto.createHash('sha256').update(KEY).digest();
  return crypto.timingSafeEqual(a, b);
}

function run(cmd, args, timeout = 20000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, maxBuffer: 8 * 1024 * 1024 }, (err, out, errOut) => {
      resolve({ ok: !err, out: String(out || '').trim(), err: String(errOut || (err && err.message) || '').trim() });
    });
  });
}
const firstLine = (s) => String(s || '').split('\n')[0].trim();
function readJson(f) { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } }
function readText(f) { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } }
function listDir(d) { try { return fs.readdirSync(d).filter((n) => !n.startsWith('.')).sort(); } catch { return []; } }

async function checkTools() {
  const [ff, filters, enc, node, py, fw, claude, git] = await Promise.all([
    run('ffmpeg', ['-hide_banner', '-version']),
    run('ffmpeg', ['-hide_banner', '-filters']),
    run('ffmpeg', ['-hide_banner', '-encoders']),
    run('node', ['-v']),
    run(path.join(VENV, 'bin/python'), ['--version']),
    run(path.join(VENV, 'bin/python'), ['-c', 'import faster_whisper,librosa,scenedetect,cv2;print(faster_whisper.__version__)'], 60000),
    run(path.join(HOME, '.local/bin/claude'), ['--version'], 30000),
    run('git', ['-c', 'safe.directory=*', '-C', REPO, 'log', '-1', '--format=%h %cs']),
  ]);
  const need = ['xfade', 'loudnorm', 'drawtext', 'zoompan', 'subtitles', 'zscale'];
  const missingFilters = need.filter((f) => !new RegExp('\\s' + f + '\\s').test(filters.out));
  const skills = listDir(path.join(HOME, '.claude/skills'));
  const beat = fs.existsSync(path.join(TOOLS, 'beat-synced-edit'));
  const model = listDir(path.join(HOME, '.cache/huggingface/hub')).some((n) => /faster-whisper-small/.test(n));
  const tools = {
    ffmpeg: ff.ok ? firstLine(ff.out).replace(/^ffmpeg version\s*/, '').split(' ')[0] : null,
    ffmpeg_missing_filters: missingFilters,
    x264: /libx264/.test(enc.out),
    node: node.ok ? node.out : null,
    python: py.ok ? (py.out || py.err) : null,
    whisper: fw.ok ? fw.out : null,
    speech_model: model,
    claude_code: claude.ok ? firstLine(claude.out) : null,
    beat_synced_edit: beat,
    skills,
    code: git.ok ? git.out : null,
    links: await links.tools().catch(() => null),   // 🔗 doc 260 (not a problem when missing: only the link box needs it)
    links_last_test: links.lastTest(),
  };
  const problems = [];
  if (!tools.ffmpeg) problems.push('FFmpeg missing');
  if (missingFilters.length) problems.push('FFmpeg lacks: ' + missingFilters.join(', '));
  if (!tools.x264) problems.push('FFmpeg lacks libx264');
  if (!/^v22\./.test(tools.node || '')) problems.push('Node 22 missing');
  if (!tools.whisper) problems.push('Python video tools missing');
  if (!tools.speech_model) problems.push('Speech model not downloaded');
  if (!tools.claude_code) problems.push('Claude Code missing');
  if (!beat) problems.push('beat-synced-edit missing');
  if (!skills.some((s) => /ffmpeg/i.test(s))) problems.push('ffmpeg-skill not installed');
  return { tools, problems };
}

function machine() {
  let diskFree = null, diskTotal = null;
  try {
    const s = fs.statfsSync('/');
    diskFree = Math.round((s.bavail * s.bsize) / 1e9);
    diskTotal = Math.round((s.blocks * s.bsize) / 1e9);
  } catch {}
  return {
    cpus: os.cpus().length,
    ram_gb: Math.round(os.totalmem() / 1e9),
    ram_free_gb: Math.round(os.freemem() / 1e9),
    disk_free_gb: diskFree,
    disk_total_gb: diskTotal,
    load: os.loadavg().map((n) => Math.round(n * 100) / 100),
    up_hours: Math.round(os.uptime() / 360) / 10,
  };
}

// 3-second 1080x1920 test: two colour shots, a fade, big text, a punch zoom, loudness to -14 LUFS.
async function testRender() {
  fs.mkdirSync(WORK, { recursive: true });
  const out = path.join(WORK, 'selftest.mp4');
  const t0 = Date.now();
  const vf = [
    '[0:v]scale=1188:2112,zoompan=z=\'min(zoom+0.004,1.12)\':d=1:x=\'iw/2-(iw/zoom/2)\':y=\'ih/2-(ih/zoom/2)\':s=1080x1920:fps=30[a]',
    '[1:v]fps=30,format=yuv420p[b]',
    '[a]format=yuv420p[a2]',
    '[a2][b]xfade=transition=fade:duration=0.4:offset=1.4,drawtext=fontfile=' + FONT +
      ':text=\'EDITOR READY\':fontsize=96:fontcolor=white:borderw=6:bordercolor=black:x=(w-text_w)/2:y=(h-text_h)/2[v]',
  ].join(';');
  const r = await run('ffmpeg', [
    '-hide_banner', '-y',
    '-f', 'lavfi', '-i', 'color=c=0x8a2be2:s=1080x1920:d=1.8:r=30',
    '-f', 'lavfi', '-i', 'color=c=0x111111:s=1080x1920:d=1.6:r=30',
    '-f', 'lavfi', '-i', 'sine=frequency=220:duration=3',
    '-filter_complex', vf, '-map', '[v]', '-map', '2:a',
    '-af', 'loudnorm=I=-14:TP=-1.5:LRA=11',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '160k', '-shortest', '-movflags', '+faststart', out,
  ], 120000);
  const secs = Math.round((Date.now() - t0) / 100) / 10;
  if (!r.ok) return { ok: false, seconds: secs, error: r.err.split('\n').slice(-3).join(' ').slice(0, 300) };
  const p = await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration:stream=width,height,codec_name', '-of', 'json', out]);
  let info = null;
  try { info = JSON.parse(p.out); } catch {}
  const v = info && info.streams ? info.streams.find((s) => s.width) : null;
  return {
    ok: true,
    seconds: secs,
    video: v ? `${v.width}x${v.height} ${v.codec_name}` : null,
    length: info && info.format ? Math.round(Number(info.format.duration) * 10) / 10 : null,
  };
}

let cache = null, cacheAt = 0;
async function health(withTest) {
  const progress = readJson(path.join(STATE, 'progress.json')) || { state: 'unknown' };
  const errors = readText(path.join(STATE, 'errors.txt')).split('\n').map((s) => s.trim()).filter(Boolean);
  if (!cache || Date.now() - cacheAt > 60000 || progress.state !== cache.progressState) {
    cache = { ...(await checkTools()), progressState: progress.state };
    cacheAt = Date.now();
  }
  const installed = progress.state === 'done' || progress.state === 'done_with_errors';
  const test = withTest ? await testRender() : null;
  const problems = [...cache.problems];
  if (test && !test.ok) problems.push('Test video failed: ' + test.error);
  return {
    ok: true,
    ready: installed && problems.length === 0 && (!test || test.ok),
    install: progress,
    install_errors: errors,
    problems: installed ? problems : [],
    tools: cache.tools,
    machine: machine(),
    test,
    time: new Date().toISOString(),
  };
}

function readBody(req, limit = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch { reject(new Error('body is not JSON')); }
    });
    req.on('error', reject);
  });
}

function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (url.pathname === '/ping') {   // n8n: only how far its setup is, nothing secret (doc 265)
      const n = readJson(path.join(process.env.N8N_STATE || '/var/lib/n8n-setup', 'status.json'));
      return send(res, 200, { ok: true, key_set: KEY_OK, n8n: n ? { state: n.state, label: n.label, version: n.version, at: n.at } : null });
    }
    if (!sameKey(req.headers['x-editor-key'])) return send(res, 401, { ok: false, error: KEY_OK ? 'wrong key' : 'server password not set' });
    if (req.method === 'GET' && url.pathname === '/health') return send(res, 200, await health(url.searchParams.get('test') === '1'));
    if (req.method === 'POST' && url.pathname === '/render') {
      const body = await readBody(req).catch((e) => ({ __err: e.message }));
      if (body && body.__err) return send(res, 400, { ok: false, error: body.__err });
      const r = render.submit(body);
      return send(res, r.code, r.body);
    }
    if (req.method === 'POST' && url.pathname === '/music/analyze') {
      const body = await readBody(req).catch((e) => ({ __err: e.message }));
      if (body && body.__err) return send(res, 400, { ok: false, error: body.__err });
      const r = await music.analyze(body);
      return send(res, r.code, r.body);
    }
    if (req.method === 'POST' && url.pathname === '/clips/frames') {
      const body = await readBody(req).catch((e) => ({ __err: e.message }));
      if (body && body.__err) return send(res, 400, { ok: false, error: body.__err });
      const r = await clips.frames(body);
      return send(res, r.code, r.body);
    }
    if (req.method === 'POST' && url.pathname === '/clips/moments') {   // R6 (doc 276): the pictures for "Swap" in the Editor
      const body = await readBody(req).catch((e) => ({ __err: e.message }));
      if (body && body.__err) return send(res, 400, { ok: false, error: body.__err });
      const r = await clips.moments(body);
      return send(res, r.code, r.body);
    }
    if (req.method === 'POST' && url.pathname === '/clips/film') {   // 👀 every moment in one small film with its name on it (doc 284)
      const body = await readBody(req).catch((e) => ({ __err: e.message }));
      if (body && body.__err) return send(res, 400, { ok: false, error: body.__err });
      const r = await film.make(body);
      return send(res, r.code, r.body);
    }
    if (req.method === 'POST' && url.pathname === '/clips/draft') {   // 🔎 the cut as picture sheets, next to the reference (doc 289)
      const body = await readBody(req).catch((e) => ({ __err: e.message }));
      if (body && body.__err) return send(res, 400, { ok: false, error: body.__err });
      const r = await draft.make(body);
      return send(res, r.code, r.body);
    }
    const fm = url.pathname.match(/^\/clips\/film\/([a-f0-9]{16})\.mp4$/);
    if (req.method === 'GET' && fm) { if (!film.send(fm[1], res)) send(res, 404, { ok: false, error: 'no such film (kept 2 hours)' }); return; }
    if (req.method === 'POST' && url.pathname === '/clips/analyze') {
      const body = await readBody(req).catch((e) => ({ __err: e.message }));
      if (body && body.__err) return send(res, 400, { ok: false, error: body.__err });
      const r = await clips.analyze(body);
      return send(res, r.code, r.body);
    }
    if (req.method === 'POST' && (url.pathname === '/clips/copy' || url.pathname === '/clips/send')) {   // 📥 doc 290
      const body = await readBody(req).catch((e) => ({ __err: e.message }));
      if (body && body.__err) return send(res, 400, { ok: false, error: body.__err });
      const r = await (url.pathname === '/clips/copy' ? copy.make(body) : copy.send(body));
      return send(res, r.code, r.body);
    }
    if (req.method === 'POST' && url.pathname === '/review/copy') {   // a small copy of a finished edit for the self-review (doc 238)
      const body = await readBody(req).catch((e) => ({ __err: e.message }));
      if (body && body.__err) return send(res, 400, { ok: false, error: body.__err });
      const r = await review.copy(body);
      return send(res, r.code, r.body);
    }
    if (req.method === 'POST' && url.pathname === '/links/test') {   // 🔗 the self-test: one public video per platform, downloaded and deleted (doc 260)
      const body = await readBody(req).catch((e) => ({ __err: e.message }));
      if (body && body.__err) return send(res, 400, { ok: false, error: body.__err });
      const r = await links.test(body);
      return send(res, r.code, r.body);
    }
    if (req.method === 'POST' && url.pathname === '/links/fetch') {   // 🔗 a reference video from a link, into the private storage (doc 262)
      const body = await readBody(req).catch((e) => ({ __err: e.message }));
      if (body && body.__err) return send(res, 400, { ok: false, error: body.__err });
      const r = await links.fetchToStorage(body);
      return send(res, r.code, r.body);
    }
    if (req.method === 'POST' && url.pathname === '/voice/prepare') {   // 🎤 the owner's recording → a clean MP3 for ElevenLabs (doc 253)
      const body = await readBody(req).catch((e) => ({ __err: e.message }));
      if (body && body.__err) return send(res, 400, { ok: false, error: body.__err });
      const r = await voice.prepare(body);
      return send(res, r.code, r.body);
    }
    const m = url.pathname.match(/^\/render\/([A-Za-z0-9_-]{6,80})$/);
    if (req.method === 'GET' && m) {
      const j = render.getJob(m[1]);
      return j ? send(res, 200, j) : send(res, 404, { ok: false, error: 'no such job' });
    }
    return send(res, 404, { ok: false, error: 'not found' });
  } catch (e) {
    return send(res, 500, { ok: false, error: String(e && e.message || e).slice(0, 300) });
  }
});
links.startUpdates();
server.listen(PORT, process.env.EDITOR_BIND || '127.0.0.1', () => console.log('editor server on ' + PORT + (KEY_OK ? '' : ' (NO PASSWORD SET)')));
