'use strict';
// 🔗 Video links (blueprint S8, doc 260): get a public TikTok, Instagram or YouTube video from its link, free.
// yt-dlp (free, open source) runs here on our own server with curl_cffi, so the request looks like a normal Chrome visit.
// No account, no cookies, no Apify. Only public posts work; private or age-locked posts need a login and are refused.
// Step 1 is the self-test: one public video per platform (plus the owner's own link if given) is downloaded, checked, deleted.
// yt-dlp updates itself once a day here (the sites change often, an old version stops working).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');

const VENV = process.env.EDITOR_VENV || '/opt/editor/venv';
const WORK = process.env.EDITOR_WORK || '/opt/editor/work';
const YTDLP = process.env.EDITOR_YTDLP || path.join(VENV, 'bin/yt-dlp');
const PIP = path.join(VENV, 'bin/pip');
const DIR = path.join(WORK, 'links');
const UPDATE_EVERY = 20 * 3600 * 1000;

// Public videos that stay up for years (the ones yt-dlp's own tests use). The next one is tried when one is gone.
const DEFAULTS = {
  tiktok: ['https://www.tiktok.com/@scout2015/video/6718335390845095173', 'https://www.tiktok.com/@leenabhushan/video/6748451240264420610'],
  instagram: ['https://www.instagram.com/reel/Chunk8-jurw/', 'https://www.instagram.com/p/aye83DjauH/'],
  youtube: ['https://www.youtube.com/shorts/BGQWPY4IigY', 'https://www.youtube.com/watch?v=jNQXAC9IVRw'],
};

function run(cmd, args, timeout = 20000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, maxBuffer: 16 * 1024 * 1024 }, (err, out, errOut) => {
      resolve({ ok: !err, killed: !!(err && err.killed), out: String(out || '').trim(), err: String(errOut || (err && err.message) || '').trim() });
    });
  });
}
function readJson(f) { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } }
function writeJson(f, o) { try { fs.mkdirSync(DIR, { recursive: true }); fs.writeFileSync(f + '.tmp', JSON.stringify(o)); fs.renameSync(f + '.tmp', f); } catch {} }

// Only these sites are allowed (never any other address).
function platformOf(u) {
  let x;
  try { x = new URL(String(u || '').trim()); } catch { return null; }
  if (!/^https?:$/.test(x.protocol) || x.username || x.password || (x.port && x.port !== '443')) return null;
  const h = x.hostname.toLowerCase();
  if (/(^|\.)tiktok\.com$/.test(h)) return 'tiktok';
  if (/(^|\.)instagram\.com$/.test(h)) return 'instagram';
  if (/(^|\.)youtube\.com$/.test(h) || h === 'youtu.be') return 'youtube';
  return null;
}
function cleanUrl(u) {
  const s = String(u || '').trim();
  if (!s || s.length > 500 || /\s/.test(s) || !platformOf(s)) return '';
  return s.replace(/^http:/i, 'https:');
}

// What went wrong, in one word the page turns into plain words
function kindOf(msg) {
  const m = String(msg || '');
  if (/confirm you.?re not a bot|sign in to confirm|not a bot/i.test(m)) return 'bot_check';
  if (/rate.?limit|too many requests|\b429\b/i.test(m)) return 'rate_limit';
  if (/does not pass filter|too long/i.test(m)) return 'too_long';
  if (/not available in your country|geo.?restrict|region/i.test(m)) return 'region';
  if (/private|login|log in|logged.?in|cookies|registered users|restricted video|empty media response|age.?restrict|confirm your age/i.test(m)) return 'login';
  if (/timed? ?out|etimedout|econnreset|unable to connect|network is unreachable/i.test(m)) return 'timeout';
  if (/unsupported url|unable to extract|not found|404|does not exist|removed|unavailable|no video|there is no video/i.test(m)) return 'not_found';
  return 'other';
}
function lastError(s) {
  const lines = String(s || '').split('\n').map((x) => x.trim()).filter(Boolean);
  const e = lines.filter((x) => /^ERROR:/.test(x)).pop() || lines.pop() || '';
  return e.replace(/^ERROR:\s*/, '').replace(/https?:\/\/\S+/g, '').slice(0, 220);
}

async function probe(file) {
  const p = await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration,size:stream=codec_type,codec_name,width,height', '-of', 'json', file], 30000);
  let j = null;
  try { j = JSON.parse(p.out); } catch {}
  if (!j) return null;
  const v = (j.streams || []).find((s) => s.codec_type === 'video');
  const a = (j.streams || []).find((s) => s.codec_type === 'audio');
  return {
    width: v ? v.width : null, height: v ? v.height : null, codec: v ? v.codec_name : null, sound: !!a,
    length: j.format ? Math.round(Number(j.format.duration) * 10) / 10 : null,
    mb: j.format ? Math.round(Number(j.format.size) / 104857.6) / 10 : null,
  };
}

