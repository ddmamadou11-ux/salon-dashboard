'use strict';
// Editor server - reads a filmed clip and makes the small copy Gemini watches (doc 290).
// Any camera or phone file FFmpeg can open works (Sony .MP4, iPhone .MOV, HEVC, 10 bit, HDR, PCM sound): nothing goes through vidIQ any more.
// POST /clips/copy {url} -> {ok, copy, bytes, seconds, width, height, codec, brand}   the small MP4 (720 px, 30 fps), kept 2 hours; asking again is instant
// POST /clips/send {copy, to} -> {ok, uri, name, state}   the copy goes to Google's upload address (n8n opens it with its own key; no key is ever here)
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const clips = require('./clips');

const WORK = process.env.EDITOR_WORK || '/opt/editor/work';
const DIR = path.join(WORK, 'copy');
const round = (n, d) => Math.round(n * 10 ** d) / 10 ** d;

function run(cmd, args, timeout) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, maxBuffer: 16 * 1024 * 1024 }, (err, out, errOut) => {
      const tail = String(errOut || '').trim().split('\n').filter(Boolean).slice(-2).join(' | ');
      resolve({ ok: !err, out: String(out || ''), err: tail || (err && err.killed ? 'took too long' : String((err && err.message) || '').split('\n').pop()) });
    });
  });
}
function tidy() { try { for (const f of fs.readdirSync(DIR)) { const p = path.join(DIR, f); if (Date.now() - fs.statSync(p).mtimeMs > 2 * 3600 * 1000) fs.rmSync(p, { force: true }); } } catch {} }
const num = (x) => { const n = Number(x); return isFinite(n) && n > 0 ? n : 0; };

async function one(body) {
  const url = String((body && body.url) || '');
  if (!clips.okUrl(url) || url.length > 4096) return { code: 400, body: { ok: false, error: 'url must be an https link' } };
  fs.mkdirSync(DIR, { recursive: true }); tidy();
  const id = crypto.createHash('sha1').update(url).digest('hex').slice(0, 16), out = path.join(DIR, id + '.mp4'), info = path.join(DIR, id + '.json');
  try { if (fs.statSync(out).size > 500) return { code: 200, body: JSON.parse(fs.readFileSync(info, 'utf8')) }; } catch {}
  fs.mkdirSync(path.join(WORK, 'clips'), { recursive: true });
  const c = await clips.fetchClip(url);
  if (!c.ok) return { code: 200, body: { ok: false, error: c.error } };
  const p = await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration:format_tags=major_brand:stream=codec_type,codec_name,width,height,duration,color_transfer,pix_fmt', '-of', 'json', c.file], 60000);
  let j = {}; try { j = JSON.parse(p.out); } catch {}
  const v = (j.streams || []).find((s) => s.codec_type === 'video' && s.width);
  if (!v) return { code: 200, body: { ok: false, error: 'this file is not a video that can be opened' + (p.err ? ' (' + p.err.replace(/\S*\/\S*/g, '').trim().slice(0, 80) + ')' : '') } };
  const hdr = ['arib-std-b67', 'smpte2084'].includes(v.color_transfer) ? v.color_transfer : null;
  const vf = ["scale='if(gt(iw,ih),-2,min(720,iw))':'if(gt(iw,ih),min(720,ih),-2)'", 'fps=30',
    hdr ? `zscale=tin=${hdr}:min=bt2020nc:pin=bt2020:t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv` : null,
    'scale=trunc(iw/2)*2:trunc(ih/2)*2', 'setsar=1,format=yuv420p'].filter(Boolean).join(',');
  const tmp = out + '.part.mp4';
  const r = await run('ffmpeg', ['-v', 'error', '-y', '-i', c.file, '-map', '0:v:0', '-map', '0:a:0?', '-dn', '-sn', '-vf', vf, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '26',
    '-c:a', 'aac', '-b:a', '96k', '-ac', '1', '-ar', '48000', '-movflags', '+faststart', tmp], 900000);
  if (!r.ok || !fs.existsSync(tmp)) { fs.rmSync(tmp, { force: true }); return { code: 200, body: { ok: false, error: 'this video could not be opened (' + r.err.replace(/\S*\/\S*/g, '').trim().slice(0, 100) + ')' } }; }
  const d = await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', tmp], 30000);
  const secs = [num(v.duration), num(j.format && j.format.duration), num(d.out)].filter(Boolean);
  const res = { ok: true, copy: id, bytes: fs.statSync(tmp).size, seconds: secs.length ? round(Math.min(...secs), 2) : null, width: v.width, height: v.height, codec: v.codec_name + ' ' + (v.pix_fmt || ''), brand: String((j.format && j.format.tags && j.format.tags.major_brand) || '').trim() };
  fs.renameSync(tmp, out); fs.writeFileSync(info, JSON.stringify(res));
  return { code: 200, body: res };
}
let chain = Promise.resolve();
function make(body) { const job = chain.then(() => one(body), () => one(body)); chain = job.catch(() => {}); return job; }

const TO_OK = (u) => /^https:\/\/generativelanguage\.googleapis\.com\/upload\/\S+$/.test(u) || (process.env.EDITOR_ALLOW_HTTP === '1' && /^http:\/\/127\.0\.0\.1:\d+\/upload\/\S+$/.test(u));   // http: local tests only
async function send(body) {
  const id = String((body && body.copy) || ''), to = String((body && body.to) || ''), f = path.join(DIR, id + '.mp4');
  if (!/^[a-f0-9]{16}$/.test(id) || !fs.existsSync(f)) return { code: 200, body: { ok: false, error: String((body && body.error) || 'the small copy is missing').slice(0, 200) } };
  if (!TO_OK(to)) return { code: 200, body: { ok: false, error: 'Google did not open the upload' + (body && body.why ? ': ' + String(body.why).slice(0, 140) : '') } };
  const r = await run('curl', ['-sS', '--max-time', '300', '-X', 'POST', '-H', 'X-Goog-Upload-Offset: 0', '-H', 'X-Goog-Upload-Command: upload, finalize', '-H', 'Content-Type: video/mp4', '--data-binary', '@' + f, to], 310000);
  let j = null; try { j = JSON.parse(r.out); } catch {}
  const g = j && j.file;
  if (!g || !g.uri) return { code: 200, body: { ok: false, error: 'the upload to Google failed (' + String((j && j.error && j.error.message) || r.err || r.out || 'no answer').slice(0, 140) + ')' } };
  return { code: 200, body: { ok: true, uri: g.uri, name: g.name, state: g.state || 'PROCESSING', bytes: fs.statSync(f).size } };
}
module.exports = { make, send };
