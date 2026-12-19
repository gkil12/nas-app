"""
生成应用图标、启动图与 H5 图标。

**素材只有一张**：`tools/app-icon/source.jpg`（手绘铃铛/项圈那张）。所有尺寸都从它出，
换素材只需替换这一个文件再重跑本脚本 —— 20 个二进制（5 个 Android 图标 + 13 个 iOS 图标
+ 4 张启动图 + 3 张 H5 图标）永远不会出现「某个密度还是旧的」这种问题。

三个刻意的决定：

1. **主体缩到 92%**。原图上下几乎顶到边（内容 bbox 是 `(8, 0, 632, 640)`），
   满幅铺会让人物头顶/铃铛贴住图标边缘，iOS 一裁圆角就切到。留 4% 边距后
   圆角裁切只会裁到背景。
2. **把近白（≥243）压成暖白 `#fdfcf8`**。原稿是白纸扫描，纯 #fff 放在暖纸色
   的启动图上会有一道可见的接缝；压成暖白后接缝消失，而脸部的米色（最低通道
   约 215）不受影响 —— 阈值卡在 243 就是为了不碰脸。
3. **iOS 那套不带 alpha**。App Store 会直接拒收带透明通道的图标，Pillow 存
   PNG 默认带 alpha，所以每一张都显式 `convert("RGB")`；Android 同理
   （启动器自己会裁形状，我们不该预先倒角）。

用法：
  python tools/gen-app-assets.py
输出：
  src/static/app-icons/icon-<density>.png        Android 图标（5 个密度）
  src/static/app-icons/icon-ios-<px>.png         iOS 图标（按边长命名，去重）
  src/static/app-icons/splash-<density>.png      Android 启动图（4 个密度）
  src/static/app-icons/favicon-<px>.png          H5 标签页图标
  src/static/app-icons/apple-touch-icon.png      iOS「添加到主屏」
"""

from __future__ import annotations

import os

from PIL import Image, ImageDraw, ImageFilter, ImageFont

HERE = os.path.dirname(os.path.abspath(__file__))
SOURCE = os.path.join(HERE, "app-icon", "source.jpg")
OUT_DIR = os.path.normpath(os.path.join(HERE, "..", "src", "static", "app-icons"))

# ── 令牌（与 src/styles/tokens.css 的默认 nature 主题一致）────────────────

PAPER = (241, 244, 234)        # --bg  #f1f4ea
PAPER_WARM = (253, 252, 248)   # 比 --tint 再暖一点，给原稿压底
INK = (45, 68, 55)             # --ink #2d4437
MUTED = (102, 117, 94)         # --muted #66755e
LINE = (226, 232, 222)         # --line #e2e8de

# Android 图标密度（DCloud 的 icons.android 键名 → 边长像素）
ICON_SIZES = [("mdpi", 48), ("hdpi", 72), ("xhdpi", 96), ("xxhdpi", 144), ("xxxhdpi", 192)]

# iOS 需要的边长（按 DCloud 的 icons.ios 键名去重后得到）。1024 是 App Store 那张。
IOS_SIZES = [20, 29, 40, 58, 60, 76, 80, 87, 120, 152, 167, 180, 1024]

# Android 启动图密度。高度是「屏幕高度 − 状态栏」，不是整屏高度：
# 按 1920 整屏导出会被系统等比裁掉一条，凑数就对不上了。
SPLASH_SIZES = [
    ("hdpi", (480, 762)),
    ("xhdpi", (720, 1242)),
    ("xxhdpi", (1080, 1882)),
    ("xxxhdpi", (1440, 2510)),
]

ART_INSET = 0.92   # 主体占画布的比例，留 4% 边距
WHITE_FLOOR = 243  # ≥ 这个值视为「纸白」，压成 PAPER_WARM


def warm_paper(img: Image.Image) -> Image.Image:
    """把近白像素压成暖白，消掉原稿白纸与暖色画布之间的接缝。"""
    px = img.load()
    w, h = img.size
    for y in range(h):
        for x in range(w):
            r, g, b = px[x, y][:3]
            if r >= WHITE_FLOOR and g >= WHITE_FLOOR and b >= WHITE_FLOOR:
                px[x, y] = PAPER_WARM
    return img


def master(size: int = 1024) -> Image.Image:
    """
    1024 的母版：暖纸底 + 92% 主体。

    母版只做一次，后面所有尺寸都从它缩 —— 逐尺寸从原图缩会让 48px 那张
    和 192px 那张的人物位置差一两个像素，出现在同一台手机的启动器里很难看。
    """
    art = warm_paper(Image.open(SOURCE).convert("RGB"))
    canvas = Image.new("RGB", (size, size), PAPER_WARM)
    inset = int(size * ART_INSET)
    art = art.resize((inset, inset), Image.LANCZOS)
    off = (size - inset) // 2
    canvas.paste(art, (off, off))
    return canvas


