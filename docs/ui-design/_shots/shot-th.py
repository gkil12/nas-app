import os
from playwright.sync_api import sync_playwright

URL = "file:///D:/code/nas_app/docs/ui-design/prototype.html"
OUT = "D:/code/nas_app/docs/ui-design/_shots"
EXE = os.path.expanduser("~/AppData/Local/ms-playwright/chromium-1228/chrome-win64/chrome.exe")

with sync_playwright() as p:
    b = p.chromium.launch(executable_path=EXE, args=["--force-color-profile=srgb"])
    pg = b.new_page(viewport={"width": 1440, "height": 980}, device_scale_factor=2)
    errs = []
    pg.on("console", lambda m: errs.append(m.text) if m.type == "error" else None)
    pg.on("pageerror", lambda e: errs.append(str(e)))
    pg.goto(URL, wait_until="load")
    pg.wait_for_timeout(600)
    phone = pg.locator(".phone")

    # 四套色板 × 看板
    for th in ["minimal", "nature", "warm", "wedding"]:
        pg.click(f'#thSeg [data-th="{th}"]')
        pg.wait_for_timeout(320)
        assert pg.get_attribute("html", "data-th") == th, th
        phone.screenshot(path=f"{OUT}/th-{th}.png")

    # 我的 / 收件 在默认色板下
    pg.click('#thSeg [data-th="nature"]')
    for s in ["me", "inbox", "share", "m-backup", "dash-off"]:
        pg.click(f'#screens button[data-go="{s}"]')
        pg.wait_for_timeout(340)
        phone.screenshot(path=f"{OUT}/p2-{s}.png")

    # 深色 / 低动效
    pg.click('#screens button[data-go="dash"]')
    for name, sel in [("dark", 'button[data-theme="dark"]'), ("simple", 'button[data-theme="simple"]')]:
        pg.click(f"#themeSeg {sel}")
        pg.wait_for_timeout(420)
        phone.screenshot(path=f"{OUT}/p2-mat-{name}.png")
    pg.click('#themeSeg button[data-theme="light"]')

    # 360px 溢出复检
    pg2 = b.new_page(viewport={"width": 360, "height": 780}, device_scale_factor=2)
    pg2.goto(URL, wait_until="load")
    pg2.wait_for_timeout(500)
    bad = []
    for s in ["dash", "dash-off", "photos", "photos-empty", "inbox", "inbox-empty",
              "inbox-new", "me", "m-backup", "m-join", "m-content", "share",
              "share-lock", "share-end", "viewer"]:
        pg2.click(f'#screens button[data-go="{s}"]')
        pg2.wait_for_timeout(280)
        r = pg2.evaluate("""() => {
            const el = document.querySelector('.app').getBoundingClientRect();
            const sc = document.getElementById('scroll');
            const wide = [];
            document.querySelectorAll('.scr.on *, .vs.on *').forEach(n => {
                const b = n.getBoundingClientRect();
                if (b.width > 0 && (b.right > el.right + 1 || b.left < el.left - 1))
                    wide.push((n.className || n.tagName).toString().slice(0, 34) + '@' + Math.round(b.right));
            });
            return { h: sc.scrollWidth - sc.clientWidth, wide: wide.slice(0, 4) };
        }""")
        if r["h"] > 1 or r["wide"]:
            bad.append((s, r))
    print("360 溢出:", "全部 ok" if not bad else bad)
    print("console errors:", errs)
    b.close()
