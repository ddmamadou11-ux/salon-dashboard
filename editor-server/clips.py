#!/usr/bin/env python3
"""Editor server - measure one filmed clip so the Brain can cut on real moments, not guesses.
Usage: clips.py <video file>
Prints one JSON object. Every number comes from the file itself:
  per half second: motion (how much the picture changes), camera (how much the camera itself moves),
                   sharp, bright, loud (0..1);
  scenes:          the moments the picture changes completely (a cut inside the clip);
  sound_hits:      sudden loud moments (engine rev, clap, door);
  dead_start:      seconds at the start where nothing happens or the camera is still settling;
  blurry / dark:   stretches to avoid;
  best_moves:      the strongest movement moments (hook candidates)."""
import json
import subprocess
import sys

import numpy as np

FPS = 10          # frames looked at per second
W = 72            # tiny frames are enough to see movement, cuts, blur and light


def probe(path):
    out = subprocess.run(['ffprobe', '-v', 'error', '-select_streams', 'v:0', '-show_entries',
                          'stream=width,height:stream_side_data=rotation:format=duration', '-of', 'json', path],
                         capture_output=True, text=True, timeout=60)
    j = json.loads(out.stdout or '{}')
    st = (j.get('streams') or [{}])[0]
    dur = float((j.get('format') or {}).get('duration') or 0)
    w, h = int(st.get('width') or 0), int(st.get('height') or 0)
    rot = 0
    for sd in st.get('side_data_list') or []:
        if 'rotation' in sd:
            rot = int(sd['rotation'])
    if abs(rot) in (90, 270):
        w, h = h, w
    return dur, w, h


def frames(path, w, h):
    hh = max(2, int(round(W * h / max(w, 1) / 2)) * 2)
    cmd = ['ffmpeg', '-v', 'error', '-i', path, '-an', '-vf', f'fps={FPS},scale={W}:{hh},format=gray',
           '-f', 'rawvideo', '-pix_fmt', 'gray', '-']
    raw = subprocess.run(cmd, capture_output=True, timeout=600).stdout
    n = len(raw) // (W * hh)
    return np.frombuffer(raw[:n * W * hh], dtype=np.uint8).reshape(n, hh, W).astype(np.float32), hh


def audio(path):
    cmd = ['ffmpeg', '-v', 'error', '-i', path, '-vn', '-ac', '1', '-ar', '16000', '-f', 's16le', '-']
    raw = subprocess.run(cmd, capture_output=True, timeout=600).stdout
    return np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0


def shift(a, b):
    """how far the whole picture moved from a to b (phase correlation) = the camera moving"""
    fa, fb = np.fft.fft2(a - a.mean()), np.fft.fft2(b - b.mean())
    r = fa * np.conj(fb)
    r /= np.abs(r) + 1e-6
    c = np.abs(np.fft.ifft2(r))
    y, x = np.unravel_index(np.argmax(c), c.shape)
    if y > a.shape[0] // 2:
        y -= a.shape[0]
    if x > a.shape[1] // 2:
        x -= a.shape[1]
    return float(np.hypot(x, y))


def lap(f):
    """sharpness: variance of the Laplacian"""
    l = -4 * f[1:-1, 1:-1] + f[:-2, 1:-1] + f[2:, 1:-1] + f[1:-1, :-2] + f[1:-1, 2:]
    return float(l.var())


def stretches(flags, step, min_len):
    out, start = [], None
    for i, f in enumerate(list(flags) + [False]):
        if f and start is None:
            start = i
        elif not f and start is not None:
            if (i - start) * step >= min_len:
                out.append([round(start * step, 1), round(i * step, 1)])
            start = None
    return out


