'use strict';
// Editor server - measure a filmed clip (S4a "Eyes"): cuts inside it, movement, camera shake, sharpness, light,
// loudness every half second, sudden sounds, the dead start. Numbers from the file, so the Brain cuts on real moments.
// The answer is cached per link, so asking again is instant. One clip at a time.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');

const WORK = process.env.EDITOR_WORK || '/opt/editor/work';
const VENV = process.env.EDITOR_VENV || '/opt/editor/venv';
const DIR = path.join(WORK, 'clips');
const SCRIPT = path.join(__dirname, 'clips.py');

function run(cmd, args, timeout) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, maxBuffer: 16 * 1024 * 1024 }, (err, out, errOut) => {
      const tail = String(errOut || '').trim().split('\n').filter(Boolean).slice(-2).join(' | ');
      resolve({ ok: !err, out: String(out || ''), err: tail || (err && err.killed ? 'took too long' : String((err && err.message) || '').split('\n').pop()) });
    });
  });
}

let chain = Promise.resolve();
function analyze(body) {
  const job = chain.then(() => one(body), () => one(body));
  chain = job.catch(() => {});
  return job;
}

function tidy() {   // remove downloaded clips older than 2 hours
  try { for (const f of fs.readdirSync(DIR)) { const p = path.join(DIR, f);
    if (f.endsWith('.kept')) { if (Date.now() - fs.statSync(p).mtimeMs > 24 * 3600 * 1000) fs.unlinkSync(p); continue; }
    if (!f.endsWith('.video')) continue;
    if (Date.now() - fs.statSync(p).mtimeMs > 2 * 3600 * 1000) fs.unlinkSync(p); } } catch {}
}

