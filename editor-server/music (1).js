'use strict';
// Editor server - read a music track once (tempo, beats, drop, energy, best window).
// Used for the AI tracks we make and for the previews of the week's trending songs.
// The answer is cached per link + length, so asking again is instant.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');

const WORK = process.env.EDITOR_WORK || '/opt/editor/work';
const VENV = process.env.EDITOR_VENV || '/opt/editor/venv';
const DIR = path.join(WORK, 'music');
const SCRIPT = path.join(__dirname, 'music.py');

function run(cmd, args, timeout, env) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, maxBuffer: 8 * 1024 * 1024, env: Object.assign({}, process.env, env || {}) }, (err, out, errOut) => {
      // keep the real reason (last lines of the error output), not the command line
      const tail = String(errOut || '').trim().split('\n').filter(Boolean).slice(-2).join(' | ');
      resolve({ ok: !err, out: String(out || ''), err: tail || (err && err.killed ? 'took too long' : String((err && err.message) || '').split('\n').pop()) });
    });
  });
}

// one track at a time: two readings at once can trip over each other the first time (librosa's compile cache)
let chain = Promise.resolve();
function analyze(body) {
  const job = chain.then(() => analyzeOne(body), () => analyzeOne(body));
  chain = job.catch(() => {});
  return job;
}

async function analyzeOne(body) {
  const url = String((body && body.url) || '');
  if (!/^https:\/\/\S+$/.test(url) || url.length > 4096) return { code: 400, body: { ok: false, error: 'url must be an https link' } };
  const want = Math.max(5, Math.min(120, Number(body.seconds) || 20));
  fs.mkdirSync(DIR, { recursive: true });
  const key = crypto.createHash('sha1').update(url + '|' + want).digest('hex').slice(0, 20);
  const cache = path.join(DIR, key + '.json');
  try { return { code: 200, body: JSON.parse(fs.readFileSync(cache, 'utf8')) }; } catch {}
  const file = path.join(DIR, key + '.audio');
  const dl = await run('curl', ['-fsSL', '--retry', '2', '--max-time', '120', '--max-filesize', '52428800',
    '-A', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36', '-o', file, url], 150000);
  if (!dl.ok) return { code: 200, body: { ok: false, error: 'could not download the track (' + dl.err.slice(0, 160) + ')' + (/expire|403|410/i.test(dl.err) ? ': the link has probably expired' : '') } };
  const env = { NUMBA_CACHE_DIR: path.join(WORK, 'numba-cache') };
  let r = await run(path.join(VENV, 'bin/python'), [SCRIPT, file, String(want)], 240000, env);
  if (!r.ok) r = await run(path.join(VENV, 'bin/python'), [SCRIPT, file, String(want)], 240000, env);   // one retry
  try { fs.unlinkSync(file); } catch {}
  let out;
  try { out = JSON.parse(r.out.trim().split('\n').pop()); } catch { out = { ok: false, error: 'could not read the track: ' + (r.err || r.out).slice(0, 200) }; }
  out.url = url;
  if (out.ok) { try { fs.writeFileSync(cache, JSON.stringify(out)); } catch {} }
  return { code: 200, body: out };
}

module.exports = { analyze };
