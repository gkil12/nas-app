import os
from playwright.sync_api import sync_playwright

URL = "file:///D:/code/nas_app/docs/ui-design/prototype.html"
OUT = "D:/code/nas_app/docs/ui-design/_shots"
EXE = os.path.expanduser("~/AppData/Local/ms-playwright/chromium-1228/chrome-win64/chrome.exe")
SCREENS = ["dash", "dash-off", "photos", "album", "photos-empty", "videos", "music", "files",
           "file-detail", "viewer", "video", "music-now", "inbox", "inbox-empty",
           "inbox-new", "me", "m-backup", "m-join", "m-content", "share", "share-lock", "share-end"]

with sync_playwright() as p:
    b = p.chromium.launch(executable_path=EXE, args=["--force-color-profile=srgb"])
    pg = b.new_page(viewport={"width": 1440, "height": 980}, device_scale_factor=2)
    errs = []
    pg.on("console", lambda m: errs.append(m.text) if m.type == "error" else None)
    pg.on("pageerror", lambda e: errs.append(str(e)))
    pg.goto(URL, wait_until="load")
    pg.wait_for_timeout(600)
    phone = pg.locator(".phone")
    fail = []

    for s in SCREENS:
        pg.click(f'#screens button[data-go="{s}"]')
        pg.wait_for_timeout(240)
        cur = pg.evaluate("() => document.querySelector('.scr.on, .vs.on, .pw.on').dataset.scr")
        if cur != s:
            fail.append(f"screen {s} != {cur}")

    pg.click('#screens button[data-go="dash"]'); pg.wait_for_timeout(200)
    a = pg.evaluate("() => [...document.querySelectorAll('.nav:not([hidden]) .nv')].length")
    pg.click('#screens button[data-go="m-backup"]'); pg.wait_for_timeout(200)
    m = pg.evaluate("() => [...document.querySelectorAll('.nav:not([hidden]) .nv')].length")
    if (a, m) != (5, 3):
        fail.append(f"nav counts admin={a} member={m}")

    pg.click('#screens button[data-go="inbox"]'); pg.wait_for_timeout(240)
    btn = pg.locator('[data-expand]').first
    btn.click(); pg.wait_for_timeout(200)
    t1 = btn.inner_text().strip()
    chev = btn.locator('svg.chev').count()
    btn.click(); pg.wait_for_timeout(200)
    t2 = btn.inner_text().strip()
    if not (t1 == "收起管理" and t2 == "管理与文件" and chev == 1):
        fail.append(f"expand t1={t1} t2={t2} chev={chev}")

    pg.click('#screens button[data-go="inbox-new"]'); pg.wait_for_timeout(240)
    pg.fill("#f3", "12")
    pg.click("#saveInvite"); pg.wait_for_timeout(240)
    if not pg.locator("#e3").evaluate("el => el.classList.contains('show')"):
        fail.append("form 未报错")
    pg.fill("#f3", "4821")
    pg.click("#saveInvite"); pg.wait_for_timeout(320)
    if pg.evaluate("() => document.querySelector('.scr.on').dataset.scr") != "inbox":
        fail.append("表单通过后未跳回收件")

    # 照片库：网格点开 → 预览定位正确 → 左右翻页 → 胶片条跳转
    pg.click('#screens button[data-go="photos"]'); pg.wait_for_timeout(260)
    cells = pg.locator(".scr.on .pc").count()
    pg.locator('.scr.on .pc[data-ph="4"]').click(); pg.wait_for_timeout(300)
    if pg.evaluate("() => document.getElementById('vsIdx').textContent") != "5 / 6":
        fail.append("点第 5 张未定位到 5 / 6")
    if pg.evaluate("() => document.getElementById('vsName').textContent") != "IMG_2302.HEIC":
        fail.append("预览文件名不对")
    pg.locator('.zone.next').click(); pg.wait_for_timeout(220)
    pg.locator('.zone.next').click(); pg.wait_for_timeout(220)
    if pg.evaluate("() => document.getElementById('vsIdx').textContent") != "1 / 6":
        fail.append("右翻两张未回卷到 1 / 6")
    pg.locator('.zone.prev').click(); pg.wait_for_timeout(220)
    if pg.evaluate("() => document.getElementById('vsIdx').textContent") != "6 / 6":
        fail.append("左翻未回卷到 6 / 6")
    pg.locator('#vsFilm b:nth-child(2)').click(); pg.wait_for_timeout(220)
    if pg.evaluate("() => document.getElementById('vsIdx').textContent") != "2 / 6":
        fail.append("胶片条跳转失败")
    if pg.locator('#vsFilm b[aria-current="true"]').count() != 1:
        fail.append("胶片条高亮不唯一")
    pg.click('.vs .close'); pg.wait_for_timeout(240)
    # 相册内页：网格可点、返回照片
    pg.click('#screens button[data-go="album"]'); pg.wait_for_timeout(240)
    if pg.locator(".scr.on .agrid .cell").count() != 6:
        fail.append("相册内页格子数不是 6")
    pg.locator('.scr.on .agrid .cell[data-ph="3"]').click(); pg.wait_for_timeout(280)
    if pg.evaluate("() => document.getElementById('vsIdx').textContent") != "4 / 6":
        fail.append("相册内页点开未定位 4 / 6")
    pg.click('.vs .close'); pg.wait_for_timeout(200)
    if pg.evaluate("() => document.querySelector('.scr.on').dataset.scr") != "album":
        fail.append("关闭预览未回到相册")
    if cells != 6:
        fail.append(f"照片网格卡片数 {cells} != 6")

    # —— 媒体：三段控件互切、迷你条显隐 ——
    pg.click('#screens button[data-go="photos"]'); pg.wait_for_timeout(240)
    pg.click('.scr.on .mseg button[data-go="videos"]'); pg.wait_for_timeout(280)
    if pg.evaluate("() => document.querySelector('.scr.on').dataset.scr") != "videos":
        fail.append("照片屏点视频分段未切到视频库")
    picked = pg.evaluate("""() => [...document.querySelectorAll('.scr.on .mseg button')]
                      .filter(b => b.getAttribute('aria-pressed')==='true')
                      .map(b => b.dataset.go)""")
    if picked != ["videos"]:
        fail.append(f"分段控件选中态不是唯一 videos: {picked}")
    if pg.evaluate("() => getComputedStyle(document.querySelector('.mini')).display") == "none":
        fail.append("视频库未显示迷你播放条")

    pg.locator('.scr.on .vc').first.click(); pg.wait_for_timeout(300)
    if pg.evaluate("() => document.querySelector('.pw.on').dataset.scr") != "video":
        fail.append("点视频卡未进播放器")
    pg.click('#vPlay'); pg.wait_for_timeout(150)
    if pg.evaluate("() => document.querySelector('#vPlay use').getAttribute('href')") != "#i-play":
        fail.append("视频暂停后图标未变播放")
    pg.click('#vPlay'); pg.wait_for_timeout(200)
    cur0 = pg.evaluate("() => document.getElementById('vCur').textContent")
    pg.wait_for_timeout(2200)
    cur1 = pg.evaluate("() => document.getElementById('vCur').textContent")
    if cur0 == cur1:
        fail.append(f"播放中进度未前进 {cur0}")
    pg.click('.pw[data-scr="video"] .close'); pg.wait_for_timeout(300)
    if pg.evaluate("() => document.querySelector('.scr.on').dataset.scr") != "videos":
        fail.append("关闭视频播放器未回到视频库")

    pg.click('.scr.on .mseg button[data-go="music"]'); pg.wait_for_timeout(280)
    if pg.locator('.scr.on .au-h .disc').count() != 1:
        fail.append("音乐库缺少正播放唱片")
    pg.locator('.scr.on .au-h').click(); pg.wait_for_timeout(320)
    if pg.evaluate("() => document.querySelector('.pw.on').dataset.scr") != "music-now":
        fail.append("点正播放卡未进音乐播放页")
    if pg.locator('.pw.on .pw-meta b').inner_text().strip() != "夜航":
        fail.append("音乐播放页曲名不对")
    pg.click('#mPlay'); pg.wait_for_timeout(150)
    if pg.evaluate("() => document.querySelector('#mPlay use').getAttribute('href')") != "#i-play":
        fail.append("音乐暂停图标未切换")
    pg.click('.pw[data-scr="music-now"] .close'); pg.wait_for_timeout(300)
    if pg.evaluate("() => document.querySelector('.scr.on').dataset.scr") != "music":
        fail.append("关闭音乐播放页未回音乐库")

    pg.click('.nv[data-tab="files"]'); pg.wait_for_timeout(280)
    if pg.evaluate("() => document.querySelector('.scr.on').dataset.scr") != "files":
        fail.append("导航文件键未进文件库")
    if pg.locator('.scr.on .flr').count() < 6:
        fail.append("文件行少于 6")
    pg.locator('.scr.on .flr[data-go="file-detail"]').first.click(); pg.wait_for_timeout(280)
    if pg.evaluate("() => document.querySelector('.scr.on').dataset.scr") != "file-detail":
        fail.append("点文件行未进详情")
    if pg.locator('.scr.on .lr.dgr').count() != 1:
        fail.append("详情页危险动作行不是 1")
    pg.locator('.scr.on .hd .ib[data-go="files"]').click(); pg.wait_for_timeout(280)
    if pg.evaluate("() => document.querySelector('.scr.on').dataset.scr") != "files":
        fail.append("详情返回未回文件库")
    pg.click('.nv[data-tab="media"]'); pg.wait_for_timeout(280)
    if pg.evaluate("() => document.querySelector('.scr.on').dataset.scr") != "photos":
        fail.append("导航媒体键未回照片屏")

    pg.click('#screens button[data-go="dash"]'); pg.wait_for_timeout(240)
    if pg.evaluate("() => getComputedStyle(document.querySelector('.mini')).display") != "none":
        fail.append("看板上出现了迷你播放条")

    for th in ["minimal", "nature", "warm", "wedding"]:
        pg.click(f'#thSeg [data-th="{th}"]'); pg.wait_for_timeout(120)
        v = pg.get_attribute("html", "data-th")
        if v != th:
            fail.append(f"th {th} -> {v}")
    for st, theme, mat in [("dark", "dark", "glass"), ("simple", "light", "simple"), ("light", "light", "glass")]:
        pg.click(f'#themeSeg button[data-theme="{st}"]'); pg.wait_for_timeout(160)
        got = pg.evaluate("() => [document.documentElement.dataset.theme, document.documentElement.dataset.mat]")
        if got != [theme, mat]:
            fail.append(f"mat {st} -> {got}")

    for st in ["narrow", "login", "wide"]:
        pg.click(f'#admSeg [data-adm="{st}"]'); pg.wait_for_timeout(220)
        if pg.evaluate("() => document.getElementById('adm').dataset.auth") not in ("ok", "login"):
            fail.append(f"adm {st}")
    for th in ["nature", "warm", "wedding", "minimal"]:
        pg.click(f'#admTheme [data-th="{th}"]'); pg.wait_for_timeout(120)
        if pg.get_attribute("html", "data-th") != th:
            fail.append(f"th {th}")

    pg.click('#thSeg [data-th="nature"]')
    pg.click('#screens button[data-go="dash"]'); pg.wait_for_timeout(400)
    pg.locator(".admin-wrap").scroll_into_view_if_needed(); pg.wait_for_timeout(300)
    pg.screenshot(path=f"{OUT}/final-desk.png")
    phone.screenshot(path=f"{OUT}/final-dash.png")

    print("交互断言:", "全通" if not fail else fail)
    print("console errors:", errs)
    b.close()
