'use strict';
// Editor server - a small copy of a finished edit for the self-review (doc 238).
// Gemini watches it sent inside the request (about 3-5 MB at 720p): no upload helper, no public link.
// POST /review/copy {url, check?} -> {ok, b64, bytes, seconds, measured}. One video at a time.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');

const WORK = process.env.EDITOR_WORK || '/opt/editor/work';
const DIR = path.join(WORK, 'review');
const MAX_BYTES = 12 * 1024 * 1024;   // the copy sent to Gemini stays well under the request limit

function run(cmd, args, timeout) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, maxBuffer: 8 * 1024 * 1024 }, (err, out, errOut) => {
      const tail = String(errOut || '').trim().split('\n').filter(Boolean).slice(-2).join(' | ');
      resolve({ ok: !err, out: String(out || ''), err: tail || (err && err.killed ? 'took too long' : String((err && err.message) || '').split('\n').pop()) });
    });
  });
}

function tidy() {   // nothing is kept: remove anything left from a crash after 1 hour
  try { for (const f of fs.readdirSync(DIR)) { const p = path.join(DIR, f); if (Date.now() - fs.statSync(p).mtimeMs > 3600 * 1000) fs.unlinkSync(p); } } catch {}
}

async function one(body) {
  const url = String((body && body.url) || '');
  if (!/^https:\/\/\S+$/.test(url) || url.length > 4096) return { code: 400, body: { ok: false, error: 'url must be an https link' } };
  fs.mkdirSync(DIR, { recursive: true }); tidy();
  const id = crypto.randomBytes(8).toString('hex'), src = path.join(DIR, id + '.src'), out = path.join(DIR, id + '.mp4');
  try {
    const dl = await run('curl', ['-fsSL', '--retry', '2', '--max-time', '180', '--max-filesize', '524288000', '-o', src, url], 200000);
    if (!dl.ok) return { code: 200, body: { ok: false, error: 'could not download the finished video (' + dl.err.slice(0, 120) + ')' } };
    // R4 (doc 272): the finished video measured around every planned cut (black frame, blurry start, jump, frozen end) and its colours against the reference
    let measured = null;
    if (body && body.check && typeof body.check === 'object' && Array.isArray(body.check.cuts)) {
      const spec = JSON.stringify({ cuts: body.check.cuts.map(Number).filter(isFinite).slice(0, 60), soft: (Array.isArray(body.check.soft) ? body.check.soft : []).map(Number).filter(isFinite).slice(0, 60), color: body.check.color || null });
      const m = await run(path.join(process.env.EDITOR_VENV || '/opt/editor/venv', 'bin/python'), ['-I', path.join(__dirname, 'clips.py'), src, '--check', spec], 180000);
      try { measured = JSON.parse(m.out.trim().split('\n').pop()); } catch { measured = { ok: false, error: 'could not measure the finished video: ' + String(m.err).slice(0, 120) }; }
    }
    // 720 px wide (sharp enough for Gemini to judge blur, text and framing), 30 fps, mono sound
    let r = await run('ffmpeg', ['-v', 'error', '-y', '-i', src, '-vf', 'scale=720:-2,fps=30', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '26', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '96k', '-ac', '1', '-movflags', '+faststart', out], 180000);
    if (!r.ok) return { code: 200, body: { ok: false, error: 'could not make the review copy (' + r.err.slice(0, 120) + ')' } };
    let size = fs.statSync(out).size;
    if (size > MAX_BYTES) {   // a very long video: 480 px instead
      r = await run('ffmpeg', ['-v', 'error', '-y', '-i', src, '-vf', 'scale=480:-2,fps=24', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '30', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-b:a', '48k', '-ac', '1', '-movflags', '+faststart', out], 180000);
      size = r.ok ? fs.statSync(out).size : Infinity;
      if (size > MAX_BYTES) return { code: 200, body: { ok: false, error: 'the finished video is too long to review' } };
    }
    const p = await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', out], 30000);
    return { code: 200, body: { ok: true, bytes: size, seconds: Math.round(Number(p.out.trim()) * 10) / 10 || null, mime: 'video/mp4', measured, b64: fs.readFileSync(out).toString('base64') } };
  } finally { for (const f of [src, out]) { try { fs.unlinkSync(f); } catch {} } }
}

let chain = Promise.resolve();
function copy(body) { const job = chain.then(() => one(body), () => one(body)); chain = job.catch(() => {}); return job; }
module.exports = { copy };
