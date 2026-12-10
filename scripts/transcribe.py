import argparse
import json
import sys
from pathlib import Path
from faster_whisper import WhisperModel


def emit(payload):
    print(json.dumps(payload, ensure_ascii=False), flush=True)


def main():
    parser = argparse.ArgumentParser(description="Transcribe VOD audio with faster-whisper (CPU int8).")
    parser.add_argument("--input", required=True, help="Path to input video or audio file.")
    parser.add_argument("--model", default="small", help="Whisper model size (tiny, base, small, medium).")
    parser.add_argument("--language", default="pt", help="Language code (e.g. pt, en, auto).")
    parser.add_argument("--output", default="", help="Optional path to save final transcript JSON.")
    args = parser.parse_args()

    lang = None if not args.language or args.language.lower() == "auto" else args.language

    try:
        model = WhisperModel(args.model, device="cpu", compute_type="int8")
        segments_iter, info = model.transcribe(
            args.input,
            language=lang,
            word_timestamps=True,
            vad_filter=True,
        )

        duration = float(getattr(info, "duration", 0.0) or 0.0)
        detected_lang = getattr(info, "language", lang or "pt")
        emit({"type": "start", "language": detected_lang, "duration": duration})

        segments = []
        for seg in segments_iter:
            text = (seg.text or "").strip()
            if not text:
                continue
            words = []
            for w in getattr(seg, "words", None) or []:
                words.append({
                    "start": round(float(w.start), 3),
                    "end": round(float(w.end), 3),
                    "word": w.word,
                })
            seg_obj = {
                "start": round(float(seg.start), 3),
                "end": round(float(seg.end), 3),
                "text": text,
                "words": words,
            }
            segments.append(seg_obj)
            pct = min(99, round((seg_obj["end"] / duration) * 100, 1)) if duration > 0 else 0
            emit({"type": "segment", "progress": pct, "segment": seg_obj})

        result = {
            "language": detected_lang,
            "duration": duration,
            "segments": segments,
        }

        if args.output:
            out_path = Path(args.output)
            out_path.parent.mkdir(parents=True, exist_ok=True)
            out_path.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")

        emit({"type": "done", **result})
    except Exception as exc:
        emit({"type": "error", "error": str(exc)})
        sys.exit(1)


if __name__ == "__main__":
    main()
