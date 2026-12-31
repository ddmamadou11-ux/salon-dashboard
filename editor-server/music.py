#!/usr/bin/env python3
"""Editor server - read a music track once: tempo, beats, the drop, an energy curve,
and the best window for a short video (the drop lands about 35% into it, like the
Salon Daba reference edit). Usage: music.py <audio file> [want_seconds]
Prints one JSON object. Nothing is guessed: every number comes from the audio."""
import json
import sys

import numpy as np
import librosa


def main():
    path = sys.argv[1]
    want = float(sys.argv[2]) if len(sys.argv) > 2 else 20.0
    # doc 292: how much of the video plays before and after its big moment, so the drop chosen leaves enough song on both sides
    need_b = float(sys.argv[3]) if len(sys.argv) > 4 else 0.0
    need_a = float(sys.argv[4]) if len(sys.argv) > 4 else 0.0
    y, sr = librosa.load(path, sr=22050, mono=True)
    dur = float(len(y) / sr)
    if dur < 3:
        print(json.dumps({"ok": False, "error": "track shorter than 3 s"}))
        return

    tempo, beat_frames = librosa.beat.beat_track(y=y, sr=sr, units="frames")
    tempo = float(np.atleast_1d(tempo)[0])
    beats = librosa.frames_to_time(beat_frames, sr=sr).tolist()

    hop = 512
    rms = librosa.feature.rms(y=y, hop_length=hop)[0]
    t = librosa.frames_to_time(np.arange(len(rms)), sr=sr, hop_length=hop)
    fps = sr / hop

    # energy per second, 0..1 (lets the brain see builds and calm parts)
    secs = int(np.ceil(dur))
    energy = []
    for s in range(secs):
        seg = rms[(t >= s) & (t < s + 1)]
        energy.append(float(seg.mean()) if len(seg) else 0.0)
    peak = max(energy) or 1.0
    energy = [round(e / peak, 3) for e in energy]

    # the drop: the biggest rise from the 2 s before to the 2 s after, not in the first 3 s
    win = int(2 * fps)
    loud = float(np.percentile(rms, 85)) or 1e-6
    heard = np.where(rms > loud * 0.15)[0]
    song_end = float(t[heard[-1]]) if len(heard) else dur
    cands = []
    for i in range(int(3 * fps), len(rms) - win):
        before = rms[max(0, i - win):i].mean()
        after = rms[i:i + win].mean()
        jump = float((after - before) / (before + 1e-6))
        if jump <= 0:
            continue
        score = jump
        if need_b or need_a:
            at = float(t[i])
            left = min(1.0, (song_end - at) / max(1.0, need_a))   # enough song after it
            seg = rms[i:i + int(max(2.0, min(need_a, song_end - at)) * fps)]
            full = float((seg > loud * 0.35).mean()) if len(seg) else 0.0   # and it stays full
            early = 1.0 if at >= need_b - 0.3 else max(0.3, at / max(0.5, need_b))
            score = min(jump, 1.5) * left ** 3 * full ** 2 * early * min(1.0, float(after) / loud + 0.2)
        cands.append((score, i, jump))
    best_i, best_jump, best_score = None, 0.0, 0.0
    if cands:
        best_score, best_i, best_jump = max(cands)
    drop_at = None
    if best_i is not None and best_jump > 0.25:
        drop_at = float(t[best_i])
        if beats:   # snap to the nearest beat
            drop_at = float(min(beats, key=lambda b: abs(b - drop_at)))

    # best window of `want` seconds: the drop at about 35 %, starting on a beat
    want = max(5.0, min(want, dur))
    if drop_at is not None:
        start = max(0.0, min(drop_at - 0.35 * want, dur - want))
    else:   # no clear drop: the loudest stretch
        best_s, best_e = 0.0, -1.0
        for s in np.arange(0, max(0.01, dur - want), 0.5):
            e = rms[(t >= s) & (t < s + want)].mean()
            if e > best_e:
                best_e, best_s = float(e), float(s)
        start = best_s
    if beats:
        cands = [b for b in beats if b <= start + 0.01]
        if cands:
            start = cands[-1]
    end = min(dur, start + want)

    beat_gap = float(np.median(np.diff(beats))) if len(beats) > 2 else (60.0 / tempo if tempo else None)
    print(json.dumps({
        "ok": True,
        "seconds": round(dur, 2),
        "bpm": round(tempo, 1),
        "beat_gap": round(beat_gap, 3) if beat_gap else None,
        "beats": [round(b, 3) for b in beats],
        "drop_at": round(drop_at, 2) if drop_at is not None else None,
        "drop_strength": round(best_jump, 2),
        "song_end": round(song_end, 2),
        "energy": energy,
        "best": {"start": round(start, 2), "end": round(end, 2),
                 "drop_in_window": round(drop_at - start, 2) if drop_at is not None else None},
    }))


if __name__ == "__main__":
    try:
        main()
    except Exception as e:  # keep the answer readable for n8n
        print(json.dumps({"ok": False, "error": str(e)[:300]}))
