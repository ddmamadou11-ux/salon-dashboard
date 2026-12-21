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
  if (/ip address is blocked|blocked from accessing/i.test(m)) return 'ip_blocked';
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

// 🔗 an Instagram share link (instagram.com/share/…) → the reel's real address, the way a phone opens it (doc 261b).
// Python + curl_cffi so the visit looks like Chrome. Every hop must stay on Instagram; a login page's "next" is read, never followed.
const RESOLVE_PY = `
import sys, re
from urllib.parse import urljoin, urlparse, parse_qs, unquote
from curl_cffi import requests
u = sys.argv[1]
extra = [h for h in sys.argv[2].split(',') if h]
def ok_host(x):
    h = (urlparse(x).hostname or '').lower()
    return h == 'instagram.com' or h.endswith('.instagram.com') or h in extra
def real(x):
    p = urlparse(x)
    if re.search(r'/(p|reels?|tv)/[A-Za-z0-9_-]+', p.path): return x
    if '/accounts/login' in p.path:
        n = parse_qs(p.query).get('next', [''])[0]
        if n and re.search(r'/(p|reels?|tv)/[A-Za-z0-9_-]+', unquote(n)): return urljoin('https://www.instagram.com/', unquote(n))
    return None
for i in range(6):
    if not ok_host(u): print('ERR left Instagram'); sys.exit(0)
    r = requests.get(u, impersonate='chrome', allow_redirects=False, timeout=20)
    loc = r.headers.get('location')
    if r.status_code in (301, 302, 303, 307, 308) and loc:
        u = urljoin(u, loc)
        f = real(u)
        if f: print('OK ' + f); sys.exit(0)
        continue
    f = real(u)
    if f: print('OK ' + f); sys.exit(0)
    m = re.search(r'https://www\\.instagram\\.com/(?:[A-Za-z0-9_.]+/)?(?:p|reels?|tv)/[A-Za-z0-9_-]+/?', r.text or '')
    print(('OK ' + m.group(0)) if m else 'ERR the share link did not lead to a reel (HTTP %d)' % r.status_code); sys.exit(0)
print('ERR too many redirects')
`;
const EXTRA_HOSTS = process.env.EDITOR_LINK_TEST_HOSTS || '';   // tests only
async function resolveShare(url) {
  const r = await run(path.join(VENV, 'bin/python'), ['-I', '-c', RESOLVE_PY, url, EXTRA_HOSTS], 60000);
  const line = (r.out.split('\n').pop() || '').trim();
  if (line.startsWith('OK ')) {
    const real = line.slice(3).split('#')[0];
    if (platformOf(real) === 'instagram' || EXTRA_HOSTS) return { ok: true, url: real };
  }
  return { ok: false, error: line.startsWith('ERR ') ? line.slice(4) : ('could not open the share link' + (r.err ? ': ' + lastError(r.err) : '')) };
}
function isShare(url) { try { return platformOf(url) === 'instagram' && /^\/share\//.test(new URL(url).pathname); } catch { return false; } }

// yt-dlp: the normal way
async function viaYtdlp(url, tag, ms) {
  const r = await run(YTDLP, [
    '--ignore-config', '--no-playlist', '--no-warnings', '--no-progress', '--no-mtime',
    '--use-extractors', 'all,-generic',
    '--match-filter', '!is_live & duration <=? 300',
    '--max-filesize', '300M', '--socket-timeout', '30', '--retries', '2',
    '-S', 'vcodec:h264,res:1920,ext:mp4:m4a', '-f', 'bv*+ba/b', '--merge-output-format', 'mp4',
    '-o', path.join(DIR, tag + '.%(ext)s'),
    '--no-simulate', '--print', 'after_move:%(filepath)s\t%(extractor_key)s\t%(id)s\t%(format_id)s\t%(acodec)s',
    url,
  ], ms || 170000);
  const line = r.out.split('\n').filter((x) => x.includes('\t')).pop() || '';
  const [file, site, id, fmt, acodec] = line.split('\t');
  if (file && fs.existsSync(file) && file.startsWith(DIR)) {
    return { ok: true, file, site: site || null, id: id || null, fmt: fmt || null, src_sound: acodec ? !/^(none|NA)$/i.test(acodec) : null, via: 'yt-dlp' };
  }
  const msg = r.killed ? 'timed out after ' + Math.round((ms || 170000) / 1000) + ' s' : (lastError(r.err) || (r.out ? 'does not pass filter (too long or live)' : 'no video came back'));
  return { ok: false, kind: kindOf(msg), error: msg };
}

// 🆓 TikTok backup (doc 261b): when TikTok blocks our server, tikwm.com (free, no key, no account) gives the video's address
// and the file comes straight from TikTok's video servers (or tikwm's copy). Only for TikTok links.
const TIKWM = process.env.EDITOR_TIKWM || 'https://www.tikwm.com';
const MEDIA_OK = (u) => { try { const h = new URL(u).hostname.toLowerCase(); return /(^|\.)(tiktokcdn(-[a-z]+)?\.com|tiktokcdn\.com|tiktokv\.com|tikwm\.com|byteoversea\.com|ibytedtos\.com)$/.test(h) || (EXTRA_HOSTS && EXTRA_HOSTS.split(',').includes(h)); } catch { return false; } };
async function download(u, file, limit, ms) {
  const ac = new AbortController(); const t = setTimeout(() => ac.abort(), ms || 120000);
  try {
    const res = await fetch(u, { signal: ac.signal, redirect: 'follow', headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36', referer: 'https://www.tikwm.com/' } });
    if (!res.ok || !res.body) return 'HTTP ' + res.status;
    if (!MEDIA_OK(res.url || u)) return 'the video address left TikTok';
    const out = fs.createWriteStream(file); let n = 0;
    for await (const c of res.body) { n += c.length; if (n > limit) { out.destroy(); return 'the file is larger than 300 MB'; } if (!out.write(c)) await new Promise((r) => out.once('drain', r)); }
    await new Promise((r, j) => out.end((e) => (e ? j(e) : r())));
    return n > 20000 ? '' : 'the file was empty';
  } catch (e) { return ac.signal.aborted ? 'timed out' : String(e && e.message || e).slice(0, 120); } finally { clearTimeout(t); }
}
async function viaTikwm(url, tag, ms) {
  let j = null;
  const ac = new AbortController(); const t = setTimeout(() => ac.abort(), 30000);
  try {
    const res = await fetch(TIKWM + '/api/?hd=1&url=' + encodeURIComponent(url), { signal: ac.signal, headers: { accept: 'application/json' } });
    j = await res.json();
  } catch (e) { return { ok: false, kind: 'timeout', error: 'tikwm did not answer' }; } finally { clearTimeout(t); }
  if (!j || j.code !== 0 || !j.data) return { ok: false, kind: /limit/i.test(String(j && j.msg)) ? 'rate_limit' : 'not_found', error: 'tikwm: ' + String((j && j.msg) || 'no answer').slice(0, 120) };
  const d = j.data;
  if (!d.play && !d.hdplay && Array.isArray(d.images)) return { ok: false, kind: 'not_found', error: 'this TikTok is a photo slideshow, not a video' };
  if (Number(d.duration) > 300) return { ok: false, kind: 'too_long', error: 'longer than 5 minutes' };
  const abs = (x) => (x ? (/^https?:\/\//.test(x) ? x : TIKWM + (x.startsWith('/') ? '' : '/') + x) : '');
  const id = String(d.id || '').replace(/\D/g, '');
  const tries = [abs(d.hdplay), abs(d.play), id ? TIKWM + '/video/media/hdplay/' + id + '.mp4' : '', id ? TIKWM + '/video/media/play/' + id + '.mp4' : ''].filter((x, i, a) => x && a.indexOf(x) === i);
  const file = path.join(DIR, tag + '.mp4');
  let err = 'no video address';
  for (const u of tries) {
    if (!MEDIA_OK(u)) { err = 'the video address left TikTok'; continue; }
    err = await download(u, file, 300 * 1048576, ms);
    if (!err) return { ok: true, file, site: 'TikTok', id: id || null, fmt: u.includes('hdplay') || u === abs(d.hdplay) ? 'hd' : 'sd', src_sound: null, via: 'tikwm' };
    try { fs.unlinkSync(file); } catch {}
  }
  return { ok: false, kind: 'other', error: 'tikwm: ' + err };
}

// Download one public video into the work folder. keep=false deletes it after the check (the self-test).
// the last link that worked on each site: the self-test tries it first (old test videos can get blocked one by one)
const GOOD = () => readJson(path.join(DIR, 'good.json')) || {};
function rememberGood(url) { const p = platformOf(url); if (!p || isShare(url)) return; const g = GOOD(); g[p] = url; writeJson(path.join(DIR, 'good.json'), g); }

// Download one public video into the work folder. keep=false deletes it after the check (the self-test).
// quick=true (a link pasted in 🎬 New edit, the page is waiting): about 80 s at most in all.
async function fetchOne(url, keep, quick) {
  const t0 = Date.now();
  const tag = 'link-' + Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex');
  fs.mkdirSync(DIR, { recursive: true });
  const secs = () => Math.round((Date.now() - t0) / 100) / 10;
  const drop = () => { for (const n of fs.readdirSync(DIR).filter((x) => x.startsWith(tag))) { try { fs.unlinkSync(path.join(DIR, n)); } catch {} } };
  let real = url, real_url = null;
  if (isShare(url)) {
    const s = await resolveShare(url);
    if (!s.ok) return { ok: false, seconds: secs(), kind: 'share', error: s.error };
    real = real_url = s.url;
  }
  let r = await viaYtdlp(real, tag, quick ? 55000 : 170000);
  if (!r.ok && platformOf(real) === 'tiktok' && r.kind !== 'too_long' && (!quick || Date.now() - t0 < 60000)) {
    drop();
    const b = await viaTikwm(real, tag, quick ? 25000 : 120000);
    r = b.ok ? { ...b, first_error: r.error } : { ok: false, kind: r.kind, error: r.error + ' · backup ' + b.error, backup_kind: b.kind };
  }
  if (!r.ok) { drop(); return { ok: false, seconds: secs(), real_url, ...r }; }
  if (!/\.mp4$/i.test(r.file)) {   // always hand on an MP4 (the reference is read like an uploaded video)
    const mp4 = path.join(DIR, tag + '-x.mp4');
    const m = await run('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-i', r.file, '-c', 'copy', '-movflags', '+faststart', mp4], 120000);
    if (!m.ok) { drop(); return { ok: false, seconds: secs(), real_url, kind: 'other', error: 'the video could not be turned into an MP4' }; }
    try { fs.unlinkSync(r.file); } catch {}
    r.file = mp4;
  }
  const info = await probe(r.file);
  if (!info || !info.width || !(info.length > 0.5)) {
    drop();
    return { ok: false, seconds: secs(), real_url, kind: 'other', error: 'the file that came back is not a playable video' };
  }
  if (info.length > 301) { drop(); return { ok: false, seconds: secs(), real_url, kind: 'too_long', error: 'longer than 5 minutes' }; }
  rememberGood(url);
  if (!keep) drop();
  return { ok: true, seconds: secs(), real_url, bytes: fs.existsSync(r.file) ? fs.statSync(r.file).size : null, site: r.site, id: r.id, via: r.via, fmt: r.fmt, src_sound: r.src_sound, first_error: r.first_error || null, file: keep ? r.file : null, ...info };
}

let busy = false;
async function testOne(platform, urls) {
  const tries = [];
  for (const u of urls) {
    const r = await fetchOne(u, false);
    tries.push({ url: u, ...r });
    if (r.ok || !['not_found', 'too_long', 'other', 'ip_blocked'].includes(r.kind)) break;   // a refusal (login, robot check, limit) is the answer; a blocked or gone video: try the next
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
    const good = GOOD();
    const jobs = Object.keys(DEFAULTS).map((p) => testOne(p, [good[p]].concat(DEFAULTS[p]).filter((x, i, a) => x && a.indexOf(x) === i).slice(0, 3)));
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

// POST /links/fetch {url, put_url} → the reference video from a link, put straight into the private storage (doc 262)
// put_url = a Supabase signed upload link for the raw bucket, made by V2·66. The file is deleted here right after.
let fetching = 0;
async function fetchToStorage(body) {
  const url = cleanUrl(body && body.url), put = String((body && body.put_url) || '');
  if (!url) return { code: 400, body: { ok: false, kind: 'bad_url', error: 'Only TikTok, Instagram and YouTube links can be used.' } };
  const signed = /^https:\/\/[a-z0-9.-]+\/storage\/v1\/object\/upload\/sign\/raw\/[A-Za-z0-9_\/.-]+\?token=\S+$/.test(put)
    || (EXTRA_HOSTS && /^http:\/\/127\.0\.0\.1:\d+\/storage\/v1\/object\/upload\/sign\/raw\/\S+\?token=\S+$/.test(put));   // tests only
  if (!signed || put.length > 4096) return { code: 400, body: { ok: false, kind: 'other', error: 'put_url must be a signed upload link' } };
  if (fetching >= 2) return { code: 409, body: { ok: false, kind: 'busy', error: 'Two links are being fetched already. Try again in a minute.' } };
  fetching++;
  try {
    const r = await fetchOne(url, true, true);
    if (!r.ok) return { code: 200, body: r };
    const up = await run('curl', ['-fsS', '--retry', '2', '--max-time', '120', '-X', 'PUT', '-H', 'Content-Type: video/mp4', '-H', 'x-upsert: true', '--data-binary', '@' + r.file, put], 130000);
    try { fs.unlinkSync(r.file); } catch {}
    if (!up.ok) return { code: 200, body: { ok: false, kind: 'other', error: 'saving into the private storage failed: ' + lastError(up.err).slice(0, 120) } };
    const out = { ...r }; delete out.file;
    return { code: 200, body: out };
  } finally {
    fetching--;
  }
}

module.exports = { fetchToStorage, rememberGood, test, tools, lastTest, fetchOne, resolveShare, viaTikwm, isShare, cleanUrl, platformOf, kindOf, startUpdates, selfUpdate, DEFAULTS };
