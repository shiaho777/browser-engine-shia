#!/usr/bin/env python3
"""visual-diff.py — reproducible engine-vs-Chrome pixel evidence.

Compares two screenshots of the SAME page at the SAME viewport (the engine's
PNG and a headless-Chrome PNG), requires identical dimensions, and reports:

  * mean absolute per-channel difference (0..255, lower = closer)
  * fraction of pixels whose max channel delta exceeds a tolerance (default 24)
  * a side-by-side + heat-map contact sheet for human review

Usage:
  python3 tools/visual-diff.py ENGINE.png CHROME.png [--tol 24] [--out DIR]

This is the measurement half of the compat-per-LOC evidence ladder: every
rendering fix should move these numbers down on the maintained site set.
"""
import argparse
import sys
from pathlib import Path

import numpy as np
from PIL import Image


def load_rgb(path: Path) -> np.ndarray:
    img = Image.open(path).convert("RGB")
    return np.asarray(img, dtype=np.int16)


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("engine", type=Path)
    ap.add_argument("chrome", type=Path)
    ap.add_argument("--tol", type=int, default=24, help="per-channel delta tolerance")
    ap.add_argument("--out", type=Path, default=None, help="write contact sheet here")
    ap.add_argument("--size", nargs=2, type=int, metavar=("WIDTH", "HEIGHT"))
    args = ap.parse_args()

    a = load_rgb(args.engine)
    b = load_rgb(args.chrome)
    if a.shape != b.shape:
        print(f"size mismatch: engine={a.shape[1]}x{a.shape[0]} chrome={b.shape[1]}x{b.shape[0]}", file=sys.stderr)
        return 2
    h, w = a.shape[:2]
    if args.size is not None and [w, h] != args.size:
        print(f"viewport mismatch: PNG={w}x{h} expected={args.size[0]}x{args.size[1]}", file=sys.stderr)
        return 2

    delta = np.abs(a - b).max(axis=2)
    mean_abs = float(np.abs(a - b).mean())
    frac_bad = float((delta > args.tol).mean())
    # Similarity score: 100 = pixel-identical within tolerance.
    score = 100.0 * (1.0 - frac_bad)

    print(f"height_compared={h}")
    print(f"mean_abs_delta={mean_abs:.2f}")
    print(f"frac_pixels_over_tol={frac_bad:.4f}")
    print(f"similarity_score={score:.2f}")

    if args.out is not None:
        args.out.mkdir(parents=True, exist_ok=True)
        heat = np.zeros((h, a.shape[1], 3), dtype=np.uint8)
        bad = delta > args.tol
        heat[..., 0] = np.where(bad, 255, 30)
        heat[..., 1] = np.where(bad, 40, 30)
        heat[..., 2] = np.where(bad, 40, 30)
        sheet = np.concatenate([a.astype(np.uint8), b.astype(np.uint8), heat], axis=1)
        name = args.engine.stem + "-vs-" + args.chrome.stem + ".png"
        Image.fromarray(sheet).save(args.out / name)
        print(f"contact_sheet={args.out / name}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
