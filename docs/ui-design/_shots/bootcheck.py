"""H5 Chromium acceptance for the boot splash (启动动画) and app icons.

    python bootcheck.py --report .workbuddy/artifacts/boot-current.json

Self-contained: serves the current `client/dist/build/h5` from a random port on
127.0.0.1. No NAS is needed — the splash is dismissed by the startup gate, which
opens even when there is nothing to connect to, and that is exactly the case
worth testing.

What it actually proves (each line is read back from the live DOM, not guessed):

  ① 幕布真的出现，几何上盖满视口，而且不吞事件（pointer-events: none）
  ② 动画在跑（computed animationName 不是 none）—— 静态图不算"启动动画"
  ③ 门一开就走；启动慢的时候也不超过 2.8 秒的硬上限；用户点一下就立刻交棒
  ④ 消失后 DOM 里不残留全屏层（残留会吃掉 App 端的触摸）
  ⑤ `?nosplash=1` 一进来就是最终界面（截图/自动化要用）
  ⑥ 系统「减弱动态效果」下仍然只做淡入淡出，不播脉冲与呼吸
  ⑦ 图标资源真的能取到（favicon 200、图标是方块且 iOS 那套不带 alpha）

Exit code is 0 only when every check passes; the JSON report keeps the numbers.
"""

import argparse
import json
import os
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import sys
import threading
import time

from PIL import Image
from playwright.sync_api import sync_playwright

EXE = os.path.expanduser("~/AppData/Local/ms-playwright/chromium-1228/chrome-win64/chrome.exe")
ROOT = Path(__file__).resolve().parents[3]
H5 = ROOT / "client/dist/build/h5"
ICONS = ROOT / "client/src/static/app-icons"

# main.ts 的 MAX_VISIBLE_MS（2800）+ 淡出（300）+ 摘除（40）。留 400ms 余量。
SPLASH_DEADLINE_MS = 3600

try:
    sys.stdout.reconfigure(encoding="utf-8")
except (AttributeError, ValueError):
    pass


class QuietHandler(SimpleHTTPRequestHandler):
    def log_message(self, *args):  # noqa: D401 - 静态服务的日志全是噪音
        pass


class StaticServer:
    def __init__(self):
        handler = partial(QuietHandler, directory=str(H5))
        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), handler)
        self.port = self.httpd.server_address[1]
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)

    @property
    def url(self):
        return f"http://127.0.0.1:{self.port}"

    def __enter__(self):
        self.thread.start()
        return self

    def __exit__(self, *exc):
        self.httpd.shutdown()
        self.httpd.server_close()


class Report:
    def __init__(self, path):
        self.path = Path(path)
        self.rows = []
        self.errors = []

    def check(self, name, ok, detail=None):
        self.rows.append({"name": name, "pass": bool(ok), "detail": detail})
        mark = "PASS" if ok else "FAIL"
        extra = "" if detail in (None, "", True) else f"  {detail}"
        print(f"[{mark}] {name}{extra}")
        return ok

    def finish(self, **extra):
        passed = sum(1 for r in self.rows if r["pass"])
        failed = len(self.rows) - passed
        report = {
            "time": time.strftime("%Y-%m-%d %H:%M:%S"),
            "passed": passed,
            "failed": failed,
            "checks": self.rows,
            "browserErrors": self.errors,
            **extra,
        }
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.path.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
        print(f"\n结果：{passed}/{len(self.rows)} 通过，失败 {failed}")
        return 0 if failed == 0 else 1


