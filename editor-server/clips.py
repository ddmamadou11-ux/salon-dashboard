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


def jumps(path):
    """doc 296: a long video shortened on the phone carries the places where it jumps ahead ("jumps:6.00@25 …", second here @ second in the long video)."""
    try:
        out = subprocess.run(['ffprobe', '-v', 'error', '-show_entries', 'format_tags=comment', '-of', 'json', path], capture_output=True, text=True, timeout=60).stdout
        c = str(((json.loads(out or '{}').get('format') or {}).get('tags') or {}).get('comment') or '')
        return [[float(a), float(b)] for a, b in (x.split('@') for x in c[6:].split())][:200] if c.startswith('jumps:') else []
    except Exception:
        return []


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
    return {'events': events[:30], 'warmth': round(warm, 3), 'look_hint': hint, **shot_map(rgb_frames(path, w, h, fps), fps, events)}


# ---------------------------------------------------------------- R4 (doc 272): copy a reference shot by shot
def rgb_frames(path, w, h, fps=30, sw=48, extra=None):
    sh = max(2, int(round(sw * h / max(w, 1) / 2)) * 2)
    raw = subprocess.run(['ffmpeg', '-v', 'error', '-i', path, '-an', '-vf', f'fps={fps},scale={sw}:{sh}:flags=area', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'],
                         capture_output=True, timeout=600).stdout
    n = len(raw) // (sw * sh * 3)
    return np.frombuffer(raw[:n * sw * sh * 3], dtype=np.uint8).reshape(n, sh, sw, 3).astype(np.float32)


def far(a, b):
    """0 = the same picture, 1 = nothing in common: colour difference and layout difference together"""
    d = float(np.abs(a - b).mean()) / 255.0
    x, y = a.mean(axis=2).ravel(), b.mean(axis=2).ravel()
    x, y = x - x.mean(), y - y.mean()
    c = float((x * y).sum() / (np.sqrt((x * x).sum() * (y * y).sum()) + 1e-6))
    return min(1.0, d * 2.2) * 0.6 + max(0.0, min(1.0, (1 - c))) * 0.4


def layout_change(a, b):
    """how different two pictures are once their brightness is evened out (a blink, a flash or a strobe keeps the same layout)"""
    def norm(x):
        x = x - x.mean()
        return x / (x.std() + 4.0)
    return float(np.abs(norm(a) - norm(b)).mean())


def exact_cuts(rgb, fps=30, debug=None, dark=()):
    """every cut of an edited video, to one frame (the 10-a-second reader above misses quick cuts and rounds them)"""
    n = len(rgb)
    if n < 8:
        return []
    step = np.zeros(n)
    for i in range(1, n):
        step[i] = far(rgb[i - 1], rgb[i])
    found = []
    for i in range(int(0.3 * fps), n - 2):   # a change in the first 0.3 s is a cover picture, not a shot
        lo, hi = max(1, i - 9), min(n, i + 10)
        near = np.concatenate([step[lo:max(lo, i - 1)], step[i + 2:hi]])
        base = float(np.median(near)) if len(near) else 0.0
        if step[i] < max(0.2, 3.2 * base) or step[i] < step[max(1, i - 4):i + 5].max():
            continue
        # before and after must stay different pictures: a flash or a blink comes back to the same one, a quick hand is a small part of it
        a, b = rgb[max(0, i - 5):max(1, i - 1)].mean(axis=0), rgb[min(n - 1, i + 1):min(n, i + 5)].mean(axis=0)
        lay = layout_change(a, b)
        if debug is not None:
            debug.append((round(i / fps, 2), round(float(step[i]), 3), round(base, 3), round(lay, 2)))
        if lay < 0.3 or (lay < 0.6 and any(p - 0.15 <= i / fps <= q + 0.15 for p, q in dark)):   # near a blink the new picture must be clearly another one
            continue
        found.append((i, lay))
    out = []
    for c, lay in found:   # two changes within 0.35 s are one (a blink closing and opening)
        if out and c - out[-1][0] < 0.35 * fps:
            if lay > out[-1][1]:
                out[-1] = (c, lay)
        else:
            out.append((c, lay))
    return [round(c / fps, 3) for c, _ in out if 5 <= c <= n - 4]


def to_lab(rgb):
    """OKLab: L is how light, a/b is the tint; equal steps look equal"""
    x = np.clip(rgb / 255.0, 0, 1)
    x = np.where(x <= 0.04045, x / 12.92, ((x + 0.055) / 1.055) ** 2.4)
    l = np.cbrt(0.4122214708 * x[..., 0] + 0.5363325363 * x[..., 1] + 0.0514459929 * x[..., 2])
    m = np.cbrt(0.2119034982 * x[..., 0] + 0.6806995451 * x[..., 1] + 0.1073969566 * x[..., 2])
    s = np.cbrt(0.0883024619 * x[..., 0] + 0.2817188376 * x[..., 1] + 0.6299787005 * x[..., 2])
    return np.stack([0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s,
                     1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
                     0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s], axis=-1)


def from_lab(lab):
    L, a, b = lab[..., 0], lab[..., 1], lab[..., 2]
    l, m, s = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3, (L - 0.1055613458 * a - 0.0638541728 * b) ** 3, (L - 0.0894841775 * a - 1.2914855480 * b) ** 3
    x = np.stack([4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s, -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
                  -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s], axis=-1)
    x = np.clip(x, 0, 1)
    return np.where(x <= 0.0031308, x * 12.92, 1.055 * np.power(x, 1 / 2.4) - 0.055)


PCT = [2, 10, 25, 50, 75, 90, 98]


def color_stats(px):
    """the light and the tint of a video, not its objects: the tint is read on the near-grey pixels only (walls, road, shadows, white)"""
    lab = to_lab(px.reshape(-1, 3))
    L, a, b = lab[:, 0], lab[:, 1], lab[:, 2]
    C = np.hypot(a, b)
    tint = []
    for lo, hi in ((0.0, 0.42), (0.42, 0.72), (0.72, 1.01)):
        z = (L >= lo) & (L < hi) & (C < 0.055)
        n = int(z.sum())
        tint.append([round(float(np.median(a[z])), 4), round(float(np.median(b[z])), 4), round(n / len(L), 3)] if n > 0.01 * len(L) else [0.0, 0.0, 0.0])
    return {'L': [round(float(v), 4) for v in np.percentile(L, PCT)], 'chroma': round(float(np.percentile(C, 60)), 4), 'tint': tint}


def color_gap(x, y):
    """0 = the same light and tint, 1 = very different"""
    l = float(np.abs(np.array(x['L']) - np.array(y['L'])).mean()) / 0.16
    c = abs(x['chroma'] - y['chroma']) / 0.05
    t, w = 0.0, 0.0
    for p, q in zip(x['tint'], y['tint']):
        k = min(p[2], q[2])
        t += k * float(np.hypot(p[0] - q[0], p[1] - q[1]))
        w += k
    t = (t / w) / 0.03 if w > 0 else 0.0
    return round(min(1.0, 0.45 * min(1, l) + 0.2 * min(1, c) + 0.35 * min(1, t)), 3)


def make_cube(src, ref, path, size=25):
    """a colour table (.cube) that brings our light and tint near the reference: gentle, with limits, and half strength on skin"""
    g = np.linspace(0, 1, size)
    B, G, R = np.meshgrid(g, g, g, indexing='ij')   # .cube order: red changes fastest
    lab = to_lab(np.stack([R, G, B], axis=-1) * 255.0)
    L, a, b = lab[..., 0], lab[..., 1], lab[..., 2]
    # light: a smooth curve through our percentiles, 70 % of the way, never a jump
    xs, ys = [0.0], [0.0]
    for s, r in zip(src['L'], ref['L']):
        d = max(-0.09, min(0.09, (r - s) * 0.7))
        if d < 0:
            d *= max(0.0, min(1.0, (1.0 - s) / 0.12))   # white stays white: a bright sky never turns grey
        x, y = float(s), float(s) + d
        if x - xs[-1] < 0.02:
            continue
        k = (y - ys[-1]) / (x - xs[-1])
        y = ys[-1] + max(0.6, min(1.55, k)) * (x - xs[-1])
        xs.append(x)
        ys.append(y)
    if 1.0 - xs[-1] > 0.02:
        xs.append(1.0)
        ys.append(max(ys[-1], min(1.0, max(0.97, ys[-1]))))
    ys = np.clip(np.array(ys), 0, 1)
    fine = np.interp(np.linspace(0, 1, 257), xs, ys)
    ker = np.ones(25) / 25
    fine = np.convolve(np.pad(fine, 12, mode='edge'), ker, mode='valid')   # no corners in the curve
    fine[0], fine[-1] = min(fine[0], 0.01), max(fine[-1], ys[-1])
    top = np.linspace(0, 1, 257)
    fine = np.where(top > 0.92, np.maximum(fine, fine[235] + (ys[-1] - fine[235]) * (top - top[235]) / (1 - top[235])), fine)
    L2 = np.interp(L, np.linspace(0, 1, 257), np.maximum.accumulate(fine))
    C = np.hypot(a, b)
    hue = np.degrees(np.arctan2(b, a))
    skin = np.exp(-((hue - 55) / 26.0) ** 2) * np.clip((C - 0.02) / 0.03, 0, 1) * np.clip((0.2 - C) / 0.05, 0, 1)
    gain = max(0.82, min(1.22, ref['chroma'] / max(0.01, src['chroma'])))
    gain = 1 + (gain - 1) * 0.6 * (1 - 0.6 * skin)
    # tint: shadows, middle and light each move toward the reference's, less on strong colours and on skin
    cen = [0.25, 0.57, 0.85]
    da, db = [], []
    for s, r in zip(src['tint'], ref['tint']):
        ok = min(s[2], r[2]) > 0
        da.append(max(-0.022, min(0.022, r[0] - s[0])) * 0.8 if ok else None)
        db.append(max(-0.028, min(0.028, r[1] - s[1])) * 0.8 if ok else None)
    known = [i for i in range(3) if da[i] is not None]
    if known:
        sa = np.interp(L, [cen[i] for i in known], [da[i] for i in known])
        sb = np.interp(L, [cen[i] for i in known], [db[i] for i in known])
    else:
        sa = sb = np.zeros_like(L)
    w = np.clip(1 - (C - 0.05) / 0.2, 0.35, 1) * (1 - 0.5 * skin) * np.clip(L / 0.12, 0, 1) * np.clip((1.0 - L) / 0.1, 0, 1)
    out = from_lab(np.stack([L2, a * gain + sa * w, b * gain + sb * w], axis=-1))
    with open(path, 'w') as f:
        f.write(f'LUT_3D_SIZE {size}\n' + '\n'.join('%.5f %.5f %.5f' % tuple(v) for v in out.reshape(-1, 3)) + '\n')


def level_ref(own, whole, k):
    """doc 295: what a well-lit version of this shot looks like: clear middle, deep but open shadows, whites that never burn, half of the colour cast gone. No reference video needed."""
    L = [float(v) for v in own['L']]
    goal = min(0.70, max(0.62, 0.5 * whole['L'][3] + 0.34))           # the shots of one video meet in the middle
    mid = max(-0.07, min(0.085, (goal - L[3]) * 0.75))
    top = max(-0.06, min(0.05, 0.95 - L[6]))                           # a grey white gets clean, a burning one comes down
    low = max(-0.07, min(0.02, 0.15 - L[0])) if L[0] > 0.15 else 0.0
    face = max(0.0, min(0.085, (0.56 - L[2]) * 0.62))                   # where dark and brown skin lives: always opened, never darkened
    hair = max(0.0, min(0.035, (0.36 - L[1]) * 0.3))
    d = [low * 0.55, low * 0.15 + hair, face, max(mid, -0.03) + 0.012, mid * 0.6 + top * 0.35, mid * 0.2 + top * 0.8, top]
    out = [v + x * k / 0.7 for v, x in zip(L, d)]                      # make_cube goes 70 % of the way
    for i in range(1, 7):
        out[i] = max(out[i], out[i - 1] + 0.01)
    return {'L': [min(0.965, v) if i >= 5 else v for i, v in enumerate(out)], 'chroma': own['chroma'] * (1 + 0.3 * k) if own['chroma'] < 0.1 else own['chroma'],
            'tint': [[t[0] * (1 - 0.5 * k), t[1] * (1 - 0.45 * k), t[2]] for t in own['tint']]}


def grade(spec_file):
    """--grade spec.json: {ref, items:[{file, out}]} → one .cube per shot; mostly the whole video's light, partly the shot's own, so shots stay alike"""
    spec = json.load(open(spec_file))
    px = []
    for it in spec['items']:
        P = []
        for f in it['files'][:8]:
            _, w, h = probe(f)
            fr = rgb_frames(f, w, h, fps=3, sw=64)
            if len(fr):
                P.append(fr[:12].reshape(-1, 3))
        px.append(np.concatenate(P) if P else None)
    have = [p for p in px if p is not None]
    if not have:
        return {'ok': False, 'error': 'no picture could be read'}
    allp = np.concatenate([p[np.linspace(0, len(p) - 1, min(len(p), 60000)).astype(int)] for p in have])
    whole = color_stats(allp)
    done = []
    for it, p in zip(spec['items'], px):
        if p is None:
            done.append(False)
            continue
        own = color_stats(p)
        mix = {'L': [0.3 * x + 0.7 * y for x, y in zip(own['L'], whole['L'])], 'chroma': 0.3 * own['chroma'] + 0.7 * whole['chroma'],
               'tint': [[(x[0] + y[0]) / 2, (x[1] + y[1]) / 2, x[2]] if x[2] and y[2] else (x if x[2] else y) for x, y in zip(own['tint'], whole['tint'])]}
        if spec.get('level'):
            make_cube(own, level_ref(own, whole, float(spec['level'])), it['out'])
        else:
            make_cube(mix, spec['ref'], it['out'])
        done.append(True)
    return {'ok': True, 'done': done, 'gap_before': color_gap(whole, spec['ref']) if spec.get('ref') else None}


def light(spec_file):
    """--light spec.json: {dir, scenes:[{file, start, dur, pre, box, at, who}]} → how much each shot's shadows must open.
    A person is compared only with HER OWN well-lit shots in this video, never with somebody else: the light changes, the skin tone does not."""
    spec = json.load(open(spec_file))
    rows = []
    for sc in spec['scenes']:
        _, w, h = probe(sc['file'])
        W2 = 240
        H2 = max(2, int(round(W2 * h / max(w, 1) / 2)) * 2)
        pre = (sc.get('pre') + ',') if sc.get('pre') else ''
        def grab(t, dur, fps):
            raw = subprocess.run(['ffmpeg', '-v', 'error', '-ss', str(max(0, t)), '-t', str(dur), '-i', sc['file'], '-an', '-vf', f'{pre}fps={fps},scale={W2}:{H2}:flags=area', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'],
                                 capture_output=True, timeout=300).stdout
            n = len(raw) // (W2 * H2 * 3)
            return np.frombuffer(raw[:n * W2 * H2 * 3], dtype=np.uint8).reshape(n, H2, W2, 3).astype(np.float32)
        r = {'face': None, 'med': None, 'who': sc.get('who') or ''}
        F = grab(sc['start'], max(0.3, sc['dur']), 4)
        if len(F):
            L = to_lab(F)[..., 0]
            r['med'] = float(np.median(L))
        if sc.get('box'):
            G = grab(sc['start'] + max(0, (sc.get('at') or 0) - 0.1), 0.25, 12)
            if len(G):
                y0, x0, y1, x1 = [v / 1000.0 for v in sc['box']]
                my, mx = (y1 - y0) * 0.15, (x1 - x0) * 0.2
                P = G[:, int((y0 + my) * H2):max(int((y0 + my) * H2) + 2, int((y1 - my) * H2)), int((x0 + mx) * W2):max(int((x0 + mx) * W2) + 2, int((x1 - mx) * W2))].reshape(-1, 3)
                lab = to_lab(P)
                C, hue = np.hypot(lab[:, 1], lab[:, 2]), np.degrees(np.arctan2(lab[:, 2], lab[:, 1]))
                ok = (hue > 15) & (hue < 95) & (C > 0.02)   # skin, not sunglasses, hair light or the wall behind
                Q = lab[ok] if ok.sum() > 12 else lab
                r['face'] = float(np.percentile(Q[:, 0], 60))
        rows.append(r)
    meds = [r['med'] for r in rows if r['med'] is not None]
    usual = float(np.median(meds)) if meds else 0.5
    best = {}
    for r in rows:
        if r['face'] is not None:
            best.setdefault(r['who'], []).append(r['face'])
    out = []
    for i, r in enumerate(rows):
        f, need, goal = r['face'], 0.0, None
        if f is not None and len(best[r['who']]) >= 2:
            goal = float(np.percentile(best[r['who']], 70))
            need = max(0.0, min(0.14, (goal - f) * 0.8))   # most of the way, not all: a shot in the shade stays a shot in the shade
        elif r['med'] is not None:   # nobody to compare with: only help a shot clearly darker than the rest, a little
            need = max(0.0, min(0.08, (usual - r['med'] - 0.05) * 0.6))
        if f is not None and spec.get('level'):   # doc 295: the owner asked for better light: a face in the shade opens a little even when every shot is like that
            need = max(need, min(0.055, (0.5 - f) * 0.5) * float(spec['level']))
        o = {'face': f and round(f, 3), 'goal': goal and round(goal, 3), 'med': r['med'] and round(r['med'], 3), 'need': round(need, 3)}
        if need >= 0.03:
            c = f if f is not None else max(0.2, r['med'] - 0.05)
            path = f"{spec['dir']}/light{i}.cube"
            size = 25
            g = np.linspace(0, 1, size)
            B, G_, R = np.meshgrid(g, g, g, indexing='ij')
            lab = to_lab(np.stack([R, G_, B], axis=-1) * 255.0)
            L = lab[..., 0]
            up = np.where(L < c, np.exp(-((L - c) / 0.26) ** 2), np.exp(-((L - c) / 0.34) ** 2)) * np.clip((L - 0.1) / 0.16, 0, 1) ** 1.5   # black stays black, so nothing looks washed out
            L2 = np.clip(L + need * up, 0, 1)
            k = np.clip(L2 / np.maximum(L, 0.05), 1, 1.35) ** 0.5   # the colours grow with the light, so skin stays rich, never grey
            rgb = from_lab(np.stack([L2, lab[..., 1] * k, lab[..., 2] * k], axis=-1))
            with open(path, 'w') as fh:
                fh.write(f'LUT_3D_SIZE {size}\n' + '\n'.join('%.5f %.5f %.5f' % tuple(v) for v in rgb.reshape(-1, 3)) + '\n')
            o['cube'] = path
            o['mask'] = [round(min(0.9, max(0.2, c + 0.1)) ** 1.0, 3), round(min(1.0, max(0.45, c + 0.36)), 3)]   # full under the first, none above the second (bright sky and white clothes stay)
        out.append(o)
    return {'ok': True, 'scenes': out}


def track(path, start, dur, box, box_at):
    """--track {start, dur, box [ymin,xmin,ymax,xmax] 0-1000, at}: follow that part (a face, a hand, the shoes) through the shot.
    Answers a smooth path of its centre, x and y as c0 + c1*t + c2*t*t (0..1 of the picture), so a close-up stays on it while the person walks."""
    import cv2
    _, w, h = probe(path)
    fps, W2 = 15, 360
    H2 = max(2, int(round(W2 * h / max(w, 1) / 2)) * 2)
    raw = subprocess.run(['ffmpeg', '-v', 'error', '-ss', str(max(0, start)), '-t', str(dur + 0.1), '-i', path, '-an', '-vf', f'fps={fps},scale={W2}:{H2},format=gray', '-f', 'rawvideo', '-'], capture_output=True, timeout=300).stdout
    n = len(raw) // (W2 * H2)
    if n < 4:
        return {'ok': False, 'error': 'too short'}
    F = np.frombuffer(raw[:n * W2 * H2], dtype=np.uint8).reshape(n, H2, W2)
    k0 = max(0, min(n - 1, int(round(box_at * fps))))
    y0, x0, y1, x1 = [v / 1000.0 for v in box]
    half = (max(8.0, (x1 - x0) * W2 / 2), max(8.0, (y1 - y0) * H2 / 2))
    C = {k0: ((x0 + x1) / 2 * W2, (y0 + y1) / 2 * H2)}
    lost = 0
    for way in (1, -1):
        k, c = k0, C[k0]
        while 0 <= k + way < n:
            mask = np.zeros((H2, W2), np.uint8)
            mask[max(0, int(c[1] - half[1])):int(c[1] + half[1]) + 1, max(0, int(c[0] - half[0])):int(c[0] + half[0]) + 1] = 255
            pts = cv2.goodFeaturesToTrack(F[k], 60, 0.01, 3, mask=mask)
            step = None
            if pts is not None and len(pts) >= 5:
                nx, st, _ = cv2.calcOpticalFlowPyrLK(F[k], F[k + way], pts, None, winSize=(21, 21), maxLevel=3)
                bk, st2, _ = cv2.calcOpticalFlowPyrLK(F[k + way], F[k], nx, None, winSize=(21, 21), maxLevel=3)
                good = (st.ravel() == 1) & (st2.ravel() == 1) & (np.abs(bk - pts).reshape(-1, 2).max(axis=1) < 1.5)
                if good.sum() >= 4:
                    step = np.median((nx - pts).reshape(-1, 2)[good], axis=0)
            if step is None:
                lost += 1
                break
            c = (float(c[0] + step[0]), float(c[1] + step[1]))
            k += way
            C[k] = c
    ks = sorted(C)
    t = np.array(ks) / fps
    X, Y = np.array([C[k][0] for k in ks]) / W2, np.array([C[k][1] for k in ks]) / H2
    deg = 2 if len(ks) >= 8 else 1 if len(ks) >= 4 else 0
    px, py = np.polyfit(t, X, deg)[::-1], np.polyfit(t, Y, deg)[::-1]
    pad = lambda v: [round(float(x), 5) for x in v] + [0.0] * (3 - len(v))
    return {'ok': True, 'x': pad(px), 'y': pad(py), 'from': round(float(t[0]), 2), 'to': round(float(t[-1]), 2), 'lost': lost,
            'moved': round(float(max(np.ptp(X), np.ptp(Y))), 3)}


def shot_map(rgb, fps=30, events=()):
    """the exact shots of an edited video, and its light and tint; a flat end card (an app's logo on a plain screen) is marked"""
    n = len(rgb)
    pulses = [(e['at'] - 0.1, e['at'] + e['len'] + 0.1) for e in events if e['kind'] == 'pulse']   # light pulsing on the beat is not a cut
    cuts = [c for c in exact_cuts(rgb, fps, dark=[(e['at'], e['at'] + e['len']) for e in events if e['kind'] == 'dip']) if not any(a <= c <= b for a, b in pulses)]
    marks = [0.0] + cuts + [round(n / fps, 3)]
    shots = []
    for a, b in zip(marks[:-1], marks[1:]):
        m = rgb[int((a + b) / 2 * fps)].reshape(-1, 3)
        flat = float((np.abs(m - np.median(m, axis=0)).max(axis=1) < 14).mean())
        shots.append({'from': a, 'to': b, 'flat': flat > 0.72})
    keep = len(shots)
    while keep > 1 and shots[keep - 1]['flat']:
        keep -= 1
    end = shots[keep - 1]['to']
    body = rgb[:max(1, int(end * fps))]
    return {'shots': [[s['from'], s['to']] for s in shots[:keep]], 'end_card_at': end if keep < len(shots) else None,
            'color': color_stats(body[np.linspace(0, len(body) - 1, min(len(body), 90)).astype(int)])}


def check_edit(path, want):
    """--check {cuts:[s], soft:[s], color:{}}: the finished video, looked at around every cut the plan asked for"""
    dur, w, h = probe(path)
    fps = 30
    rgb = rgb_frames(path, w, h, fps)
    n = len(rgb)
    if n < 10:
        return {'ok': False, 'error': 'the finished video could not be read'}
    b = rgb.reshape(n, -1).mean(axis=1) / 255.0
    sw = 160
    sh = max(2, int(round(sw * h / max(w, 1) / 2)) * 2)
    raw = subprocess.run(['ffmpeg', '-v', 'error', '-i', path, '-an', '-vf', f'fps={fps},scale={sw}:{sh},format=gray', '-f', 'rawvideo', '-'], capture_output=True, timeout=600).stdout
    m = min(n, len(raw) // (sw * sh))
    g = np.frombuffer(raw[:m * sw * sh], dtype=np.uint8).reshape(m, sh, sw).astype(np.float32)
    sharp = np.array([lap(x) for x in g])
    cuts = [float(c) for c in want.get('cuts') or [] if 0 < float(c) < n / fps - 0.05]
    soft = [float(c) for c in want.get('soft') or []]
    issues = []
    marks = [0.0] + cuts + [n / fps]
    for k, (a, z) in enumerate(zip(marks[:-1], marks[1:])):
        i, j = int(round(a * fps)), min(m, int(round(z * fps)))
        if j - i < 6:
            continue
        planned = any(abs(a - s) < 0.12 for s in soft)
        mid = float(np.median(b[i:j]))
        dark = [x for x in range(i, min(i + 6, j)) if b[x] < 0.03 or b[x] < 0.35 * mid]
        if mid > 0.1 and dark and not planned:
            issues.append({'kind': 'black', 'shot': k + 1, 'at': round(dark[0] / fps, 2)})
        ref = float(np.median(sharp[i + (j - i) // 3:j]))
        first = float(np.median(sharp[i:min(i + 8, j)]))
        if not planned and ref > 25 and first < 0.3 * ref and j - i >= 15:
            issues.append({'kind': 'blurry_start', 'shot': k + 1, 'at': round(a, 2)})
        if k and i >= 2 and i + 2 < n and not planned:
            f = far(rgb[i - 2], rgb[i + 1])
            if f < 0.05:
                issues.append({'kind': 'jump', 'shot': k + 1, 'at': round(a, 2)})
        tail = rgb[max(i, j - 18):min(j, n)]
        if j - i >= 24 and len(tail) >= 15 and max(float(np.abs(tail[x] - tail[x - 1]).mean()) for x in range(1, len(tail))) < 0.02:
            issues.append({'kind': 'frozen', 'shot': k + 1, 'at': round(max(a, z - 0.6), 2)})
    sm = shot_map(rgb, fps)
    out = {'ok': True, 'seconds': round(n / fps, 2), 'shots_found': len(sm['shots']), 'issues': issues[:12]}
    if want.get('color'):
        out['color_gap'] = color_gap(sm['color'], want['color'])
    return out


def main():
    if len(sys.argv) > 2 and sys.argv[1] == '--light':
        print(json.dumps(light(sys.argv[2])))
        return
    if len(sys.argv) > 2 and sys.argv[1] == '--grade':
        print(json.dumps(grade(sys.argv[2])))
        return
    if '--track' in sys.argv:
        q = json.loads(sys.argv[sys.argv.index('--track') + 1])
        print(json.dumps(track(sys.argv[1], float(q['start']), float(q['dur']), q['box'], float(q.get('at') or 0))))
        return
    if '--check' in sys.argv:
        print(json.dumps(check_edit(sys.argv[1], json.loads(sys.argv[sys.argv.index('--check') + 1]))))
        return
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

    jm = jumps(path)   # the exact places win over the ones seen in the picture
    if jm:
        scenes = sorted([t for t in scenes if all(abs(t - j[0]) > 0.4 for j in jm)] + [round(j[0], 2) for j in jm])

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
        'step': step, 'rows': rows, 'scenes': scenes, 'jumps': jm, 'sound_hits': hits[:20], 'dead_start': round(dead, 1),
        'blurry': blurry, 'dark': dark, 'shaky': shaky,
        'best_moves': sorted(r['t'] for r in best),
        **({'effects': effects(path, w, h)} if '--effects' in sys.argv[2:] else {}),
    }))


if __name__ == '__main__':
    main()
