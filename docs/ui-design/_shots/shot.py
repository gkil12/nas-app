import sys, os
from playwright.sync_api import sync_playwright

URL = "file:///D:/code/nas_app/docs/ui-design/prototype.html"
OUT = "D:/code/nas_app/docs/ui-design/_shots"
os.makedirs(OUT, exist_ok=True)
EXE = os.path.expanduser("~/AppData/Local/ms-playwright/chromium-1228/chrome-win64/chrome.exe")

with sync_playwright() as p:
    b = p.chromium.launch(executable_path=EXE, args=["--force-color-profile=srgb"])
    # 1) 桌面 1440
    pg = b.new_page(viewport={"width": 1440, "height": 980}, device_scale_factor=2)
    pg.goto(URL, wait_until="load")
    pg.wait_for_timeout(700)
    pg.screenshot(path=f"{OUT}/01-desk-light.png", full_page=False)

    # 2) 逐屏截手机画布（只看手机）
    phone = pg.locator(".phone")
    screens = ["dash", "dash-off", "photos", "album", "photos-empty", "videos",
               "music", "files", "file-detail", "viewer", "video", "music-now",
               "inbox", "inbox-empty", "inbox-new", "me", "m-backup", "m-join",
               "m-content", "share", "share-lock", "share-end"]
    for s in screens:
        pg.click(f'#screens button[data-go="{s}"]')
        pg.wait_for_timeout(420)
        phone.screenshot(path=f"{OUT}/sc-{s}.png")

    # 3) 深色 + 简化
    for name, sel in [("dark", 'button[data-theme="dark"]'), ("simple", 'button[data-theme="simple"]')]:
        pg.click(f"#themeSeg {sel}")
        pg.click('#screens button[data-go="dash"]')
        pg.wait_for_timeout(500)
        phone.screenshot(path=f"{OUT}/mat-{name}.png")
    pg.click('#themeSeg button[data-theme="light"]')

    # 4) admin 三态
    for st, sel in [("wide", 'button[data-adm="wide"]'),
                    ("narrow", 'button[data-adm="narrow"]'),
                    ("login", 'button[data-adm="login"]')]:
        pg.click(f"#admSeg {sel}")
        pg.wait_for_timeout(500)
        pg.locator("#adm").screenshot(path=f"{OUT}/adm-{st}.png")

    # 5) 360px 窄屏溢出检查（真机满宽模式）
    pg2 = b.new_page(viewport={"width": 360, "height": 780}, device_scale_factor=2)
    pg2.goto(URL, wait_until="load")
    pg2.wait_for_timeout(600)
    report = []
    for s in screens:
        pg2.click(f'#screens button[data-go="{s}"]')
        pg2.wait_for_timeout(320)
        r = pg2.evaluate("""() => {
            const el = document.querySelector('.app');
            const sc = document.getElementById('scroll');
            const doc = document.documentElement;
            const wide = [];
            document.querySelectorAll('.scr.on *, .vs.on *, .pw.on *').forEach(n => {
                // 横滑容器（相册集 / 视频横滑 / 歌单 / 胶片条 / 同目录列表）越界是设计意图
                if (n.closest('.albums') || n.closest('.vs .film') || n.closest('.vrow') ||
                    n.closest('.plrow') || n.closest('.pw-list')) return;
                const b = n.getBoundingClientRect();
                if (b.width > 0 && (b.right > el.getBoundingClientRect().right + 1 ||
                                    b.left < el.getBoundingClientRect().left - 1)) {
                    wide.push(n.className.toString().slice(0, 40) + ' @' + Math.round(b.right));
                }
            });
            return { hOver: sc.scrollWidth > sc.clientWidth + 1,
                     docOver: doc.scrollWidth > doc.clientWidth + 1,
                     wide: wide.slice(0, 6) };
        }""")
        report.append((s, r))
    pg2.locator(".phone").screenshot(path=f"{OUT}/w360-dash.png")
    b.close()

print("=== 360px 溢出检查 ===")
for s, r in report:
    flag = "OVER" if (r["hOver"] or r["docOver"] or r["wide"]) else "ok  "
    print(f"{flag} {s:14s} scroll={r['hOver']} doc={r['docOver']} {r['wide']}")
print("shots ->", OUT)
