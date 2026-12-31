'use strict';
// Editor server - the draft sheets (doc 289): before anything is rendered, ChatGPT looks at its own cut like an editor looks at a contact sheet.
// POST /clips/draft {reference:{url, shots:[{n, from, to, what}]}, versions:[{label, pieces:[{ref, url, start, dur, speed, crop:{amount, part, focus, box_at}, note}]}]}
//   -> {ok, sheets:[{label, first, last, jpg}], missing}. One row per 2 cuts: the reference's shot (when the cut copies one), then the start and the end of our cut, framed as it will be rendered.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const clips = require('./clips');
const { cropPlan } = require('./render')._test;

const WORK = process.env.EDITOR_WORK || '/opt/editor/work';
const FONT = '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf';
const PY = process.env.EDITOR_PY || (fs.existsSync('/opt/editor/venv/bin/python') ? '/opt/editor/venv/bin/python' : 'python3');
const TW = 208, TH = 370, BAR = 30, W = 416, H = 740, PER = 8;   // 6 pictures wide, 4 rows, 2 cuts in a row
const round = (n, d) => Math.round(n * 10 ** d) / 10 ** d, isBox = (b) => Array.isArray(b) && b.length === 4 && b.every((x) => isFinite(Number(x)));
function run(cmd, args, timeout) {
  return new Promise((res) => execFile(cmd, args, { timeout, maxBuffer: 16 * 1024 * 1024 }, (err, out, e2) => res({ ok: !err, out: String(out || ''), err: String(e2 || (err && err.message) || '').trim().split('\n').pop().slice(0, 160) })));
}
async function probe(file) {
  const p = await run('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height,color_transfer:stream_side_data=rotation:format=duration', '-of', 'json', file], 30000);
  let j = {}; try { j = JSON.parse(p.out); } catch {}
  const s = (j.streams || [])[0] || {}, rot = Math.abs(Number(((s.side_data_list || []).find((x) => x.rotation != null) || {}).rotation) || 0) % 180 === 90;
  return { width: rot ? s.height : s.width, height: rot ? s.width : s.height, duration: Number((j.format || {}).duration) || 0, hdr: ['arib-std-b67', 'smpte2084'].includes(s.color_transfer) ? s.color_transfer : null };
}
const HDR = (t) => `zscale=tin=${t}:min=bt2020nc:pin=bt2020:t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,format=yuv420p`;
async function still(file, info, at, filter, text, color, out) {   // one picture with its name on top
  const txt = out + '.txt'; fs.writeFileSync(txt, text);
  const vf = [info.hdr ? HDR(info.hdr) : null, filter, `scale=${TW}:${TH}:force_original_aspect_ratio=decrease`, `pad=${TW}:${TH + BAR}:(ow-iw)/2:${BAR}+(${TH}-ih)/2:black`, `drawtext=fontfile=${FONT}:textfile=${txt}:fontsize=15:fontcolor=${color}:x=5:y=7`].filter(Boolean).join(',');
  return run('ffmpeg', ['-v', 'error', '-y', '-ss', String(round(Math.max(0, at), 3)), '-i', file, '-frames:v', '1', '-vf', vf, '-q:v', '3', out], 60000);
}
async function pool(jobs, n) { let i = 0; await Promise.all(Array.from({ length: n }, async () => { while (i < jobs.length) { const k = i++; try { await jobs[k](); } catch {} } })); }