PROBE = """() => {
  const el = document.getElementById('boot-splash');
  if (!el) return { present: false };
  const card = el.querySelector('.boot-card');
  const title = el.querySelector('.boot-title');
  const hint = el.querySelector('.boot-hint');
  const ring = el.querySelector('.boot-ring');
  const cs = card ? getComputedStyle(card) : null;
  const glyph = el.querySelector('.boot-glyph');
  const box = (node) => node ? node.getBoundingClientRect() : null;
  const c = box(card);
  const t = box(title);
  const hit = c ? document.elementFromPoint(c.left + c.width / 2, c.top + c.height / 2) : null;
  return {
    present: true,
    leaving: el.dataset.leaving || '',
    opacity: +getComputedStyle(el).opacity,
    cardAnimation: cs ? cs.animationName : '',
    cardImage: cs ? cs.backgroundImage : '',
    glyph: !!glyph && !!glyph.querySelector('path') && glyph.getBoundingClientRect().width > 40,
    brandTitle: document.title,
    title: title ? title.textContent.trim() : '',
    hint: hint ? hint.textContent.trim() : '',
    ringShown: ring ? getComputedStyle(ring).display !== 'none' : false,
    card: c ? { left: +c.left.toFixed(1), top: +c.top.toFixed(1), width: +c.width.toFixed(1), height: +c.height.toFixed(1) } : null,
    titleTop: t ? +t.top.toFixed(1) : null,
    hitIsSplash: !!hit && (hit === el || el.contains(hit)),
    pointerEvents: getComputedStyle(el).pointerEvents,
    covers: (() => {
      const r = el.getBoundingClientRect();
      return Math.abs(r.left) < 1 && Math.abs(r.top) < 1
        && Math.abs(r.width - innerWidth) < 1 && Math.abs(r.height - innerHeight) < 1;
    })(),
    viewport: { w: innerWidth, h: innerHeight },
    centerShift: c ? +Math.abs((c.left + c.width / 2) - innerWidth / 2).toFixed(1) : null,
  };
}"""


def seed_profile(page, url=""):
    """种一个「连不上的 NAS」档案：用来验证启动慢时幕布也会按时交棒。"""
    page.evaluate(
        """(cfg) => {
          const now = Date.now();
          localStorage.setItem('nas.session.v1', JSON.stringify({
            token: 'boot-check-token', expiresAt: now + 3600e3, tokenPrefix: 'ui', issuedAt: now,
          }));
          localStorage.setItem('nas.profile.v1', JSON.stringify({
            id: 'boot', name: '慢速 NAS', lanUrl: cfg.lan, wanUrl: '', token: 'boot-check-token',
          }));
        }""",
        {"lan": url},
    )


def scenario_cold(browser, base, report):
    page = browser.new_page(viewport={"width": 390, "height": 844}, device_scale_factor=2)
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    started = time.time()
    page.goto(base + "/", wait_until="commit")
    try:
        page.wait_for_selector("#boot-splash", timeout=2500)
    except Exception:
        report.check("① 冷启动出现幕布", False, "2.5s 内没找到 #boot-splash")
        page.close()
        return

    seen = page.evaluate(PROBE)
    report.check("① 冷启动出现幕布", seen["present"], seen.get("card"))
    report.check("② 品牌徽章画在幕布上（内联 SVG，不是空壳）",
                 seen.get("glyph", False) and "gradient(" in (seen["cardImage"] or ""),
                 {"glyph": seen.get("glyph"), "background": (seen["cardImage"] or "")[:80]})
    report.check("② 动画在跑（animationName 非 none）", "boot-card-in" in (seen["cardAnimation"] or ""),
                 seen["cardAnimation"])
    report.check("② 标题与说明是 v4 拾光文案",
                 seen["title"] == "拾光" and seen["hint"] == "把值得记住的，留在家里",
                 f'{seen["title"]} / {seen["hint"]}')
    report.check("② 产品名仍是 NAS 同步（document.title）", seen.get("brandTitle") == "NAS 同步",
                 seen.get("brandTitle"))
    report.check("② 幕布盖住视口（几何覆盖，不靠命中）", seen["covers"], seen["viewport"])
    # 幕布是"盖着看"而不是"挡着点"：pointer-events: none 才能保证用户/脚本的第一次
    # 触摸不被吞（bootSplash.ts 在 document 上监听，一有输入立刻交棒）。
    report.check("② 幕布不吞事件（pointer-events: none）", seen["pointerEvents"] == "none",
                 {"pointerEvents": seen["pointerEvents"], "hitIsSplash": seen["hitIsSplash"]})
    report.check("② 图标水平居中（偏差 <2px）",
                 (seen["centerShift"] if seen["centerShift"] is not None else 99) < 2, seen["centerShift"])
    report.check("② 标题在图标下方", (seen["titleTop"] or 0) > (seen["card"]["top"] + seen["card"]["height"]),
                 f'card.bottom={seen["card"]["top"] + seen["card"]["height"]:.1f} title.top={seen["titleTop"]}')

    # 时序要真的跑完：说明与短横线是最后两拍，它们到位才说明动画不是"卡在第一帧"。
    # 这一等也顺便把截图挪到成片的时刻 —— 早帧截图看起来像"文字没显示"。
    try:
        page.wait_for_function("""() => {
          const el = document.getElementById('boot-splash');
          if (!el) return false;
          const hint = el.querySelector('.boot-hint');
          const rule = el.querySelector('.boot-rule');
          return !!hint && +getComputedStyle(hint).opacity > 0.9
            && !!rule && rule.getBoundingClientRect().width > 40
            && getComputedStyle(rule).transform !== 'matrix(0, 0, 0, 1, 0, 0)';
        }""", timeout=1500)
        report.check("② 说明与短横线按时序出现（动画跑完一轮）", True)
    except Exception:
        report.check("② 说明与短横线按时序出现（动画跑完一轮）", False, "1.5s 内没等到 hint/rule 到位")

    page.screenshot(path=str(Path(__file__).resolve().parent / "boot-splash.png"))

    try:
        page.wait_for_function("() => !document.getElementById('boot-splash')", timeout=6000)
        gone_ms = int((time.time() - started) * 1000)
        report.check("③ 门开后幕布摘除", True, f"{gone_ms}ms")
        report.check("③ 摘除时间在上限内", gone_ms < SPLASH_DEADLINE_MS, f"{gone_ms}ms < {SPLASH_DEADLINE_MS}ms")
    except Exception:
        report.check("③ 门开后幕布摘除", False, "6s 内仍在 DOM 里")

    left = page.evaluate("""() => ({
      splash: !!document.getElementById('boot-splash'),
      fixed: [...document.body.children].filter((n) => getComputedStyle(n).position === 'fixed').length,
      text: (document.body.innerText || '').slice(0, 40),
    })""")
    report.check("④ 不残留全屏层", not left["splash"] and left["fixed"] == 0, left)
    report.check("④ 页面本身有内容（幕布下不是白板）", len(left["text"]) > 0, left["text"])
    report.check("⑤ 冷启动无脚本异常", not errors, errors[:2])
    page.close()


