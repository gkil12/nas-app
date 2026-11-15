"""
生成 Android 应用图标与启动图。

为什么要自己生成而不是放两张图到仓库里：
  图标有 5 个密度、启动图有 3 个密度，一共 8 个二进制文件。手工维护的话，
  改一次形状要重新导出 8 次，而且很容易忘记同步某个密度 —— 这种「少改了一个」
  的问题在真机上表现为「某个分辨率的手机图标是旧的」，非常难发现。
  用脚本生成，改一次形状重跑一次即可，8 个文件永远同源。

设计与 App 的令牌同源（src/styles/tokens.css）：
  --primary #0e9c8a / --primary-dark #0b7a6c / --primary-line #5fcdbb / --info #378add
  背景渐变取 page 的那条 #e7f0f8 → #eaf1f8。

用法：
  python tools/gen-app-assets.py
输出：
  src/static/app-icons/icon-<density>.png
  src/static/app-icons/splash-<density>.png
"""

from __future__ import annotations

import math
import os
from PIL import Image, ImageDraw, ImageFilter

# ── 令牌 ────────────────────────────────────────────────────────────────

PRIMARY = (14, 156, 138)
PRIMARY_DARK = (11, 122, 108)
PRIMARY_LINE = (95, 205, 187)
INFO = (55, 138, 221)

PAGE_TOP = (231, 240, 248)
PAGE_BOTTOM = (234, 241, 248)

HERE = os.path.dirname(os.path.abspath(__file__))
OUT_DIR = os.path.normpath(os.path.join(HERE, "..", "src", "static", "app-icons"))

# Android 图标密度（DCloud 的 icons.android 键名 → 边长像素）
# mdpi 在新设备上基本见不到，但官方仍然认这个键，顺手给上，成本只有几 KB。
ICON_SIZES = [
    ("mdpi", 48),
    ("hdpi", 72),
    ("xhdpi", 96),
    ("xxhdpi", 144),
    ("xxxhdpi", 192),
]

# Android 启动图密度（DCloud 的 splashscreen.android 键名 → (宽, 高)）
# 高度不是屏幕高度，而是「屏幕高度 − 状态栏」：启动图是在原生层铺满 WebView 区域的，
# 按 1280/1920 这种整屏高度导出会被系统等比裁掉一条，凑数就对不上了。
SPLASH_SIZES = [
    ("hdpi", (480, 762)),
    ("xhdpi", (720, 1242)),
    ("xxhdpi", (1080, 1882)),
    ("xxxhdpi", (1440, 2510)),
]

SS = 8  # 超采样倍数：Pillow 没有抗锯齿的路径填充，放大画完再缩回去就是抗锯齿


def lerp(a: float, b: float, t: float) -> float:
    return a + (b - a) * t


def mix(c1, c2, t: float):
    return tuple(int(round(lerp(c1[i], c2[i], t))) for i in range(3))


def diagonal_gradient(size: int, c_tl, c_br, c_extra=None) -> Image.Image:
    """
    对角渐变 + 两团柔光。

    纯线性渐变在图标尺寸下会显得很平，加两团方向相反的柔光才有「磨玻璃」
    那种有厚度的高光 —— 和页面背景用的是同一套手法。
    """
    n = size
    g = Image.new("RGB", (n, n), c_tl)
    px = g.load()
    for y in range(n):
        for x in range(n):
            t = (x + y) / (2.0 * (n - 1))
            px[x, y] = mix(c_tl, c_br, t)
    if c_extra is not None:
        # 右下角掺一点蓝，让渐变不是单一色相
        tint = Image.new("RGB", (n, n), c_extra)
        mask = Image.new("L", (n, n), 0)
        ImageDraw.Draw(mask).ellipse(
            [int(n * 0.45), int(n * 0.45), int(n * 1.35), int(n * 1.35)],
            fill=70,
        )
        mask = mask.filter(ImageFilter.GaussianBlur(n * 0.18))
        g = Image.composite(tint, g, mask)
    # 左上柔光
    hi = Image.new("L", (n, n), 0)
    ImageDraw.Draw(hi).ellipse(
        [int(-n * 0.30), int(-n * 0.42), int(n * 0.72), int(n * 0.60)],
        fill=52,
    )
    hi = hi.filter(ImageFilter.GaussianBlur(n * 0.16))
    g = Image.composite(Image.new("RGB", (n, n), (255, 255, 255)), g, hi)
    return g


def rounded_mask(size: int, radius_ratio: float = 0.225) -> Image.Image:
    m = Image.new("L", (size, size), 0)
    ImageDraw.Draw(m).rounded_rectangle(
        [0, 0, size - 1, size - 1], radius=int(size * radius_ratio), fill=255
    )
    return m


WHITE = (255, 255, 255, 255)


def _round_corners(mask: Image.Image, radius: float) -> Image.Image:
    """
    把一张硬边遮罩的所有拐角统一倒圆。

    做法是「高斯模糊 + 阈值」：模糊会按距离把边缘摊成渐变，取 50% 那一条等值线
    再切回硬边，得到的就是原来图形向内收、以 radius 为半径的圆角轮廓。
    比手工给每个顶点算切点可靠得多 —— 图形的顶点数是会变的，圆角半径不该跟着变。
    """
    if radius <= 0:
        return mask
    blurred = mask.filter(ImageFilter.GaussianBlur(radius))
    return blurred.point(lambda v: 255 if v >= 128 else 0)


