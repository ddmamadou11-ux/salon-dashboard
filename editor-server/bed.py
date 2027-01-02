#!/usr/bin/env python3
"""Editor server - the music under a finished video (doc 292). Cuts the part of the song the video needs and makes sure it is really heard from start to end:
- the song ends before the video: its strongest part comes back, on the beat, with a short crossfade;
- a quiet stretch longer than about half a second is lifted, edges included, to about 5 dB under the loud part; a really silent one is filled with a strong
  part of the same song, on the beat. A short pause before the drop stays.
- the song starts later than the video (its drop comes too early for the big moment): its own first part plays before it, on the beat: never a silent start.
Usage: bed.py <song> <out.wav> <trim> <seconds> [bpm] [drop second in the song] [late: seconds before the song starts]   Prints one JSON line."""
import json
import subprocess
import sys

import numpy as np
import soundfile as sf

SR = 48000
UNDER = 7.0    # dB: how far under the loud part a longer stretch may be
PAUSE = 0.55   # s: a shorter pause (before a drop) stays


def level(m, hop, win):
    c = np.concatenate([[0.0], np.cumsum(m.astype(np.float64) ** 2)])
    n = len(m)
    at = np.arange(0, n, hop)
    lo, hi = np.maximum(0, at - win // 2), np.minimum(n, at + win // 2)
    return 10 * np.log10((c[hi] - c[lo]) / np.maximum(1, hi - lo) + 1e-10)


def main():
    song, out = sys.argv[1], sys.argv[2]
    trim, need = float(sys.argv[3]), float(sys.argv[4])
    bpm = float(sys.argv[5]) if len(sys.argv) > 5 and float(sys.argv[5]) > 0 else 0.0
    drop = float(sys.argv[6]) if len(sys.argv) > 6 and sys.argv[6] not in ("", "null") else None
    late = float(sys.argv[7]) if len(sys.argv) > 7 else 0.0
    raw = subprocess.run(["ffmpeg", "-v", "error", "-i", song, "-vn", "-ac", "2", "-ar", str(SR), "-f", "f32le", "-"], capture_output=True).stdout
    y = np.frombuffer(raw, np.float32).reshape(-1, 2).copy()
    if len(y) < SR * 2:
        raise ValueError("the song is too short")
    hop, said = SR // 10, []
    L = level(y.mean(1), hop, int(SR * 0.4))
    loud = float(np.percentile(L, 80))
    heard = np.where(L > loud - 18)[0]
    end = min(len(y), int((heard[-1] + 1) * hop + SR * 0.3)) if len(heard) else len(y)   # the song's own fade-out does not count
    n, a = int(round(need * SR)), max(0, int(round(trim * SR)))
    a = min(a, max(0, end - SR))
    cut = y[a:min(end, a + n)].copy()
    if len(cut) < n - SR * 0.15:
        gap = 60.0 / bpm if bpm else 0.5
        xf = int(SR * 0.04)
        have = len(cut) / SR
        # the part that comes back: from the drop (or the loudest 4 bars) for a whole number of 4 beats
        bar = gap * 4
        b0 = drop if drop is not None and drop * SR < end - SR * bar else max(0.0, (float(np.argmax(np.convolve(10 ** (L / 10), np.ones(int(bar * 10) + 1), "same")[: max(1, end // hop - int(bar * 10))])) / 10))
        bars = max(1, int((end / SR - b0) / bar))
        part = y[int(b0 * SR):int((b0 + bars * bar) * SR)]
        # leave on a beat of the song
        if bpm:
            t0 = drop if drop is not None else trim
            k = np.floor((trim + have - t0) / gap)
            keep = (t0 + k * gap) - trim
            if 1.0 < keep < have:
                cut = cut[: int(keep * SR)]
        while len(cut) < n and len(part) > xf * 4:
            r = np.linspace(0, 1, xf)[:, None]
            cut = np.concatenate([cut[:-xf], cut[-xf:] * (1 - r) + part[:xf] * r, part[xf:]])
        cut = cut[:n]
        f = min(len(cut), int(SR * 0.6))
        cut[-f:] *= np.linspace(1, 0, f)[:, None] ** 0.5
        said.append("the song was shorter than the video: its best part comes back")
    lead = 0.0
    if late > 0.05:   # ends on the last beat of a bar, so the song goes on from it without a stumble
        bar = 240.0 / bpm if bpm else 2.0
        x0 = int((np.ceil(late / bar - 1e-6) * bar - late) * SR)
        m0 = int(round(late * SR))
        stop = int(drop * SR) if drop is not None and drop * SR > SR * 2 else end
        k = max(1, int((stop / SR) / bar))   # only the part before the drop
        loop = y[: int(k * bar * SR)]
        if x0 + m0 > len(loop):
            loop = np.tile(loop, (int(np.ceil((x0 + m0) / max(1, len(loop)))) + 1, 1))
            x0 = int(round((np.ceil(late / bar - 1e-6) * bar - late) * SR))
        pre = loop[x0:x0 + m0].copy()
        if len(pre) == m0 and m0 > 0:
            f = min(int(SR * 0.05), m0 // 2)
            pre[:f] *= np.linspace(0, 1, f)[:, None]
            g = min(int(SR * 0.02), m0 // 2)
            pre[-g:] *= np.linspace(1, 0.3, g)[:, None]
            cut = np.concatenate([pre, cut])
            lead = late
            said.append("the song started %.1f s late: its calm part plays before it" % late)
    # quiet stretches: every part longer than a short pause, its edges included
    h2 = SR // 20
    l = level(cut.mean(1), h2, int(SR * 0.15))
    ref = float(np.percentile(l, 80))
    low, runs, i = l < ref - UNDER, [], 0
    while i < len(l):
        if not low[i]:
            i += 1
            continue
        k = i
        while k < len(l) and (low[k] or (k + 3 < len(l) and low[k:k + 4].any())):   # a single hit inside it does not end it
            k += 1
        if k - i > PAUSE / 0.05:
            runs.append((i, k))
        i = k
    gain, filled, lifted = np.zeros(len(l)), 0.0, 0.0
    tail = len(l) - 12   # the end fade stays
    for i, k in runs:
        k = min(k, tail) if k >= len(l) - 1 else k
        if k - i < 4:
            continue
        # how loud its beats are, not the space between them
        near = np.array([l[max(i, q - 6):min(k, q + 7)].max() for q in range(i, k)])
        if np.median(near) < ref - UNDER - 24:   # really silent: a strong part of the same song plays there, on the beat
            p0, p1 = i * h2, min(len(cut), k * h2)
            bar, src = 240.0 / bpm if bpm else 2.0, None
            for m in [x for q in range(1, 17) for x in (-q, q)]:
                s0 = p0 + int(m * bar * SR)
                if s0 >= 0 and s0 + p1 - p0 <= len(cut):
                    seg = l[s0 // h2:(s0 + p1 - p0) // h2]
                    if len(seg) and np.percentile(seg, 25) > ref - UNDER:
                        src = cut[s0:s0 + p1 - p0].copy()
                        break
            if src is not None:
                xf = min(int(SR * 0.03), len(src) // 3)
                w = np.ones(len(src))
                w[:xf], w[-xf:] = np.linspace(0, 1, xf), np.linspace(1, 0, xf)
                cut[p0:p1] = cut[p0:p1] * (1 - w[:, None]) + src * w[:, None] * 0.8
                filled += (p1 - p0) / SR
                continue
        gain[i:k] = np.clip(ref - UNDER + 2 - near, 0, 28)
        lifted += (k - i) * 0.05
    if gain.max() > 1.5:
        g = np.interp(np.arange(len(cut)), np.arange(len(l)) * h2, gain)
        cut *= (10 ** (g / 20))[:, None]
        # a loud hit next to the stretch must not jump out
        top = float(np.percentile(np.abs(y), 99.9)) or 1.0
        cut = np.where(np.abs(cut) > top, np.sign(cut) * (top + (1 - np.exp(-(np.abs(cut) - top) / 0.2)) * 0.1), cut)
    if lifted > 0:
        said.append("the song was quiet for %.1f s: lifted" % lifted)
    if filled > 0:
        said.append("the song was silent for %.1f s: a strong part plays there" % filled)
    pk = float(np.abs(cut).max()) or 1.0
    if pk > 0.98:
        cut *= 0.98 / pk
    sf.write(out, cut, SR, subtype="PCM_16")
    print(json.dumps({"ok": True, "seconds": round(len(cut) / SR, 2), "lead": round(lead, 3), "said": said}))


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        print(json.dumps({"ok": False, "error": str(e)[:200]}))
