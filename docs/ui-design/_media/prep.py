'''照片素材处理：裁掉 AI 生成图右下角的水印、缩到展示尺寸、JPEG q58，输出可内联的 CSS 变量。
原始 PNG（约 13 MB）未入库；若需重压，从 prototype.html 的 --ph-* 变量反解 base64 即可。
用法：python _media/prep.py（需要 _media-src/ 下的原始 PNG）
'''
import base64
import io
import json
import os

from PIL import Image

SRC = "D:/code/nas_app/docs/ui-design/_media-src"
OUT = "D:/code/nas_app/docs/ui-design/_media"

MAP = {
    "A_warm_golden_hour_photograph__2026-12-08T07-01-33.png": ("ph-sea", 520),
    "Misty_mountain_ridges_at_dawn__2026-12-08T07-01-59.png": ("ph-ridge", 520),
    "A_young_child_running_through__2026-12-08T07-02-18.png": ("ph-kid", 520),
    "Overhead_flat_lay_photograph_o_2026-12-08T07-02-36.png": ("ph-table", 520),
    "Vertical_night_photograph_look_2026-12-08T07-02-54.png": ("ph-night", 340),
    "A_grey_tabby_cat_sleeping_curl_2026-12-08T07-03-11.png": ("ph-cat", 520),
}

os.makedirs(OUT, exist_ok=True)
lines = ["/* —— 照片素材（AI 生成后裁掉右下角水印、缩到展示尺寸、JPEG q58）—— */", ":root{"]
report = []
for name, (var, target_w) in MAP.items():
    im = Image.open(os.path.join(SRC, name)).convert("RGB")
    w, h = im.size
    # 水印在右下角约 10% x 9%，直接裁掉这一条
    im = im.crop((0, 0, int(w * 0.885), int(h * 0.90)))
    w, h = im.size
    if w > target_w:
        im = im.resize((target_w, round(h * target_w / w)), Image.LANCZOS)
    buf = io.BytesIO()
    im.save(buf, "JPEG", quality=58, optimize=True, progressive=True)
    raw = buf.getvalue()
    b64 = base64.b64encode(raw).decode()
    lines.append(f"  --{var}:url(\"data:image/jpeg;base64,{b64}\");")
    report.append({"var": var, "size": f"{im.size[0]}x{im.size[1]}",
                   "jpeg_kb": round(len(raw) / 1024, 1), "b64_kb": round(len(b64) / 1024, 1)})
lines.append("}")
css = "\n".join(lines) + "\n"
open(os.path.join(OUT, "inline.css"), "w", encoding="utf-8", newline="\n").write(css)
print(json.dumps(report, ensure_ascii=False, indent=1))
print("css total KB:", round(len(css.encode()) / 1024, 1))
