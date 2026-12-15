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

async function one(body) {
  const url = String((body && body.url) || '');
  if (!/^https:\/\/\S+$/.test(url) || url.length > 4096) return { code: 400, body: { ok: false, error: 'url must be an https link' } };
  fs.mkdirSync(DIR, { recursive: true });
  const key = crypto.createHash('sha1').update(url).digest('hex').slice(0, 20);
  const cache = path.join(DIR, key + '.json');
  try { return { code: 200, body: JSON.parse(fs.readFileSync(cache, 'utf8')) }; } catch {}
  const file = path.join(DIR, key + '.video');
  const dl = await run('curl', ['-fsSL', '--retry', '2', '--max-time', '300', '--max-filesize', '1073741824',
    '-A', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36', '-o', file, url], 330000);
  if (!dl.ok) { try { fs.unlinkSync(file); } catch {}
    return { code: 200, body: { ok: false, url, error: 'could not download the clip' + (/403|410|expire/i.test(dl.err) ? ': the link has probably expired' : ' (' + dl.err.slice(0, 120) + ')') } }; }
  const r = await run(path.join(VENV, 'bin/python'), ['-I', SCRIPT, file], 600000);
  try { fs.unlinkSync(file); } catch {}
  let out;
  try { out = JSON.parse(r.out.trim().split('\n').pop()); } catch { out = { ok: false, error: 'could not measure the clip: ' + (r.err || r.out).slice(0, 200) }; }
  out.url = url;
  if (out.ok) { try { fs.writeFileSync(cache, JSON.stringify(out)); } catch {} }
  return { code: 200, body: out };
}

module.exports = { analyze };
