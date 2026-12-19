"""组件库桥接的回归检查（与 shot.py / verify.py / themed.py / navcheck.py 并列）。

只验一件事：`wot-bridge.css` 有没有真的把库组件染成本产品的颜色。
稿子上看不出来的地方（比如「实心按钮是青绿还是库默认蓝」）用计算样式量，不靠眼睛。

用法：
    # 先起一个静态服务指向 client/dist/build/h5
    python -m http.server 5199
    python libbridge.py            # 默认 127.0.0.1:5199
    python libbridge.py 5200
"""
import os
import sys
from playwright.sync_api import sync_playwright

PORT = sys.argv[1] if len(sys.argv) > 1 else "5199"
URL = f"http://127.0.0.1:{PORT}/#/pages/_libcheck/index"
EXE = os.path.expanduser("~/AppData/Local/ms-playwright/chromium-1228/chrome-win64/chrome.exe")
SHOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "lib-bridge.png")

# 项目令牌里的基准色（client/src/styles/tokens.css）
PRIMARY = "rgb(14, 156, 138)"
TEXT = "rgb(18, 26, 35)"
LIB_DEFAULT_BLUE = "rgb(28, 100, 253)"  # 库默认 --wot-primary-6，出现就说明桥接没生效

fail = []

with sync_playwright() as p:
    br = p.chromium.launch(executable_path=EXE)
    pg = br.new_page(viewport={"width": 430, "height": 940}, device_scale_factor=2)
    pg.goto(URL, wait_until="load")
    pg.wait_for_timeout(1200)

    # 组件到底挂上没有：auto-import 失败时这里会是 0，而不是报错
    counts = pg.evaluate("""() => ({
      btn: document.querySelectorAll('.wd-button').length,
      prog: document.querySelectorAll('.wd-progress').length,
      seg: document.querySelectorAll('.wd-segmented').length,
      cell: document.querySelectorAll('.wd-cell').length,
      empty: document.querySelectorAll('.wd-empty').length,
    })""")
    for k, v in counts.items():
        if v == 0:
            fail.append(f"组件未渲染：{k}")

    # 主要按钮的底色必须是项目主色（而不是库默认蓝）
    btn_bg = pg.evaluate(
        """() => getComputedStyle(document.querySelector('.wd-button')).backgroundColor"""
    )
    if btn_bg != PRIMARY:
        fail.append(f"实心按钮底色不是项目主色：{btn_bg}")

    # 进度条填充色走 --info，是蓝但不是库默认那个蓝
    prog_bg = pg.evaluate(
        """() => {
             const el = document.querySelector('.wd-progress__bar');
             return el ? getComputedStyle(el).backgroundColor : null;
           }"""
    )
    if prog_bg == LIB_DEFAULT_BLUE:
        fail.append("进度条仍是库默认蓝，说明 --wot-info 没接上")

    # 标题文字色必须来自 --text
    text_color = pg.evaluate("""() => getComputedStyle(document.querySelector('.hd')).color""")
    if text_color != TEXT:
        fail.append(f"标题色不是 --text：{text_color}")

    pg.screenshot(path=SHOT, full_page=True)
    br.close()

if fail:
    print("FAIL")
    for f in fail:
        print("  -", f)
    sys.exit(1)
print("OK  组件库桥接生效，截图：", SHOT)
