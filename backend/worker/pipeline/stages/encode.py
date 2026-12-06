import subprocess
from pathlib import Path

import soundfile as sf


def encode_master_mp3(source: Path, destination: Path) -> None:
    # 320 kbps requires MPEG-1. Preserve an eligible master rate or resample
    # to the nearest one, keeping the master's channel layout.
    source_rate = sf.info(source).samplerate
    rate = min((32000, 44100, 48000), key=lambda candidate: abs(candidate - source_rate))
    subprocess.run(
        ["ffmpeg", "-nostdin", "-loglevel", "error", "-i", str(source), "-map", "0:a:0",
         "-map_metadata", "-1", "-c:a", "libmp3lame", "-b:a", "320k", "-ar", str(rate), str(destination)],
        check=True, capture_output=True,
    )


def run_encode(audio_path: str, format_ext: str = "mp3") -> str:
    print(f"[Stage Final] Encoding refined result to .{format_ext}")

    out_path = str(Path(audio_path).with_name(Path(audio_path).stem + f"_final.{format_ext}"))
    args = ["ffmpeg", "-y", "-i", audio_path]
    if format_ext == "mp3":
        args += ["-codec:a", "libmp3lame", "-qscale:a", "2"]
    args.append(out_path)
    subprocess.run(args, check=True, capture_output=True)
    return out_path