// Download one public video into the work folder. keep=false deletes it after the check (the self-test).
async function fetchOne(url, keep) {
  const t0 = Date.now();
  const tag = 'link-' + Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex');
  fs.mkdirSync(DIR, { recursive: true });
  const r = await run(YTDLP, [
    '--ignore-config', '--no-playlist', '--no-warnings', '--no-progress', '--no-mtime',
    '--use-extractors', 'all,-generic',
    '--match-filter', '!is_live & duration <=? 300',
    '--max-filesize', '300M', '--socket-timeout', '30', '--retries', '2',
    '-S', 'vcodec:h264,res:1920,ext:mp4:m4a', '-f', 'bv*+ba/b', '--merge-output-format', 'mp4',
    '-o', path.join(DIR, tag + '.%(ext)s'),
    '--no-simulate', '--print', 'after_move:%(filepath)s\t%(extractor_key)s\t%(id)s',
    url,
  ], 170000);
  const secs = Math.round((Date.now() - t0) / 100) / 10;
  const files = fs.readdirSync(DIR).filter((n) => n.startsWith(tag));
  const drop = () => { for (const n of files) { try { fs.unlinkSync(path.join(DIR, n)); } catch {} } };
  const line = r.out.split('\n').filter((x) => x.includes('\t')).pop() || '';
  const [file, site, id] = line.split('\t');
  const okFile = file && fs.existsSync(file) && file.startsWith(DIR) ? file : null;
  if (!okFile) {
    drop();
    const msg = r.killed ? 'timed out after 170 s' : (lastError(r.err) || (r.out ? 'does not pass filter (too long or live)' : 'no video came back'));
    return { ok: false, seconds: secs, kind: kindOf(msg), error: msg };
  }
  const info = await probe(okFile);
  if (!info || !info.width || !(info.length > 0.5)) {
    drop();
    return { ok: false, seconds: secs, kind: 'other', error: 'the file that came back is not a playable video' };
  }
  if (!keep) drop();
  return { ok: true, seconds: secs, site: site || null, id: id || null, file: keep ? okFile : null, ...info };
}

let busy = false;
async function testOne(platform, urls) {
  const tries = [];
  for (const u of urls) {
    const r = await fetchOne(u, false);
    tries.push({ url: u, ...r });
    if (r.ok || !['not_found', 'too_long', 'other'].includes(r.kind)) break;   // a refusal (login, robot check, limit) is the answer: no need to try more
  }
  const best = tries.find((t) => t.ok) || tries[tries.length - 1];
  return { platform, ...best, tried: tries.length };
}

async function tools() {
  const [v, imp, deno] = await Promise.all([
    run(YTDLP, ['--version'], 20000),
    run(path.join(VENV, 'bin/python'), ['-c', 'import curl_cffi;print(curl_cffi.__version__)'], 20000),
    run('deno', ['--version'], 10000),
  ]);
  const up = readJson(path.join(DIR, 'updated.json')) || {};
  return {
    yt_dlp: v.ok ? v.out.split('\n')[0] : null,
    chrome_lookalike: imp.ok ? imp.out.split('\n')[0] : null,
    deno: deno.ok ? (deno.out.split('\n')[0] || '').replace(/^deno\s*/, '').split(' ')[0] : null,
    updated_at: up.at || null,
    update_error: up.ok === false ? up.error : null,
  };
}

// POST /links/test {url?} → one public video per platform (and the owner's own link) is downloaded, checked and deleted
async function test(body) {
  if (busy) return { code: 409, body: { ok: false, error: 'busy', msg: 'A link test is already running.' } };
  const own = body && body.url ? cleanUrl(body.url) : '';
  if (body && body.url && !own) return { code: 400, body: { ok: false, error: 'bad_url', msg: 'Only TikTok, Instagram and YouTube links can be tried.' } };
  busy = true;
  try {
    const t = await tools();
    if (!t.yt_dlp) return { code: 200, body: { ok: false, error: 'not_installed', msg: 'The link tool (yt-dlp) is not installed on the server yet.', tools: t } };
    const t0 = Date.now();
    const jobs = Object.keys(DEFAULTS).map((p) => testOne(p, DEFAULTS[p]));
    if (own) jobs.push(testOne('yours', [own]).then((r) => ({ ...r, of: platformOf(own) })));
    const list = await Promise.all(jobs);
    const results = {};
    for (const r of list) results[r.platform] = r;
    const out = { ok: true, at: new Date().toISOString(), seconds: Math.round((Date.now() - t0) / 1000), tools: t, results };
    writeJson(path.join(DIR, 'last_test.json'), out);
    return { code: 200, body: out };
  } finally {
    busy = false;
  }
}

function lastTest() {
  const j = readJson(path.join(DIR, 'last_test.json'));
  if (!j || !j.results) return null;
  const r = {};
  for (const k of Object.keys(j.results)) r[k] = j.results[k].ok ? 'ok' : (j.results[k].kind || 'failed');
  return { at: j.at, results: r };
}

// Keep yt-dlp fresh: once a day, in the background, into our own Python folder (no root needed)
let updating = false;
async function selfUpdate(force) {
  if (updating || process.env.EDITOR_YTDLP) return;   // a test copy of yt-dlp is never updated
  const up = readJson(path.join(DIR, 'updated.json')) || {};
  if (!force && up.ok && up.at && Date.now() - Date.parse(up.at) < UPDATE_EVERY) return;
  if (!fs.existsSync(PIP)) return;
  updating = true;
  try {
    const r = await run(PIP, ['install', '-q', '--disable-pip-version-check', '-U', 'yt-dlp[default,curl-cffi]'], 600000);
    writeJson(path.join(DIR, 'updated.json'), { at: new Date().toISOString(), ok: r.ok, error: r.ok ? null : lastError(r.err) });
  } finally {
    updating = false;
  }
}
function startUpdates() {
  setTimeout(() => selfUpdate(false), 90 * 1000).unref();
  setInterval(() => selfUpdate(false), 3 * 3600 * 1000).unref();
}

module.exports = { test, tools, lastTest, fetchOne, cleanUrl, platformOf, kindOf, startUpdates, selfUpdate, DEFAULTS };
