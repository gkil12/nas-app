import os
from playwright.sync_api import sync_playwright

URL = "file:///D:/code/nas_app/docs/ui-design/prototype.html"
OUT = "D:/code/nas_app/docs/ui-design/_shots"
os.makedirs(OUT, exist_ok=True)
EXE = os.path.expanduser("~/AppData/Local/ms-playwright/chromium-1228/chrome-win64/chrome.exe")

with sync_playwright() as p:
    b = p.chromium.launch(executable_path=EXE, args=["--force-color-profile=srgb"])
    pg = b.new_page(viewport={"width": 1480, "height": 1020}, device_scale_factor=2)
    errs = []
    pg.on("console", lambda m: errs.append(m.text) if m.type == "error" else None)
    pg.on("pageerror", lambda e: errs.append(str(e)))
    pg.goto(URL, wait_until="load")
    pg.wait_for_timeout(600)

    adm = pg.locator("#adm")
    adm.scroll_into_view_if_needed()
    pg.wait_for_timeout(300)

    # 1) 桌面 × 四套主题
    for th in ["minimal", "nature", "warm", "wedding"]:
        pg.click(f'#admTheme [data-th="{th}"]')
        pg.wait_for_timeout(420)
        adm.screenshot(path=f"{OUT}/adm-theme-{th}.png")
    pg.click('#admTheme [data-th="nature"]')

    # 2) 窄屏 + 登录
    pg.click('#admSeg [data-adm="narrow"]')
    pg.wait_for_timeout(460)
    adm.screenshot(path=f"{OUT}/adm-narrow.png")
    pg.click('#admSeg [data-adm="login"]')
    pg.wait_for_timeout(420)
    adm.screenshot(path=f"{OUT}/adm-narrow-login.png")
    pg.click('#admSeg [data-adm="wide"]')
    pg.wait_for_timeout(420)
    pg.click('#admSeg [data-adm="login"]')
    pg.wait_for_timeout(420)
    adm.screenshot(path=f"{OUT}/adm-login.png")
    pg.click('#admSeg [data-adm="wide"]')
    pg.wait_for_timeout(420)

    # 3) 几何自检：越界 / 溢出 / 字号
    geo = pg.evaluate("""() => {
      const adm = document.querySelector('#adm');
      const box = adm.getBoundingClientRect();
      const out = { frameW: Math.round(box.width), frameH: Math.round(box.height), wide: [], scroll: [] };
      adm.querySelectorAll('*').forEach(n => {
        const r = n.getBoundingClientRect();
        if (r.width > 0 && (r.right > box.right + 1 || r.left < box.left - 1)) {
          out.wide.push((n.className.toString() || n.tagName).slice(0, 44) + ' @' + Math.round(r.right - box.right));
        }
        if (n.scrollWidth > n.clientWidth + 2 && getComputedStyle(n).overflowX === 'visible') {
          out.scroll.push((n.className.toString() || n.tagName).slice(0, 44));
        }
      });
      const c = document.querySelector('.ad-content');
      out.contentOverflow = c.scrollHeight - c.clientHeight;
      return out;
    }""")
    print("GEO wide:", geo["wide"][:12])
    print("GEO scrollX:", geo["scroll"][:12])
    print("frame:", geo["frameW"], "x", geo["frameH"], "contentOverflowY:", geo["contentOverflow"])

    print("CONSOLE ERRORS:", errs[:8])
    b.close()
