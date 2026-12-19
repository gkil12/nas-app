"""导航玻璃与胶囊的回归检查（与 shot.py / verify.py / themed.py 并列）。

断言四件事：胶囊与选中项四边重合、位移有拉伸、三档材质（玻璃/深色/低动效）都对、
两块玻璃同宽同圆角。这些在截图上都不容易看出来，只能量。
"""
import os
from playwright.sync_api import sync_playwright

URL = "file:///D:/code/nas_app/docs/ui-design/prototype.html"
EXE = os.environ.get("NAS_CHECK_CHROMIUM") or next((p for p in (r"C:\Program Files\Google\Chrome\Application\chrome.exe", r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe") if os.path.exists(p)), os.path.expanduser("~/AppData/Local/ms-playwright/chromium-1228/chrome-win64/chrome.exe"))
fail = []


def align(pg):
    return pg.evaluate("""() => {
      const n = document.querySelector('.nav:not([hidden])');
      const p = n.querySelector('.nv-pill'), b = n.querySelector('.nv[aria-selected="true"]');
      const a = p.getBoundingClientRect(), c = b.getBoundingClientRect();
      return {dx: +(a.left - c.left).toFixed(2), dy: +(a.top - c.top - 2).toFixed(2),
              dw: +(a.width - c.width).toFixed(2), dh: +(a.height - (c.height - 4)).toFixed(2),
              n: n.querySelectorAll('.nv').length};
    }""")


with sync_playwright() as p:
    br = p.chromium.launch(executable_path=EXE)
    pg = br.new_page(viewport={"width": 1440, "height": 980})
    pg.goto(URL, wait_until="load")
    pg.wait_for_timeout(650)

    a = align(pg)
    if (a["dx"], a["dy"], a["dw"], a["dh"]) != (0, 0, 0, 0):
        fail.append(f"管理员导航胶囊与选中项不重合: {a}")

    # 位移要有拉伸：查动画的中间关键帧，不抓帧（click 的可操作性等待会错过那 100ms）
    kf = pg.evaluate("""() => {
      const p = document.querySelector('.nav:not([hidden]) .nv-pill');
      document.querySelector('.nv[data-tab="inbox"]').click();
      const a = p.getAnimations()[0];
      if (!a) return {n: 0};
      const keys = a.effect.getKeyframes();
      const mid = keys[Math.floor(keys.length / 2)].transform || '';
      return {n: keys.length, mid, dur: a.effect.getTiming().duration};
    }""")
    import re
    m = re.search(r"scaleX\(([0-9.]+)\)", kf["mid"])
    if kf["n"] != 3 or not m or not (1.02 <= float(m.group(1)) <= 1.16):
        fail.append(f"胶囊位移没有拉伸关键帧: {kf}")
    pg.wait_for_timeout(500)
    if align(pg)["dx"] != 0:
        fail.append("胶囊落位后与选中项不重合")

    # 换身份：3 项导航也要重合，且胶囊不做飞行动画
    pg.click('#screens button[data-go="m-backup"]')
    pg.wait_for_timeout(520)
    a3 = align(pg)
    if a3["n"] != 3 or (a3["dx"], a3["dw"]) != (0, 0):
        fail.append(f"成员导航胶囊不对: {a3}")

    # 材质三档（迷你条只在媒体/文件屏出现，要先切过去才量得到）
    pg.click('#screens button[data-go="files"]')
    pg.wait_for_timeout(450)
    mats = pg.evaluate("""() => {
      const n = document.querySelector('.nav:not([hidden])');
      const m = document.querySelector('.mini');
      const cs = getComputedStyle(n), cm = getComputedStyle(m);
      const b1 = n.getBoundingClientRect(), b2 = m.getBoundingClientRect();
      return {navBg: cs.backgroundColor, navBlur: cs.backdropFilter || 'none',
              miniBg: cm.backgroundColor, miniBlur: cm.backdropFilter || 'none',
              sameWidth: Math.abs(b1.left - b2.left) < .5 && Math.abs(b1.right - b2.right) < .5,
              sameRadius: cm.borderTopLeftRadius === cs.borderTopLeftRadius};
    }""")
    if "0.8" not in mats["navBg"] or "blur" not in mats["navBlur"]:
        fail.append(f"浅色导航不是 80% 玻璃: {mats}")
    if not mats["sameWidth"] or not mats["sameRadius"]:
        fail.append(f"迷你条与导航未同宽同圆角: {mats}")

    pg.click('#themeSeg button[data-theme="simple"]')
    pg.wait_for_timeout(400)
    simple = pg.evaluate("""() => { const cs = getComputedStyle(document.querySelector('.nav:not([hidden])'));
      return {bg: cs.backgroundColor, bf: cs.backdropFilter || 'none'}; }""")
    if simple["bf"] != "none" or "255, 255, 255" not in simple["bg"]:
        fail.append(f"低动效档没有退回实色: {simple}")

    pg.click('#themeSeg button[data-theme="dark"]')
    pg.wait_for_timeout(400)
    dark = pg.evaluate("""() => { const cs = getComputedStyle(document.querySelector('.nav:not([hidden])'));
      return {bg: cs.backgroundColor, paper: getComputedStyle(document.documentElement)
        .getPropertyValue('--paper').trim()}; }""")
    if dark["paper"].upper() == "#FFFFFF":
        fail.append(f"深色没生效（--paper 仍是白）: {dark}")

    br.close()

print("导航检查:", "全通" if not fail else "失败")
for f in fail:
    print(" -", f)

# 以前这个脚本无论结果如何都退出 0，挂到 runall.py 或 CI 里就永远「通过」。
raise SystemExit(1 if fail else 0)
