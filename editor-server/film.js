'use strict';
// Editor server - the film the AI Director and the AI editor watch before they plan and cut (doc 284).
// POST /clips/film {shots:[{id, clip, url, from, to}], seconds} -> {ok, film, seconds, bytes, map, sheets, missing}
//   one small MP4 with sound: every moment in order, its name and the second in its clip written in a black bar on top,
//   and picture sheets of the same moments (start, middle, end) for a model that can only look at pictures.
// GET /clips/film/<film>.mp4 -> the file, for the upload to OpenAI. Kept 2 hours. One film at a time.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const clips = require('./clips');

const WORK = process.env.EDITOR_WORK || '/opt/editor/work';
const DIR = path.join(WORK, 'film');
const FONT = '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf';
const W = 416, H = 720, BAR = 48, FPS = 24, MAX_S = 90, MAX_SHOTS = 120;   // 416 x 768 = whole 32-pixel squares, what OpenAI counts
const round = (n, d) => Math.round(n * 10 ** d) / 10 ** d;

function run(cmd, args, timeout) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, maxBuffer: 16 * 1024 * 1024 }, (err, out, errOut) => {
      const tail = String(errOut || '').trim().split('\n').filter(Boolean).slice(-2).join(' | ');
      resolve({ ok: !err, out: String(out || ''), err: tail || (err && err.killed ? 'took too long' : String((err && err.message) || '').split('\n').pop()) });
    });
  });
}
function tidy() {
  try { for (const f of fs.readdirSync(DIR)) { const p = path.join(DIR, f); if (Date.now() - fs.statSync(p).mtimeMs > 2 * 3600 * 1000) fs.rmSync(p, { recursive: true, force: true }); } } catch {}
}
// the longest moments are shortened first, so every moment stays in the film when there is too much footage
function capOf(lens, max) {
  if (lens.reduce((a, b) => a + b, 0) <= max) return Infinity;
  let lo = 0, hi = Math.max(...lens);
  for (let i = 0; i < 40; i++) { const m = (lo + hi) / 2; if (lens.reduce((a, b) => a + Math.min(b, m), 0) > max) hi = m; else lo = m; }
  return lo;
}
async function probe(file) {
  const p = await run('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,color_transfer', '-of', 'json', file], 30000);
  let s = []; try { s = JSON.parse(p.out).streams || []; } catch {}
  const v = s.find((x) => x.codec_type === 'video') || {};
  return { sound: s.some((x) => x.codec_type === 'audio'), hdr: ['arib-std-b67', 'smpte2084'].includes(v.color_transfer) ? v.color_transfer : null };
}

