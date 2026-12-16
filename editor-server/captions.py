"""Editor server - word-by-word captions (toolbox T2, doc 241).
Reads the speech in a finished edit's own sound (before music) with faster-whisper on the server
and prints the words with their times as JSON: {"ok": true, "words": [{"w", "s", "e"}], "lang"}.
Only clear speech: voice activity filter on, words with low probability left out. Nothing is sent anywhere."""
import json
import sys


def main():
    path = sys.argv[1]
    try:
        from faster_whisper import WhisperModel
    except Exception as e:  # noqa: BLE001
        print(json.dumps({"ok": False, "error": "faster-whisper is not installed: %s" % str(e)[:120]}))
        return
    try:
        model = WhisperModel("small", device="cpu", compute_type="int8")
        segments, info = model.transcribe(path, word_timestamps=True, vad_filter=True, beam_size=1)
        words = []
        for seg in segments:
            if getattr(seg, "no_speech_prob", 0) > 0.6:
                continue
            for w in seg.words or []:
                t = (w.word or "").strip()
                if not t or (w.probability or 0) < 0.35:
                    continue
                words.append({"w": t[:24], "s": round(float(w.start), 2), "e": round(float(w.end), 2)})
                if len(words) >= 160:
                    break
        print(json.dumps({"ok": True, "lang": getattr(info, "language", None), "words": words}))
    except Exception as e:  # noqa: BLE001
        print(json.dumps({"ok": False, "error": str(e)[:200]}))


if __name__ == "__main__":
    main()