def scenario_nosplash(browser, base, report):
    page = browser.new_page(viewport={"width": 390, "height": 844})
    page.goto(base + "/?nosplash=1", wait_until="domcontentloaded")
    page.wait_for_timeout(600)
    seen = page.evaluate(PROBE)
    report.check("⑤ ?nosplash=1 直接进最终界面", not seen["present"], seen)
    page.close()


def scenario_slow(browser, base, report):
    """连不上的 NAS：探测要跑满超时，幕布必须自己按时交棒。"""
    page = browser.new_page(viewport={"width": 390, "height": 844})
    page.goto(base + "/", wait_until="commit")
    page.wait_for_selector("#boot-splash", timeout=2500)
    seed_profile(page, "http://10.255.255.1:8733")  # 黑洞地址：TCP 不会立刻拒
    started = time.time()
    page.reload(wait_until="commit")
    try:
        page.wait_for_selector("#boot-splash", timeout=2500)
    except Exception:
        report.check("③ 慢启动时幕布仍出现", False, "刷新后 2.5s 内没看到幕布")
        page.close()
        return
    try:
        page.wait_for_function("() => !document.getElementById('boot-splash')", timeout=8000)
        gone_ms = int((time.time() - started) * 1000)
        report.check("③ 慢启动也没拖过上限", gone_ms < SPLASH_DEADLINE_MS, f"{gone_ms}ms")
    except Exception:
        report.check("③ 慢启动也没拖过上限", False, "8s 内仍在 DOM 里")
    page.close()


def scenario_reduced(browser, base, report):
    page = browser.new_page(viewport={"width": 390, "height": 844})
    page.emulate_media(reduced_motion="reduce")
    page.goto(base + "/", wait_until="commit")
    page.wait_for_selector("#boot-splash", timeout=2500)
    seen = page.evaluate(PROBE)
    report.check("⑥ 减弱动态效果时不播动画",
                 seen["cardAnimation"] in ("none", "") and not seen["ringShown"],
                 {"animation": seen["cardAnimation"], "ring": seen["ringShown"]})
    report.check("⑥ 减弱动态效果下内容仍可见", seen["opacity"] >= 0.99, seen["opacity"])
    try:
        page.wait_for_function("() => !document.getElementById('boot-splash')", timeout=6000)
        report.check("⑥ 减弱动态效果下仍会摘除", True)
    except Exception:
        report.check("⑥ 减弱动态效果下仍会摘除", False)
    page.close()