async function one(body) {
  const list = (Array.isArray(body && body.shots) ? body.shots : []).slice(0, MAX_SHOTS)
    .map((s) => ({ id: String((s && s.id) || '').replace(/[^A-Za-z0-9]/g, '').slice(0, 8), clip: Math.max(0, Math.round(Number(s && s.clip) || 0)), url: String((s && s.url) || ''), from: Math.max(0, Number(s && s.from) || 0), to: Number(s && s.to) || 0 }))
    .filter((s) => s.id && clips.okUrl(s.url) && s.to - s.from >= 0.2);
  if (!list.length) return { code: 400, body: { ok: false, error: 'shots: a list of {id, clip, url, from, to}' } };
  // doc 286: the owner's reference video comes first in the same film, shot by shot, so the models compare with their own eyes
  const RF = body.reference && clips.okUrl(body.reference.url) && Array.isArray(body.reference.shots) ? body.reference : null;
  const refs = !RF ? [] : RF.shots.slice(0, 40).map((s, i) => ({ id: 'REF' + (Math.round(Number(s && s.n)) || i + 1), ref: true, label: 'REFERENCE ' + (Math.round(Number(s && s.n)) || i + 1) + '   ' + String((s && s.what) || '').replace(/[^A-Za-z ]/g, '').slice(0, 18), url: String(RF.url), from: Math.max(0, Number(s && s.from) || 0), to: Number(s && s.to) || 0 })).filter((s) => s.to - s.from >= 0.2);
  fs.mkdirSync(DIR, { recursive: true }); tidy();
  const id = crypto.randomBytes(8).toString('hex'), dir = path.join(DIR, id + '.parts'), out = path.join(DIR, id + '.mp4');
  fs.mkdirSync(dir);
  try {
    const max = Math.max(10, Math.min(MAX_S, Number(body.seconds) || MAX_S)), cap = capOf(list.map((s) => s.to - s.from), max), all = refs.concat(list), info = {}, bad = {}, parts = [], map = [];
    let at = 0;
    for (const s of all) {
      if (bad[s.url]) continue;
      if (!info[s.url]) { const c = await clips.fetchClip(s.url); if (!c.ok) { bad[s.url] = c.error; continue; } info[s.url] = Object.assign({ file: c.file }, await probe(c.file)); }
      const f = info[s.url], n = Math.max(5, Math.round(Math.min(s.to - s.from, s.ref ? 6 : cap) * FPS)), L = n / FPS, part = path.join(dir, String(parts.length).padStart(3, '0') + '.mkv'), txt = part + '.txt';
      const T = `(t+${round(s.from, 3)}+0.001)`;
      fs.writeFileSync(txt, s.ref ? s.label : `${s.id}   clip ${s.clip}   %{eif:trunc(${T}):d}.%{eif:trunc(mod(${T}*10,10)):d} s`);
      const vf = [f.hdr ? `zscale=tin=${f.hdr}:min=bt2020nc:pin=bt2020:t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv` : null,
        `fps=${FPS}`, `scale=${W}:${H}:force_original_aspect_ratio=decrease:force_divisible_by=2`, `pad=${W}:${H + BAR}:(ow-iw)/2:${BAR}+(${H}-ih)/2:black`,
        `drawtext=fontfile=${FONT}:textfile=${txt}:fontsize=26:fontcolor=white:x=10:y=${(BAR - 26) / 2}`, 'tpad=stop_mode=clone:stop_duration=2', 'setsar=1,format=yuv420p'].filter(Boolean).join(',');
      const r = await run('ffmpeg', ['-v', 'error', '-y', '-ss', String(round(s.from, 3)), '-i', f.file, ...(f.sound ? [] : ['-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono']),
        '-map', '0:v:0', '-map', f.sound ? '0:a:0' : '1:a:0', '-vf', vf, '-af', `aresample=48000,apad,atrim=0:${round(L, 4)}`, '-frames:v', String(n), '-t', String(round(L, 4)),
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-g', String(FPS), '-c:a', 'pcm_s16le', '-ac', '1', '-ar', '48000', part], 180000);
      if (!r.ok || !fs.existsSync(part)) { bad[s.id] = r.err; continue; }
      parts.push(part); map.push({ id: s.id, ref: s.ref || undefined, clip: s.clip, at: round(at, 2), to: round(at + L, 2), clip_from: round(s.from, 2), clip_to: round(s.from + L, 2), n, f0: Math.round(at * FPS) }); at += L;
    }
    if (!map.some((m) => !m.ref)) return { code: 200, body: { ok: false, error: String(Object.values(bad)[0] || 'no moment could be read').slice(0, 200) } };
    const lst = path.join(dir, 'list.txt'); fs.writeFileSync(lst, parts.map((p) => `file '${p}'`).join('\n'));
    const j = await run('ffmpeg', ['-v', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', lst, '-c:v', 'copy', '-c:a', 'aac', '-b:a', '96k', '-movflags', '+faststart', out], 180000);
    if (!j.ok) return { code: 200, body: { ok: false, error: 'could not join the film: ' + j.err.slice(0, 160) } };
    // sheets: 3 pictures of every moment, 6 in a row (2 moments), 4 rows a sheet; at most 9 sheets (72 moments)
    const sheets = [], pick = map.slice(0, 72).flatMap((m) => [0.12, 0.5, 0.88].map((q) => m.f0 + Math.min(m.n - 1, Math.round(m.n * q))));
    const g = await run('ffmpeg', ['-v', 'error', '-y', '-i', out, '-vf', `select='${pick.map((n) => 'eq(n,' + n + ')').join('+')}',scale=208:384,tile=6x4:color=black`, '-fps_mode', 'passthrough', '-q:v', '4', path.join(dir, 's%02d.jpg')], 120000);
    if (g.ok) for (const f of fs.readdirSync(dir).filter((x) => /^s\d+\.jpg$/.test(x)).sort().slice(0, 9)) sheets.push(fs.readFileSync(path.join(dir, f)).toString('base64'));
    return { code: 200, body: { ok: true, film: id, seconds: round(at, 2), bytes: fs.statSync(out).size, width: W, height: H + BAR, shortened: cap !== Infinity, reference: map.filter((m) => m.ref).length, map: map.map((m) => ({ id: m.id, ref: m.ref, at: m.at, to: m.to, clip: m.clip, clip_from: m.clip_from, clip_to: m.clip_to })), sheets, missing: Object.keys(bad).length } };
  } finally { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} }
}

let chain = Promise.resolve();
function make(body) { const job = chain.then(() => one(body), () => one(body)); chain = job.catch(() => {}); return job; }
function send(id, res) {   // true when the film exists
  const f = path.join(DIR, id + '.mp4'); if (!/^[a-f0-9]{16}$/.test(id) || !fs.existsSync(f)) return false;
  res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': fs.statSync(f).size, 'content-disposition': 'attachment; filename="film.mp4"', 'cache-control': 'no-store' });
  fs.createReadStream(f).on('error', () => res.destroy()).pipe(res); return true;
}
module.exports = { make, send, _test: { capOf } };
