"""Stitch frames from tools/gif.mjs into a GIF.

usage: python tools/make_gif.py [frames_dir] [out.gif] [width] [fps]
Frames are resampled to a steady fps using the screencast timestamps in times.json.
"""
import json
import sys
from pathlib import Path

from PIL import Image

root = Path(__file__).resolve().parent.parent
frames_dir = Path(sys.argv[1]) if len(sys.argv) > 1 else root / "shots" / "gif-frames"
out = Path(sys.argv[2]) if len(sys.argv) > 2 else root / "shots" / "pixel-office.gif"
width = int(sys.argv[3]) if len(sys.argv) > 3 else 960
fps = float(sys.argv[4]) if len(sys.argv) > 4 else 12

files = sorted(frames_dir.glob("f*.jpg"))
times = json.loads((frames_dir / "times.json").read_text())[: len(files)]
files = files[: len(times)]

# Each recorded segment is played back at real speed; gaps between segments (camera moves) become hard cuts.
step = 1000 / fps
picked = []
timeline = []  # (playback_ms, file)
seg_play, seg_start_t, prev = 0.0, times[0], None
for f, t in zip(files, times):
    if prev is not None and t - prev > 500:
        seg_play += prev - seg_start_t + step
        seg_start_t = t
    timeline.append((seg_play + t - seg_start_t, f))
    prev = t

total = timeline[-1][0]
j, k = 0, 0.0
while k <= total:
    while j + 1 < len(timeline) and timeline[j + 1][0] <= k:
        j += 1
    picked.append(timeline[j][1])
    k += step

def load(f):
    im = Image.open(f).convert("RGB")
    h = round(im.height * width / im.width)
    return im.resize((width, h), Image.LANCZOS)

# One shared palette (built from a spread of frames) keeps colours stable and the file smaller.
sample = [load(picked[i]) for i in range(0, len(picked), max(1, len(picked) // 12))]
strip = Image.new("RGB", (width, sample[0].height * len(sample)))
for i, im in enumerate(sample):
    strip.paste(im, (0, i * im.height))
palette = strip.quantize(colors=255, method=Image.MEDIANCUT)

cache, frames = {}, []
for f in picked:
    if f not in cache:
        cache[f] = load(f).quantize(palette=palette, dither=Image.NONE)
    frames.append(cache[f])

frames[0].save(out, save_all=True, append_images=frames[1:], duration=round(step), loop=0, optimize=True, disposal=1)
print(f"{len(frames)} frames, {total / 1000:.1f}s, {out.stat().st_size / 1e6:.1f} MB -> {out}")