def rounded(img: Image.Image, radius_ratio: float) -> Image.Image:
    m = Image.new("L", img.size, 0)
    ImageDraw.Draw(m).rounded_rectangle(
        [0, 0, img.size[0] - 1, img.size[1] - 1],
        radius=int(img.size[0] * radius_ratio),
        fill=255,
    )
    out = img.convert("RGBA")
    out.putalpha(m)
    return out


def pick_font(size: int, *, serif: bool) -> ImageFont.FreeTypeFont | None:
    candidates = (
        ("NotoSerifSC-VF.ttf", "SourceHanSerifSC-Regular.otf", "simsun.ttc")
        if serif
        else ("msyh.ttc", "simhei.ttf", "arial.ttf")
    )
    for name in candidates:
        path = os.path.join(r"C:\Windows\Fonts", name)
        if os.path.exists(path):
            try:
                return ImageFont.truetype(path, size)
            except OSError:
                continue
    return None


def centered_text(d: ImageDraw.ImageDraw, canvas_w: int, y: int, text: str, font, fill, *,
                  tracking: int = 0) -> None:
    """带字距的居中文字。PIL 没有 letter-spacing，只能逐字摆。"""
    if not font:
        return
    widths = [d.textbbox((0, 0), ch, font=font)[2] for ch in text]
    total = sum(widths) + tracking * (len(text) - 1)
    x = (canvas_w - total) / 2
    for ch, w in zip(text, widths):
        d.text((x, y), ch, font=font, fill=fill)
        x += w + tracking


def make_splash(w: int, h: int) -> Image.Image:
    """
    启动图：暖纸底 + 圆角图标 + 衬线标题 + 一行说明。

    底色刻意用 `--bg` 而不是旧版那条蓝色渐变：旧图是 App 早期（蓝色玻璃）留下的，
    现在的壳是暖纸色，冷启动时从蓝渐变跳到纸色那一下非常刺眼。
    """
    img = Image.new("RGB", (w, h), PAPER)
    d = ImageDraw.Draw(img)

    # 极淡的点阵：让纯色底有纸的质感，又不至于在 PNG 里压出大体积
    step = max(12, w // 34)
    for y in range(step, h, step):
        for x in range(step, w, step):
            d.point((x, y), fill=(228, 232, 219))

    side = int(w * 0.34)
    logo = rounded(master(side), 0.225)

    # 投影：贴一层模糊的暗影，图标才不像「贴纸」
    pad = step * 4
    shadow = Image.new("RGBA", (side + pad, side + pad), (0, 0, 0, 0))
    shadow.paste((45, 68, 55, 46), (pad // 2, pad // 2), logo.split()[3])
    shadow = shadow.filter(ImageFilter.GaussianBlur(side * 0.045))

    x = (w - side) // 2
    y = int(h * 0.34)
    img.paste(shadow, (x - pad // 2, y - pad // 2 + side // 40), shadow)
    img.paste(logo, (x, y), logo)

    title_y = y + side + int(h * 0.055)
    centered_text(d, w, title_y, "NAS 同步", pick_font(int(w * 0.052), serif=True),
                  INK, tracking=int(w * 0.012))

    # 标题下面那条短横线：设计系统里所有「标题 + 内容」的分隔都用它
    rule_y = title_y + int(w * 0.095)
    half = int(w * 0.03)
    d.line([(w // 2 - half, rule_y), (w // 2 + half, rule_y)], fill=LINE, width=max(1, w // 360))

    centered_text(d, w, rule_y + int(h * 0.022), "正在准备你的资料",
                  pick_font(int(w * 0.030), serif=False), MUTED, tracking=int(w * 0.004))
    return img


def main() -> None:
    os.makedirs(OUT_DIR, exist_ok=True)
    base = master()

    for density, size in ICON_SIZES:
        p = os.path.join(OUT_DIR, f"icon-{density}.png")
        base.resize((size, size), Image.LANCZOS).convert("RGB").save(p, optimize=True)
        print("android", density, size, os.path.getsize(p), "bytes")

    for size in IOS_SIZES:
        p = os.path.join(OUT_DIR, f"icon-ios-{size}.png")
        base.resize((size, size), Image.LANCZOS).convert("RGB").save(p, optimize=True)
        print("ios    ", size, os.path.getsize(p), "bytes")

    for density, (w, h) in SPLASH_SIZES:
        p = os.path.join(OUT_DIR, f"splash-{density}.png")
        make_splash(w, h).save(p, optimize=True)
        print("splash ", density, f"{w}x{h}", os.path.getsize(p), "bytes")

    for size in (16, 32):
        p = os.path.join(OUT_DIR, f"favicon-{size}.png")
        base.resize((size, size), Image.LANCZOS).convert("RGB").save(p, optimize=True)
        print("favicon", size, os.path.getsize(p), "bytes")

    # iOS「添加到主屏」要 180 且不能倒角 —— 系统自己会裁
    p = os.path.join(OUT_DIR, "apple-touch-icon.png")
    base.resize((180, 180), Image.LANCZOS).convert("RGB").save(p, optimize=True)
    print("apple  ", 180, os.path.getsize(p), "bytes")


if __name__ == "__main__":
    main()
