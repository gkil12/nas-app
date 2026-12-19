"""Verify the first-run walkthrough (3 steps) in a real browser.

    python onboardcheck.py

Serves the built H5 from `client/dist/build/h5` on a random port and drives it with
Chromium. The walkthrough needs no NAS at all — that is the point: a brand-new user
has nothing but a phone, and every step must work before any connection exists.
Nothing here writes anywhere except the browser's own localStorage.
"""

import argparse
import asyncio
import json
import os
import sys
import threading
import time
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from playwright.async_api import async_playwright

try:
    sys.stdout.reconfigure(encoding="utf-8")
except (AttributeError, ValueError):
    pass

ROOT = Path(__file__).resolve().parents[3]
H5 = ROOT / "client" / "dist" / "build" / "h5"
REPORT = ROOT / ".workbuddy" / "artifacts" / "onboardcheck-final.json"
CHROME = os.environ.get("NAS_CHECK_CHROMIUM") or next((p for p in (r"C:\Program Files\Google\Chrome\Application\chrome.exe", r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe") if os.path.exists(p)), os.path.expanduser("~/AppData/Local/ms-playwright/chromium-1228/chrome-win64/chrome.exe"))

HOME = "#/pages/index/index"
ONBOARD = "#/pages/onboard/index"
# uni 的 reLaunch 回到首页时会把 hash 归一成 `#/`，两种写法都算回到首页
HOME_HASHES = ["#/", HOME]
AT_HOME = "() => ['#/', '#/pages/index/index'].includes(location.hash)"
FLAG = "nas.onboard.v1"

STEP1 = "把家里的存储用起来"
STEP2 = "连上家里的存储"
STEP3 = "决定备份什么"
# 引导是给「刚拿到手机的人」看的，出现这些词就说明还没说人话
JARGON = ["NAS", "令牌", "内网", "IP 地址", "http"]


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


async def text_of(page, selector):
    node = page.locator(selector).first
    if await node.count() == 0:
        return ""
    return " ".join((await node.inner_text()).split())


async def open_home(page, base, extra_js=None):
    await page.goto(f"{base}/{HOME}", wait_until="domcontentloaded")
    if extra_js:
        await page.evaluate(extra_js)
        await page.reload(wait_until="domcontentloaded")
    await page.wait_for_selector(".onboard-link", timeout=15000)
    await page.wait_for_timeout(250)


async def watch_errors(page, errors):
    page.on("pageerror", lambda e: errors.append({"type": "pageerror", "text": str(e)}))
    page.on(
        "console",
        lambda m: errors.append({"type": f"console.{m.type}", "text": m.text})
        if m.type == "error"
        else None,
    )


async def scenario_walkthrough(browser, base, report, errors):
    """走一遍完整三步：入口 → 第 1 步 → 第 2 步（未连接）→ 跳过连接 → 第 3 步 → 开始使用。"""
    page = await browser.new_page(viewport={"width": 390, "height": 844}, device_scale_factor=2)
    await watch_errors(page, errors)

    await open_home(page, base)
    entry = await text_of(page, ".onboard-link")
    report.check("首页出现引导入口", "第一次用" in entry, entry)
    flag = await page.evaluate(f"() => localStorage.getItem('{FLAG}')")
    report.check("干净安装时没有引导标记", flag is None, flag)

    await page.click(".onboard-link")
    await page.wait_for_selector(".ob-title", timeout=10000)
    report.check("点入口进入引导页", await page.evaluate("() => location.hash") == ONBOARD)
    report.check("第 1 步标题说清在干什么", await text_of(page, ".ob-title") == STEP1)
    report.check("进度显示第 1 步 / 共 3 步", "第 1 步" in await text_of(page, ".ob-badge"))

    dots = page.locator(".ob-dot")
    report.check("三个进度点", await dots.count() == 3, await dots.count())
    first_class = await page.locator(".ob-dot").first.get_attribute("class") or ""
    report.check("第 1 个点亮", "on" in first_class, first_class)

    report.check("第 1 步主按钮是「开始」", await text_of(page, ".ob-btn") == "开始")
    report.check("第 1 步没有「上一步」", await page.locator(".ob-btn.ghost").count() == 0)

    await page.click(".ob-btn")
    await page.wait_for_timeout(200)
    report.check("进第 2 步", await text_of(page, ".ob-title") == STEP2)
    report.check("第 2 步进度正确", "第 2 步" in await text_of(page, ".ob-badge"))
    report.check("未连接时状态写「还没连上」", "还没连上" in await text_of(page, ".ob-state"))
    report.check("未连接时主按钮是「扫码加入」", await text_of(page, ".ob-btn:not(.ghost)") == "扫码加入")
    report.check("第 1 步走过的点打上勾", "done" in (await page.locator(".ob-dot").first.get_attribute("class") or ""))

    # 只看引导页自己的文案：uni 的 H5 会把上一页留在 DOM 里，整页 innerText 会串味
    body = " ".join((await page.inner_text(".ob-body")).split())
    hits = [w for w in JARGON if w in body]
    report.check("第 2 步没有技术黑话", not hits, hits)

    later = page.locator(".ob-later")
    report.check("第 2 步提供「先跳过连接」", await later.count() == 1, await text_of(page, ".ob-later"))
    await later.click()
    await page.wait_for_timeout(200)
    report.check("跳过连接后进第 3 步", await text_of(page, ".ob-title") == STEP3)

    rows = await page.locator(".ob-item").count()
    report.check("第 3 步列出三类内容", rows == 3, rows)
    names = [await text_of(page, f".ob-item:nth-child({i}) .ob-n") for i in (1, 2, 3)]
    report.check(
        "三类就是照片 / 视频 / 通讯录",
        all(n.startswith(want) for n, want in zip(names, ["照片", "视频", "通讯录"])),
        names,
    )
    on_badges = await page.locator(".ob-on").count()
    report.check("三类都标了「默认备份」", on_badges == 3, on_badges)
    report.check("第 3 步主按钮是「开始使用」", await text_of(page, ".ob-btn:not(.ghost)") == "开始使用")

    await page.click(".ob-btn:not(.ghost)")
    await page.wait_for_function(AT_HOME, timeout=10000)
    await page.wait_for_selector(".onboard-link", timeout=10000)
    stored = await page.evaluate(f"() => localStorage.getItem('{FLAG}')")
    report.check("走完后落盘标记 = 1", stored == "1", stored)
    entry2 = await text_of(page, ".onboard-link")
    report.check("回到首页后入口改成「继续设置」", "继续设置" in entry2, entry2)

    await page.reload(wait_until="domcontentloaded")
    await page.wait_for_selector(".onboard-link", timeout=10000)
    report.check("刷新后仍记得走过引导", "继续设置" in await text_of(page, ".onboard-link"))

    await page.close()


async def scenario_skip(browser, base, report, errors):
    """右上「跳过」在任何一步都能走：标记完成、回首页，不留在引导里。"""
    page = await browser.new_page(viewport={"width": 390, "height": 844})
    await watch_errors(page, errors)
    await open_home(page, base)
    await page.click(".onboard-link")
    await page.wait_for_selector(".ob-skip", timeout=10000)
    await page.click(".ob-skip")
    await page.wait_for_function(AT_HOME, timeout=10000)
    stored = await page.evaluate(f"() => localStorage.getItem('{FLAG}')")
    report.check("「跳过」也落盘标记", stored == "1", stored)
    await page.wait_for_selector(".onboard-link", timeout=10000)
    report.check("「跳过」后回到首页", "继续设置" in await text_of(page, ".onboard-link"))
    await page.close()


async def scenario_connected(browser, base, report, errors):
    """已经连过 NAS 的人不该再看到首次引导入口（避免重复打扰）。"""
    page = await browser.new_page(viewport={"width": 390, "height": 844})
    await watch_errors(page, errors)
    await page.goto(f"{base}/{HOME}", wait_until="domcontentloaded")
    await page.evaluate(
        """() => {
          const now = Date.now();
          localStorage.setItem('nas.session.v1', JSON.stringify({
            token: 'onboard-check', expiresAt: now + 3600e3, tokenPrefix: 'ui', issuedAt: now,
          }));
          localStorage.setItem('nas.profile.v1', JSON.stringify({
            id: 'onboard', name: '家里的存储', lanUrl: 'http://127.0.0.1:49731', wanUrl: '', token: 'onboard-check',
          }));
        }"""
    )
    await page.reload(wait_until="domcontentloaded")
    await page.wait_for_timeout(1200)
    left = await page.locator(".onboard-link").count()
    report.check("连过之后首页不再出现引导入口", left == 0, left)
    await page.close()


async def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--report", default=str(REPORT))
    args = parser.parse_args()

    report = Report(args.report)
    if not H5.exists():
        print(f"找不到构建产物：{H5}（先 npm run build:h5）")
        return 2
    errors = []
    with StaticServer() as server:
        async with async_playwright() as pw:
            browser = await pw.chromium.launch(executable_path=CHROME, headless=True)
            try:
                await scenario_walkthrough(browser, server.url, report, errors)
                await scenario_skip(browser, server.url, report, errors)
                await scenario_connected(browser, server.url, report, errors)
            finally:
                await browser.close()

    # 故意连不上的地址会报 Failed to load resource，这是场景本身，不算页面异常
    real_errors = [
        e for e in errors
        if "favicon" not in e["text"].lower() and "Failed to load resource" not in e["text"]
    ]
    report.check("全程没有页面异常", not real_errors, real_errors[:3])
    return report.finish(errors=len(real_errors))


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