def draw_glyph(size: int) -> Image.Image:
    """
    图标主体：一个向上的箭头压在两段圆角底座上。

    为什么是这个形状：48px 的 mdpi 图上一共只有拳头大，任何「云 + 箭头 + 盒子」
    的组合都会糊成一团。上传箭头 + 底座两个元素就已经把「把东西放进存储」讲清楚了，
    而且在最小尺寸下依然有清晰的正负形。

    刻意**不用**上下双箭头（↑↓）表达「同步」：这个 App 做的是归档，不是双向镜像，
    手机删掉东西不会联动删 NAS。用一个对称的同步符号会让人以为两边会互相同步。

    关于箭头头部：试过「两条 45° 圆头线段拼 V」，失败了两次 —— 圆头线段的端帽
    会在顶点叠出一个圆疙瘩，形状读起来是「云」；把杆画粗又会让 V 形缺口被填满，
    退化成「小房子」。多边形三角头虽然只有尖角，但在 8 倍超采样下边缘依然干净，
    而且正负形一眼就是箭头。
    """
    s = size
    cx = s / 2.0

    head_top = s * 0.150
    head_bottom = s * 0.435
    head_w = s * 0.520
    shaft_w = s * 0.160
    shaft_bottom = s * 0.620

    base_h = s * 0.118
    base_y = s * 0.700
    base_layers = ((s * 0.640, base_y), (s * 0.440, base_y + base_h * 1.34))

    mask = Image.new("L", (s, s), 0)
    md = ImageDraw.Draw(mask)
    md.polygon(
        [(cx, head_top), (cx + head_w / 2, head_bottom), (cx - head_w / 2, head_bottom)],
        fill=255,
    )
    md.rounded_rectangle(
        [cx - shaft_w / 2, head_top + s * 0.09, cx + shaft_w / 2, shaft_bottom],
        radius=shaft_w / 2,
        fill=255,
    )
    for w, y in base_layers:
        md.rounded_rectangle(
            [cx - w / 2, y, cx + w / 2, y + base_h], radius=base_h / 2, fill=255
        )
    # 只要很轻的一层倒角：把三角头那三个尖角磨掉一两个像素就够了，
    # 给大了会把整个箭头融化成一团。
    mask = _round_corners(mask, s * 0.012)

    img = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    img.paste(WHITE, (0, 0), mask)
    return img


def make_icon(size: int) -> Image.Image:
    big = size * SS
    bg = diagonal_gradient(big, PRIMARY_LINE, PRIMARY_DARK, INFO).convert("RGBA")
    glyph = draw_glyph(big)
    # 给主体一层很轻的投影，让它在渐变上「浮」起来
    shadow = Image.new("RGBA", (big, big), (0, 0, 0, 0))
    shadow.paste((0, 0, 0, 60), (0, 0), glyph.split()[3])
    shadow = shadow.filter(ImageFilter.GaussianBlur(big * 0.018))
    shadow.paste((0, 0, 0, 0), (0, 0), glyph.split()[3])

    canvas = Image.new("RGBA", (big, big), (0, 0, 0, 0))
    canvas.alpha_composite(bg)
    canvas.alpha_composite(shadow)
    canvas.alpha_composite(glyph)
    canvas.putalpha(rounded_mask(big))
    return canvas.resize((size, size), Image.LANCZOS)


def make_splash(w: int, h: int) -> Image.Image:
    """
    启动图。底色跟 page 的背景渐变一致 —— 冷启动时从启动图切到首屏不该有跳色，
    那一下闪烁是「App 很糙」最直接的来源。
    """
    n = 1024
    img = Image.new("RGB", (w, h))
    px = img.load()
    for y in range(h):
        t = y / max(1, h - 1)
        row = mix(PAGE_TOP, PAGE_BOTTOM, t)
        for x in range(w):
            px[x, y] = row

    logo = make_icon(n)
    # 居中偏上：留出下方给「正在连接」这类文案的位置
    lw = int(w * 0.30)
    logo = logo.resize((lw, lw), Image.LANCZOS)
    x = (w - lw) // 2
    y = int(h * 0.40)
    img.paste(logo, (x, y), logo)

    d = ImageDraw.Draw(img)
    font = None
    for name in ("msyh.ttc", "msyhbd.ttc", "simhei.ttf", "arial.ttf"):
        for base in (r"C:\Windows\Fonts",):
            p = os.path.join(base, name)
            if os.path.exists(p):
                try:
                    from PIL import ImageFont

                    font = ImageFont.truetype(p, int(w * 0.045))
                except Exception:
                    font = None
                break
        if font:
            break
    if font:
        text = "NAS 同步"
        box = d.textbbox((0, 0), text, font=font)
        d.text(
            ((w - (box[2] - box[0])) / 2, y + lw + h * 0.035),
            text,
            font=font,
            fill=(18, 26, 35),
        )
    return img


def main() -> None:
    os.makedirs(OUT_DIR, exist_ok=True)
    for density, size in ICON_SIZES:
        p = os.path.join(OUT_DIR, f"icon-{density}.png")
        make_icon(size).save(p, optimize=True)
        print("icon ", density, size, os.path.getsize(p), "bytes")
    for density, (w, h) in SPLASH_SIZES:
        p = os.path.join(OUT_DIR, f"splash-{density}.png")
        make_splash(w, h).save(p, optimize=True)
        print("splash", density, f"{w}x{h}", os.path.getsize(p), "bytes")


if __name__ == "__main__":
    main()