async function fetchClip(url) {
  const key = crypto.createHash('sha1').update(url).digest('hex').slice(0, 20), file = path.join(DIR, key + '.video');
  if (fs.existsSync(file) && fs.statSync(file).size > 1000) return { ok: true, file };
  const dl = await run('curl', ['-fsSL', '--retry', '2', '--max-time', '300', '--max-filesize', '1073741824',
    '-A', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36', '-o', file, url], 330000);
  if (!dl.ok) { try { fs.unlinkSync(file); } catch {} return { ok: false, error: 'could not download the clip' + (/403|410|expire/i.test(dl.err) ? ': the link has probably expired' : ' (' + dl.err.slice(0, 120) + ')') }; }
  return { ok: true, file };
}

// S4c: small pictures from the clips at given seconds (for Gemini Lyria to see the video it writes music for)
async function frames(body) {
  const list = Array.isArray(body && body.frames) ? body.frames.slice(0, 60) : [];
  const size = [512, 768, 1024].includes(Number(body && body.size)) ? Number(body.size) : 512;   // T3: detail boxes want a bigger picture
  if (!list.length) return { code: 400, body: { ok: false, error: 'frames: a list of {url, t}' } };
  fs.mkdirSync(DIR, { recursive: true }); tidy();
  const out = [];
  for (const f of list) {
    const url = String((f && f.url) || ''), t = Math.max(0, Number(f && f.t) || 0);
    if (!/^https:\/\/\S+$/.test(url)) { out.push({ ok: false, error: 'url must be an https link' }); continue; }
    const c = await fetchClip(url);
    if (!c.ok) { out.push({ ok: false, error: c.error }); continue; }
    const jpg = path.join(DIR, crypto.randomBytes(6).toString('hex') + '.jpg');
    const r = await run('ffmpeg', ['-v', 'error', '-y', '-ss', String(t), '-i', c.file, '-frames:v', '1', '-vf', `scale=${size}:-2`, '-q:v', '5', jpg], 60000);
    try { out.push(r.ok ? { ok: true, t, b64: fs.readFileSync(jpg).toString('base64') } : { ok: false, error: r.err.slice(0, 120) }); } catch (e) { out.push({ ok: false, error: 'no picture' }); }
    try { fs.unlinkSync(jpg); } catch {}
  }
  return { code: 200, body: { ok: out.some((x) => x.ok), frames: out } };
}

async function one(body) {
  const url = String((body && body.url) || '');
  if (!/^https:\/\/\S+$/.test(url) || url.length > 4096) return { code: 400, body: { ok: false, error: 'url must be an https link' } };
  fs.mkdirSync(DIR, { recursive: true });
  const key = crypto.createHash('sha1').update(url).digest('hex').slice(0, 20);
  const fx = body && body.effects === true;   // R3 (doc 250): a reference video is also measured for its editing effects
  const cache = path.join(DIR, key + (fx ? '-fx' : '') + '.json');
  try { return { code: 200, body: JSON.parse(fs.readFileSync(cache, 'utf8')) }; } catch {}
  tidy();
  const c = await fetchClip(url);
  if (!c.ok) return { code: 200, body: { ok: false, url, error: c.error } };
  const file = c.file;
  const r = await run(path.join(VENV, 'bin/python'), ['-I', SCRIPT, file].concat(fx ? ['--effects'] : []), 600000);   // the clip is kept 2 hours: S4c takes pictures from it
  let out;
  try { out = JSON.parse(r.out.trim().split('\n').pop()); } catch { out = { ok: false, error: 'could not measure the clip: ' + (r.err || r.out).slice(0, 200) }; }
  out.url = url;
  if (out.ok) { try { fs.writeFileSync(cache, JSON.stringify(out)); } catch {} }
  return { code: 200, body: out };
}

// R6 (doc 276): a raw clip kept one day under its own address (a signed link changes every time, the file does not), for one-shot changes
const keeping = new Map();
function keep(url) {
  const id = /\/storage\/v1\/object\/sign\//.test(url) ? url.split('?')[0] : url;
  if (keeping.has(id)) return keeping.get(id);
  const p = (async () => { fs.mkdirSync(DIR, { recursive: true }); tidy();
    const file = path.join(DIR, 'k' + crypto.createHash('sha1').update(id).digest('hex').slice(0, 24) + '.kept');
    if (fs.existsSync(file) && fs.statSync(file).size > 1000) { fs.utimesSync(file, new Date(), new Date()); return file; }
    const dl = await run('curl', ['-fsSL', '--retry', '3', '--max-time', '900', '--max-filesize', '1073741824', '-o', file + '.part', url], 930000);
    if (!dl.ok) { try { fs.unlinkSync(file + '.part'); } catch {} throw new Error(/403|400|410|404|expire/i.test(dl.err) ? 'the clip is not in the storage any more' : dl.err.slice(0, 120)); }
    fs.renameSync(file + '.part', file); return file; })();
  keeping.set(id, p); p.then(() => keeping.delete(id), () => keeping.delete(id)); return p;
}
const okUrl = (u) => /^https:\/\/\S+$/.test(String(u || '')) || (process.env.EDITOR_ALLOW_HTTP === '1' && /^http:\/\/127\.0\.0\.1:\S+$/.test(String(u || '')));   // http: local tests only
// one picture with a small still of every moment the camera filmed (6 a row), put into the storage: the page cuts it up to show "Swap"
async function moments(body) {
  const list = (Array.isArray(body && body.moments) ? body.moments : []).slice(0, 72), CW = 144, CH = 256, COLS = 6;
  if (!list.length || !okUrl(body.put_url)) return { code: 400, body: { ok: false, error: 'moments: a list of {id, url, t}, and put_url' } };
  const dir = path.join(DIR, 'm' + crypto.randomBytes(6).toString('hex')); fs.mkdirSync(dir, { recursive: true });
  try {
    const ids = [], bad = {};
    for (const m of list) {
      if (!okUrl(m && m.url) || bad[m.url]) continue;
      let f; try { f = await keep(m.url); } catch (e) { bad[m.url] = String(e.message).slice(0, 100); continue; }
      const jpg = path.join(dir, String(ids.length).padStart(3, '0') + '.jpg');
      const r = await run('ffmpeg', ['-v', 'error', '-y', '-ss', String(Math.max(0, Number(m.t) || 0)), '-i', f, '-frames:v', '1', '-vf', `scale=${CW}:${CH}:force_original_aspect_ratio=increase,crop=${CW}:${CH}`, '-q:v', '3', jpg], 60000);
      if (r.ok && fs.existsSync(jpg)) ids.push(String(m.id).slice(0, 8));
    }
    if (!ids.length) return { code: 200, body: { ok: false, error: Object.values(bad)[0] || 'no picture could be made' } };
    const sheet = path.join(dir, 'sheet.jpg'), rows = Math.ceil(ids.length / COLS);
    const t = await run('ffmpeg', ['-v', 'error', '-y', '-framerate', '1', '-i', path.join(dir, '%03d.jpg'), '-vf', `tile=${COLS}x${rows}`, '-frames:v', '1', '-q:v', '6', sheet], 60000);
    if (!t.ok) return { code: 200, body: { ok: false, error: t.err.slice(0, 160) } };
    const up = await run('curl', ['-fsS', '--retry', '2', '--max-time', '120', '-X', 'PUT', '-H', 'Content-Type: image/jpeg', '-H', 'x-upsert: true', '--data-binary', '@' + sheet, body.put_url], 130000);
    if (!up.ok) return { code: 200, body: { ok: false, error: 'the pictures could not be saved: ' + up.err.slice(0, 120) } };
    return { code: 200, body: { ok: true, ids, cols: COLS, rows, missing: Object.keys(bad).length } };
  } finally { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} }
}

module.exports = { keep, moments, analyze, fetchClip, okUrl, frames: (b) => { const job = chain.then(() => frames(b), () => frames(b)); chain = job.catch(() => {}); return job; } };
