#!/usr/bin/env python3
"""Generate the legacy Android launcher PNGs from the shapes in public/icon.svg.

Adaptive icons (API 26+) use res/drawable/ic_openpuck_logo.xml; only the
pre-26 mipmaps and the Play Store listing need bitmaps. Run from web/:
    python tools/gen-android-icons.py
"""
from pathlib import Path

from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parent.parent
RES = ROOT / "android" / "app" / "src" / "main" / "res"

BG = (0x11, 0x13, 0x1A, 255)
GREEN = (0x5B, 0xD6, 0xA0, 255)
BLUE = (0x5B, 0x9B, 0xD6, 255)

# (density, px)
SIZES = [("mdpi", 48), ("hdpi", 72), ("xhdpi", 96), ("xxhdpi", 144), ("xxxhdpi", 192)]
SS = 4  # supersample factor


def draw_logo(d: ImageDraw.ImageDraw, scale: float, off: float) -> None:
    def s(v: float) -> float:
        return (v * scale + off)

    def box(cx: float, cy: float, r: float):
        return [s(cx - r), s(cy - r), s(cx + r), s(cy + r)]

    w26 = max(1, round(26 * scale))
    d.ellipse(box(256, 286, 104), outline=GREEN, width=w26)
    d.ellipse(box(256, 286, 30), fill=GREEN)

    w24 = max(1, round(24 * scale))
    for cx, cy, r, a0, a1 in [
        (256, 256.1, 150, 225.0, 315.0),
        (256, 257.6, 86, 225.7, 314.3),
    ]:
        d.arc(box(cx, cy, r), a0, a1, fill=BLUE, width=w24)
        import math

        for ang in (a0, a1):
            px = cx + r * math.cos(math.radians(ang))
            py = cy + r * math.sin(math.radians(ang))
            d.ellipse(box(px, py, 12), fill=BLUE)


def render(size: int, round_icon: bool) -> Image.Image:
    big = size * SS
    img = Image.new("RGBA", (big, big), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    if round_icon:
        d.ellipse([0, 0, big - 1, big - 1], fill=BG)
    else:
        d.rounded_rectangle([0, 0, big - 1, big - 1], radius=96 * big / 512, fill=BG)
    # The glyph fills the same 512-unit box as the SVG.
    draw_logo(d, big / 512, 0)
    return img.resize((size, size), Image.LANCZOS)


def main() -> None:
    for density, px in SIZES:
        out = RES / f"mipmap-{density}"
        out.mkdir(parents=True, exist_ok=True)
        render(px, False).save(out / "ic_launcher.png")
        render(px, True).save(out / "ic_launcher_round.png")
        print(f"mipmap-{density}: {px}px")


if __name__ == "__main__":
    main()