async function one(body) {
  const VS = (Array.isArray(body && body.versions) ? body.versions : []).slice(0, 3).map((v) => ({ label: String((v && v.label) || '').replace(/[^A-Z]/g, '').slice(0, 1) || 'A', pieces: (Array.isArray(v && v.pieces) ? v.pieces : []).slice(0, 40).filter((p) => p && clips.okUrl(p.url) && Number(p.dur) > 0.1) })).filter((v) => v.pieces.length);
  if (!VS.length) return { code: 400, body: { ok: false, error: 'versions: a list of {label, pieces:[{url, start, dur}]}' } };
  const RF = body.reference && clips.okUrl(body.reference.url) && Array.isArray(body.reference.shots) ? body.reference : null, RS = RF ? Object.fromEntries(RF.shots.map((s) => [Number(s.n), s])) : {};
  const dir = path.join(WORK, 'draft-' + crypto.randomBytes(6).toString('hex')); fs.mkdirSync(dir, { recursive: true });
  try {
    const urls = [...new Set(VS.flatMap((v) => v.pieces.map((p) => p.url)).concat(RF ? [RF.url] : []))], info = {}; let missing = 0, why = '';
    for (const u of urls) { const c = await clips.fetchClip(u); if (c.ok) info[u] = Object.assign({ file: c.file }, await probe(c.file)); else { missing++; why = why || c.error; } }
    const jobs = [];
    VS.forEach((v) => v.pieces.forEach((p, i) => jobs.push(async () => {
      const f = info[p.url], base = path.join(dir, v.label + String(i).padStart(2, '0')); if (!f) return;
      const st = Math.max(0, Number(p.start) || 0), used = Math.max(0.12, Number(p.dur) * (Number(p.speed) || 1)), c = p.crop && typeof p.crop === 'object' ? p.crop : null, r = Number(p.ref) && RS[Number(p.ref)] && info[RF.url] ? RS[Number(p.ref)] : null;
      let follow = null;
      if (c && isBox(c.focus)) { const t = await run(PY, ['-I', path.join(__dirname, 'clips.py'), f.file, '--track', JSON.stringify({ start: st, dur: used, box: c.focus, at: Number(c.box_at) || 0 })], 60000); try { follow = JSON.parse(t.out.trim().split('\n').pop()); } catch { follow = null; } }
      const shots = r ? [['r', null], ['a', Math.min(0.12, used * 0.2)], ['b', used * 0.88]] : [['a', Math.min(0.12, used * 0.2)], ['m', used * 0.5], ['b', used * 0.88]];
      let n = 0;
      for (const [k, t] of shots) { const out = `${base}_${n++}.jpg`;
        if (k === 'r') await still(info[RF.url].file, info[RF.url], (Number(r.from) + Number(r.to)) / 2, `scale=${TW}:${TH}:force_original_aspect_ratio=increase,crop=${TW}:${TH}`, 'REFERENCE ' + Number(p.ref), 'yellow', out);
        else { const cz = c ? cropPlan({ amount: c.amount, part: c.part, focus: c.focus }, f, W, H, follow) : null;
          // the frame follows the part: the crop is a formula of the time, so the picture's time is put back in
          const flt = cz ? cz.filter.replace(/\bclip\(t,/g, `clip(${round(t, 3)},`) : `scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H}`;
          await still(f.file, f, st + t, flt, `${v.label}${i + 1} ${k === 'a' ? 'start' : k === 'm' ? 'middle' : 'end'}  ${String(p.note || '').replace(/[^A-Za-z0-9 .]/g, '').slice(0, 12)}`, 'white', out); } }
    })));
    await pool(jobs, 3);
    const sheets = [], black = path.join(dir, 'black.jpg'); await run('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `color=black:s=${TW}x${TH + BAR}`, '-frames:v', '1', black], 20000);
    for (const v of VS) for (let a = 0; a < v.pieces.length; a += PER) {
      const part = v.pieces.slice(a, a + PER), lst = path.join(dir, `l${v.label}${a}.txt`), out = path.join(dir, `s${v.label}${a}.jpg`), rows = [];
      part.forEach((p, k) => [0, 1, 2].forEach((n) => { const f = path.join(dir, `${v.label}${String(a + k).padStart(2, '0')}_${n}.jpg`); rows.push(fs.existsSync(f) ? f : black); }));
      const high = Math.ceil(rows.length / 6); while (rows.length < high * 6) rows.push(black);
      fs.writeFileSync(lst, rows.map((f) => `file '${f}'\nduration 0.04`).join('\n'));
      const g = await run('ffmpeg', ['-v', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', lst, '-vf', `tile=6x${high}`, '-frames:v', '1', '-q:v', '4', out], 60000);
      if (g.ok && fs.existsSync(out)) sheets.push({ label: v.label, first: a + 1, last: a + part.length, jpg: fs.readFileSync(out).toString('base64') }); else why = why || g.err;
    }
    return { code: 200, body: sheets.length ? { ok: true, sheets, missing } : { ok: false, error: String(why || 'no picture could be made').slice(0, 200) } };
  } finally { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} }
}
let chain = Promise.resolve();
function make(body) { const job = chain.then(() => one(body), () => one(body)); chain = job.catch(() => {}); return job.catch((e) => ({ code: 200, body: { ok: false, error: String(e.message).slice(0, 200) } })); }
module.exports = { make };
