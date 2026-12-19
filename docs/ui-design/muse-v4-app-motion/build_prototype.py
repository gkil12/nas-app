from pathlib import Path
import base64
import re

ROOT = Path(__file__).resolve().parent
REPO = ROOT.parents[2]
SRC = ROOT / "src"
PHOTOS = REPO / ".workbuddy" / "muse-v4" / "photos"
OUT = ROOT / "拾光-App-动效原型-v4.html"

css = (SRC / "prototype.css").read_text(encoding="utf-8")
js = (SRC / "prototype.js").read_text(encoding="utf-8")
template = (SRC / "prototype.html").read_text(encoding="utf-8")

photo_rules = []
for index in range(9):
    photo = PHOTOS / f"cloud_{index}.webp"
    if not photo.exists():
        raise FileNotFoundError(f"Missing sample photo: {photo}")
    encoded = base64.b64encode(photo.read_bytes()).decode("ascii")
    photo_rules.append(f'.p{index}{{background-image:url("data:image/webp;base64,{encoded}")}}')
photo_css = "\n".join(photo_rules)

if "</script>" in js.lower():
    raise ValueError("prototype.js must not contain a closing script tag")
if "</style>" in css.lower():
    raise ValueError("prototype.css must not contain a closing style tag")

html = template.replace("/*__CSS__*/", css).replace("__PHOTO_CSS__", photo_css).replace("/*__JS__*/", js)
for token in ("/*__CSS__*/", "__PHOTO_CSS__", "/*__JS__*/"):
    if token in html:
        raise ValueError(f"Unresolved placeholder: {token}")

OUT.write_text(html, encoding="utf-8")
print(f"Built {OUT.name}: {OUT.stat().st_size:,} bytes")
print(f"Embedded {len(photo_rules)} local photo samples; no network dependencies expected.")