def check_icons(report):
    """图标文件本身的体检：尺寸、方块、iOS 无 alpha。"""
    expected_android = {"mdpi": 48, "hdpi": 72, "xhdpi": 96, "xxhdpi": 144, "xxxhdpi": 192}
    sizes = {}
    for name, px in expected_android.items():
        path = ICONS / f"icon-{name}.png"
        im = Image.open(path)
        sizes[name] = im.size
        report.check(f"⑦ Android {name} 是 {px}×{px}",
                     im.size == (px, px), im.size)

    bad_alpha = [
        p.name for p in sorted(ICONS.glob("icon-ios-*.png"))
        if Image.open(p).mode in ("RGBA", "LA", "P")
    ]
    report.check("⑦ iOS 那套不带 alpha（App Store 会拒收）", not bad_alpha, bad_alpha)
    appstore = Image.open(ICONS / "icon-ios-1024.png")
    report.check("⑦ App Store 图标是 1024×1024", appstore.size == (1024, 1024), appstore.size)

    splash = Image.open(ICONS / "splash-xxhdpi.png")
    report.check("⑦ 启动图是 1080×1882（屏幕高 − 状态栏）", splash.size == (1080, 1882), splash.size)
    # 启动图的四个角应当是纸底色，不该是白 —— 那说明旧版蓝底/白底没换掉
    corner = splash.convert("RGB").getpixel((4, 4))
    report.check("⑦ 启动图底色是暖纸色", corner == (241, 244, 234), corner)

    favicon = ICONS / "favicon-32.png"
    report.check("⑦ favicon 存在且为 32×32", favicon.exists() and Image.open(favicon).size == (32, 32))
    return sizes


def check_served(browser, base, report):
    page = browser.new_page()
    resp = page.goto(base + "/static/app-icons/favicon-32.png")
    report.check("⑦ 构建产物里能取到 favicon", resp is not None and resp.status == 200,
                 resp.status if resp else None)
    page.goto(base + "/", wait_until="domcontentloaded")
    link = page.evaluate("""() => {
      const l = document.querySelector('link[rel="icon"]');
      const t = document.querySelector('meta[name="theme-color"]');
      return { icon: l ? l.getAttribute('href') : '', theme: t ? t.content : '' };
    }""")
    report.check("⑦ index.html 声明了 favicon 与 theme-color",
                 "favicon-32" in link["icon"] and link["theme"] == "#f1f4ea", link)
    page.close()


def scenario_tap(browser, base, report):
    """点一下就交棒：用户先动手时不该硬等 850ms 保底。

    幕布是 `pointer-events: none`，这一击其实落在下面的页面上；`bootSplash.ts` 监听的是
    document 的 pointerdown（capture/passive/once），收到就 `dismiss(true)` 立刻淡出。
    """
    page = browser.new_page(viewport={"width": 390, "height": 844}, device_scale_factor=2)
    started = time.time()
    page.goto(base + "/", wait_until="commit")
    try:
        page.wait_for_selector("#boot-splash", timeout=2500)
    except Exception:
        report.check("② 点一下就交棒（不等 850ms 保底）", False, "2.5s 内没找到 #boot-splash")
        page.close()
        return
    # 底部中央：落在 tab 栏上，最坏也只是切一个 tab，不影响"幕布是否按时摘除"的判定
    page.mouse.click(195, 830)
    try:
        page.wait_for_selector("#boot-splash", state="detached", timeout=5000)
        gone = (time.time() - started) * 1000
        report.check("② 点一下就交棒（不等 850ms 保底）", gone < 1100, f"{gone:.0f}ms（自然路径约 1298ms）")
    except Exception:
        report.check("② 点一下就交棒（不等 850ms 保底）", False, "点了 5s 还没摘除")
    page.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--chromium", default=EXE)
    parser.add_argument("--report", default=str(ROOT / ".workbuddy/artifacts/boot-current.json"))
    args = parser.parse_args()

    if not H5.exists():
        print(f"找不到构建产物：{H5}（先 npm --prefix client run build:h5）")
        return 2

    report = Report(args.report)
    icons = check_icons(report)
    with StaticServer() as server, sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=args.chromium, args=["--disable-background-timer-throttling"])
        try:
            scenario_cold(browser, server.url, report)
            scenario_tap(browser, server.url, report)
            scenario_nosplash(browser, server.url, report)
            scenario_slow(browser, server.url, report)
            scenario_reduced(browser, server.url, report)
            check_served(browser, server.url, report)
        finally:
            browser.close()
    return report.finish(browserVersion="chromium", iconSizes=icons)


if __name__ == "__main__":
    sys.exit(main())
