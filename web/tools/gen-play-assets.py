#!/usr/bin/env python3
"""Generate Play Store listing graphics that are not Android resources.

Produces the 1024x500 feature graphic and the 512x512 store icon (Play requires
an opaque, full-bleed square and applies its own mask, so this is not
public/icon-512.png). Phone screenshots come from a real device.
Run from web/:
    python tools/gen-play-assets.py
"""
import math
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "android" / "play-assets"
FONTS = Path("C:/Windows/Fonts")

BG = (0x11, 0x13, 0x1A, 255)
GREEN = (0x5B, 0xD6, 0xA0, 255)
BLUE = (0x5B, 0x9B, 0xD6, 255)
TEXT = (0xF2, 0xF4, 0xF8, 255)
MUTED = (0x9A, 0xA3, 0xB5, 255)

W, H = 1024, 500
SS = 2


def draw_logo(d: ImageDraw.ImageDraw, scale: float, off_x: float, off_y: float) -> None:
    def sx(v: float) -> float:
        return v * scale + off_x

    def sy(v: float) -> float:
        return v * scale + off_y

    def box(cx: float, cy: float, r: float):
        return [sx(cx - r), sy(cy - r), sx(cx + r), sy(cy + r)]

    w26 = max(1, round(26 * scale))
    d.ellipse(box(256, 286, 104), outline=GREEN, width=w26)
    d.ellipse(box(256, 286, 30), fill=GREEN)

    w24 = max(1, round(24 * scale))
    for cx, cy, r, a0, a1 in [
        (256, 256.1, 150, 225.0, 315.0),
        (256, 257.6, 86, 225.7, 314.3),
    ]:
        d.arc(box(cx, cy, r), a0, a1, fill=BLUE, width=w24)
        for ang in (a0, a1):
            px = cx + r * math.cos(math.radians(ang))
            py = cy + r * math.sin(math.radians(ang))
            d.ellipse(box(px, py, 12), fill=BLUE)


def feature_graphic() -> Image.Image:
    img = Image.new("RGBA", (W * SS, H * SS), BG)
    d = ImageDraw.Draw(img)
    s = SS

    # Soft radial glow behind the logo so the flat dark background has depth.
    glow = Image.new("RGBA", img.size, (0, 0, 0, 0))
    gd = ImageDraw.Draw(glow)
    for r in range(260, 0, -8):
        a = int(18 * (1 - r / 260))
        gd.ellipse([210 * s - r * s, 250 * s - r * s, 210 * s + r * s, 250 * s + r * s], fill=(0x5B, 0xD6, 0xA0, a))
    img = Image.alpha_composite(img, glow)
    d = ImageDraw.Draw(img)

    draw_logo(d, (300 * s) / 512, (210 - 150) * s, (250 - 150) * s)

    title_font = ImageFont.truetype(str(FONTS / "segoeuib.ttf"), 92 * s)
    tag_font = ImageFont.truetype(str(FONTS / "segoeui.ttf"), 34 * s)
    small_font = ImageFont.truetype(str(FONTS / "segoeui.ttf"), 26 * s)

    d.text((420 * s, 150 * s), "OpenPuck", font=title_font, fill=TEXT)
    d.text((424 * s, 262 * s), "Puck configurator for Android", font=tag_font, fill=GREEN)
    d.text((424 * s, 318 * s), "USB · Bluetooth · HID – works offline", font=small_font, fill=MUTED)
    return img.resize((W, H), Image.LANCZOS)


def store_icon() -> Image.Image:
    size = 512
    img = Image.new("RGBA", (size * SS, size * SS), BG)
    d = ImageDraw.Draw(img)
    draw_logo(d, (size * SS) / 512, 0, 0)
    return img.resize((size, size), Image.LANCZOS)


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    feature_graphic().save(OUT / "feature-graphic-1024x500.png")
    print(f"wrote {OUT / 'feature-graphic-1024x500.png'}")
    store_icon().save(OUT / "icon-512.png")
    print(f"wrote {OUT / 'icon-512.png'}")


if __name__ == "__main__":
    main()
