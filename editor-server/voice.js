'use strict';
// Editor server - 🎤 the owner's voice (doc 253): one recording from the owner's dashboard (any phone format: webm, m4a, mp3, wav, ogg)
// → a clean MP3 for ElevenLabs' voice copy: mono 44.1 kHz, 192 kbps (their advice), low rumble cut, even loudness,
// long silences shortened, at most 3 minutes (more does not help the copy). Nothing is kept on the server.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');

const WORK = process.env.EDITOR_WORK || '/opt/editor/work';
const DIR = path.join(WORK, 'voice');

function run(cmd, args, timeout) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, maxBuffer: 8 * 1024 * 1024 }, (err, out, errOut) => {
      const tail = String(errOut || '').trim().split('\n').filter(Boolean).slice(-2).join(' | ');
      resolve({ ok: !err, out: String(out || ''), err: tail || (err && err.killed ? 'took too long' : String((err && err.message) || '').split('\n').pop()) });
    });
  });
}

async function prepare(body) {
  const url = String((body && body.url) || '');
  const local = process.env.EDITOR_ALLOW_HTTP === '1' && /^http:\/\/(127\.0\.0\.1|localhost)[:/]\S*$/.test(url);   // local tests only
  if ((!/^https:\/\/\S+$/.test(url) && !local) || url.length > 4096) return { code: 400, body: { ok: false, error: 'url must be an https link' } };
  fs.mkdirSync(DIR, { recursive: true });
  const key = crypto.randomBytes(8).toString('hex');
  const src = path.join(DIR, key + '.in'), mp3 = path.join(DIR, key + '.mp3');
  const clean = () => { for (const f of [src, mp3]) { try { fs.unlinkSync(f); } catch {} } };
  try {
    const dl = await run('curl', ['-fsSL', '--retry', '2', '--max-time', '120', '--max-filesize', '27262976', '-o', src, url], 150000);
    if (!dl.ok) return { code: 200, body: { ok: false, error: 'could not download the recording (' + dl.err.slice(0, 160) + ')' } };
    const conv = await run('ffmpeg', ['-v', 'error', '-y', '-i', src, '-vn', '-ac', '1', '-ar', '44100',
      '-af', 'highpass=f=70,silenceremove=stop_periods=-1:stop_duration=1.2:stop_threshold=-45dB,loudnorm=I=-16:TP=-1.5:LRA=11',
      '-t', '180', '-c:a', 'libmp3lame', '-b:a', '192k', mp3], 180000);
    if (!conv.ok) return { code: 200, body: { ok: false, error: 'the recording could not be read (' + conv.err.slice(0, 160) + ')' } };
    const pr = await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', mp3], 30000);
    const seconds = Math.round((Number(pr.out.trim()) || 0) * 10) / 10;
    if (seconds < 20) return { code: 200, body: { ok: false, seconds, error: 'only ' + seconds + ' s of voice were heard: please record at least 30 seconds of talking' } };
    const b64 = fs.readFileSync(mp3).toString('base64');
    return { code: 200, body: { ok: true, seconds, bytes: Math.round(b64.length * 3 / 4), mp3_b64: b64 } };
  } finally { clean(); }
}

module.exports = { prepare };
