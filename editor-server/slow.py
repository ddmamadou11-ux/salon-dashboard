#!/usr/bin/env python3
"""Editor server - real slow motion (doc 292). Draws the pictures between two frames by following the movement (optical flow),
so a slowed shot is smooth and nobody is seen twice. Where the movement cannot be followed, one clean frame is used, never a mix.
Usage: slow.py <in> <out> <times>   (times = 2: one new picture between every two)  Prints one JSON line."""
import json
import subprocess
import sys

import cv2
import numpy as np

DIS = cv2.DISOpticalFlow_create(cv2.DISOPTICAL_FLOW_PRESET_MEDIUM)
DIS.setUseSpatialPropagation(True)


def flows(a, b, scale):
    s = lambda x: cv2.cvtColor(cv2.resize(x, None, fx=scale, fy=scale, interpolation=cv2.INTER_AREA), cv2.COLOR_BGR2GRAY)
    h, w = a.shape[:2]
    p, q = s(a), s(b)
    up = lambda f: cv2.resize(f, (w, h), interpolation=cv2.INTER_LINEAR) / scale
    return up(DIS.calc(p, q, None)), up(DIS.calc(q, p, None))


def between(a, b, f, g, t, X, Y):
    fa = -(1 - t) * t * f + t * t * g
    fb = (1 - t) ** 2 * f - t * (1 - t) * g
    P = cv2.remap(a, X + fa[..., 0], Y + fa[..., 1], cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE).astype(np.float32)
    Q = cv2.remap(b, X + fb[..., 0], Y + fb[..., 1], cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE).astype(np.float32)
    d = cv2.GaussianBlur(np.abs(P - Q).max(2), (0, 0), 4)
    if d.mean() > 30:   # another shot, a flash: nothing to follow
        return a if t < 0.5 else b
    k = np.clip((d - 12) / 18, 0, 1)[..., None]
    one = P if t <= 0.5 else Q
    return np.clip((P * (1 - t) + Q * t) * (1 - k) + one * k, 0, 255).astype(np.uint8)


def main():
    src, out, times = sys.argv[1], sys.argv[2], max(2, min(8, int(sys.argv[3])))
    c = cv2.VideoCapture(src)
    w, h, fps = int(c.get(cv2.CAP_PROP_FRAME_WIDTH)), int(c.get(cv2.CAP_PROP_FRAME_HEIGHT)), float(c.get(cv2.CAP_PROP_FPS)) or 30.0
    enc = subprocess.Popen(["ffmpeg", "-y", "-v", "error", "-f", "rawvideo", "-pix_fmt", "bgr24", "-s", f"{w}x{h}", "-r", f"{fps * times:.5f}", "-i", "-",
                            "-c:v", "libx264", "-preset", "veryfast", "-crf", "10", "-vf", "scale=out_color_matrix=bt709:out_range=tv,format=yuv420p", "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", out], stdin=subprocess.PIPE)
    X, Y = np.meshgrid(np.arange(w, dtype=np.float32), np.arange(h, dtype=np.float32))
    ok, a = c.read()
    n = 0
    while ok:
        enc.stdin.write(a.tobytes())
        n += 1
        ok, b = c.read()
        if not ok:
            for _ in range(times - 1):
                enc.stdin.write(a.tobytes())
            break
        f, g = flows(a, b, 0.5)
        for i in range(1, times):
            enc.stdin.write(between(a, b, f, g, i / times, X, Y).tobytes())
        a = b
    enc.stdin.close()
    enc.wait()
    print(json.dumps({"ok": enc.returncode == 0 and n > 1, "frames": n, "fps": round(fps * times, 3)}))


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        print(json.dumps({"ok": False, "error": str(e)[:200]}))