def effects(path, w, h):
    """R3 (doc 250): the editing effects of a REFERENCE video, measured at 30 frames a second (Gemini only samples 1 a second):
    blinks / dips to black, white flashes, blur bursts (zoom-blur, whip), brightness pulses on the beat (strobe), warm or cool colour."""
    fps, sw = 30, 48
    sh = max(2, int(round(sw * h / max(w, 1) / 2)) * 2)
    raw = subprocess.run(['ffmpeg', '-v', 'error', '-i', path, '-an', '-vf', f'fps={fps},scale={sw}:{sh}', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'],
                         capture_output=True, timeout=600).stdout
    n = len(raw) // (sw * sh * 3)
    if n < 10:
        return {'events': [], 'look_hint': None}
    rgb = np.frombuffer(raw[:n * sw * sh * 3], dtype=np.uint8).reshape(n, sh, sw, 3).astype(np.float32)
    gray = rgb.mean(axis=3)
    b = gray.reshape(n, -1).mean(axis=1) / 255.0
    s = np.array([lap(g) for g in gray])
    white = (rgb.min(axis=3) > 200).reshape(n, -1).mean(axis=1)
    def med(a, i, r=15):
        return float(np.median(np.concatenate([a[max(0, i - r):max(0, i - 3)], a[i + 4:i + r + 1]]))) if n > 8 else float(np.median(a))
    events = []
    def add(kind, i0, i1, extra=None):
        t0 = round(i0 / fps, 2)
        if events and events[-1]['kind'] == kind and t0 - events[-1]['at'] < 0.35:
            return
        e = {'kind': kind, 'at': t0, 'len': round((i1 - i0 + 1) / fps, 2)}
        if extra:
            e.update(extra)
        events.append(e)
    i = 1
    while i < n - 1:
        m = med(b, i)
        if m > 0.08 and b[i] < 0.5 * m:   # a dip: the picture goes dark for a moment and comes back
            j = i
            while j + 1 < n and b[j + 1] < 0.6 * m and j - i < 30:
                j += 1
            if j - i < 30:
                add('dip', i, j)
            i = j + 1
            continue
        if white[i] > 0.6 and b[i] > min(0.92, m * 1.35):   # a white flash
            j = i
            while j + 1 < n and white[j + 1] > 0.5 and j - i < 12:
                j += 1
            add('flash', i, j)
            i = j + 1
            continue
        ms = med(s, i)
        if ms > 1 and s[i] < 0.3 * ms and b[i] > 0.1:   # a blur burst (zoom-blur, whip): the picture loses its detail for a moment
            j = i
            while j + 1 < n and s[j + 1] < 0.45 * ms and j - i < 20:
                j += 1
            if j - i < 20:
                add('blur', i, j, {'brighter': bool(b[i:j + 1].mean() > m * 1.08)})
            i = j + 1
            continue
        i += 1
    # brightness pulses: 3+ short peaks 0.25-0.9 s apart within 3 s (a strobe on the beat)
    peaks = [k for k in range(2, n - 2) if b[k] > b[k - 1] and b[k] >= b[k + 1] and b[k] > med(b, k, 10) * 1.1 and b[k] - min(b[k - 2], b[k + 2]) > 0.04]
    run_ = []
    for k in peaks:
        if run_ and not (0.25 <= (k - run_[-1]) / fps <= 0.9):
            if len(run_) >= 3:
                add('pulse', run_[0], run_[-1], {'beats': [round(x / fps, 2) for x in run_][:8]})
            run_ = []
        run_.append(k)
    if len(run_) >= 3:
        add('pulse', run_[0], run_[-1], {'beats': [round(x / fps, 2) for x in run_][:8]})
    # short dark pulses close together are a strobe too (exposure pulsing on the beat), not separate blinks
    events.sort(key=lambda e: e['at'])
    out, k = [], 0
    while k < len(events):
        g = [events[k]]
        while k + len(g) < len(events) and events[k + len(g)]['kind'] == 'dip' and g[-1]['kind'] == 'dip' and g[-1]['len'] <= 0.1 \
                and events[k + len(g)]['len'] <= 0.1 and 0.2 <= events[k + len(g)]['at'] - g[-1]['at'] <= 0.9:
            g.append(events[k + len(g)])
        if len(g) >= 3:
            out.append({'kind': 'pulse', 'at': g[0]['at'], 'len': round(g[-1]['at'] - g[0]['at'] + g[-1]['len'], 2), 'beats': [e['at'] for e in g][:8]})
        else:
            out.extend(g)
        k += len(g)
    events = out
    warm = float(((rgb[..., 0] - rgb[..., 2]) / 255.0).mean())
    hint = 'warm' if warm > 0.07 else 'cool' if warm < -0.03 else None
    events.sort(key=lambda e: e['at'])
    return {'events': events[:30], 'warmth': round(warm, 3), 'look_hint': hint}


def main():
    path = sys.argv[1]
    dur, w, h = probe(path)
    F, hh = frames(path, w, h)
    n = len(F)
    if n < 3:
        print(json.dumps({'ok': False, 'error': 'no picture could be read from the clip'}))
        return
    dur = dur or n / FPS
    diff = np.zeros(n)
    cam = np.zeros(n)
    hist_jump = np.zeros(n)
    sharp = np.array([lap(f) for f in F])
    bright = F.reshape(n, -1).mean(axis=1) / 255.0
    hists = [np.histogram(f, bins=32, range=(0, 255))[0] / f.size for f in F]
    for i in range(1, n):
        diff[i] = float(np.abs(F[i] - F[i - 1]).mean()) / 255.0
        cam[i] = shift(F[i - 1], F[i])
        hist_jump[i] = float(np.abs(hists[i] - hists[i - 1]).sum()) / 2.0   # 0 = same light, 1 = all changed

    # a cut inside the clip: the picture AND its light change at once, far more than around it
    scenes = []
    for i in range(1, n):
        near = np.concatenate([diff[max(1, i - 10):i], diff[i + 1:min(n, i + 11)]])
        around = float(np.median(near)) if len(near) else 0.0
        if (hist_jump[i] > 0.15 and diff[i] > max(0.12, 2.0 * around)) or hist_jump[i] > 0.45:
            t = round(i / FPS, 1)
            if not scenes or t - scenes[-1] > 0.5:
                scenes.append(t)

    # per half second
    step = 0.5
    bins = int(np.ceil(dur / step))
    y = audio(path)
    sr = 16000
    rms = []
    for b in range(bins):
        seg = y[int(b * step * sr):int((b + 1) * step * sr)]
        rms.append(float(np.sqrt((seg ** 2).mean())) if len(seg) else 0.0)
    rms = np.array(rms)
    peak = rms.max() if len(rms) and rms.max() > 0 else 1.0
    sharp_ref = np.percentile(sharp, 90) or 1.0
    rows = []
    for b in range(bins):
        a, z = int(b * step * FPS), min(n, int((b + 1) * step * FPS))
        if a >= z:
            a = max(0, z - 1)
        rows.append({
            't': round(b * step, 1),
            'motion': round(min(1.0, float(diff[a:z].mean()) * 8), 2),
            'camera': round(min(1.0, float(cam[a:z].mean()) / 6.0), 2),
            'sharp': round(min(1.0, float(sharp[a:z].mean()) / sharp_ref), 2),
            'bright': round(float(bright[a:z].mean()), 2),
            'loud': round(float(rms[b] / peak), 2),
            'db': round(20 * np.log10(rms[b] + 1e-9), 1),
        })

    # sudden loud moments: a half second far louder than the one before
    hits = [rows[b]['t'] for b in range(1, bins) if rms[b] > 0.02 and rms[b] > 2.2 * max(rms[b - 1], 1e-4)]
    # the camera still settling / nothing happening at the start
    dead = 0.0
    for r in rows:
        if r['motion'] < 0.04 or r['camera'] > 0.8 or r['bright'] < 0.08:
            dead = r['t'] + step
        else:
            break
    blurry = stretches([r['sharp'] < 0.35 for r in rows], step, 1.0)
    dark = stretches([r['bright'] < 0.12 for r in rows], step, 1.0)
    shaky = stretches([r['camera'] > 0.7 for r in rows], step, 1.0)
    usable = [r for r in rows if r['t'] >= dead and r['sharp'] >= 0.35 and r['bright'] >= 0.12 and r['camera'] <= 0.7]
    best = sorted(usable, key=lambda r: r['motion'] + 0.5 * r['loud'], reverse=True)[:5]
    print(json.dumps({
        'ok': True, 'seconds': round(dur, 2), 'width': w, 'height': h,
        'vertical': h >= w, 'has_sound': bool(len(y)) and float(peak) > 0.003,
        'step': step, 'rows': rows, 'scenes': scenes, 'sound_hits': hits[:20], 'dead_start': round(dead, 1),
        'blurry': blurry, 'dark': dark, 'shaky': shaky,
        'best_moves': sorted(r['t'] for r in best),
        **({'effects': effects(path, w, h)} if '--effects' in sys.argv[2:] else {}),
    }))


if __name__ == '__main__':
    main()
