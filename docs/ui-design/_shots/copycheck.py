"""检查连接页的文案是否还说人话（去术语复核）。

    python copycheck.py

和 onboardcheck.py 一样，把构建好的 H5 起在随机端口，用 Chromium 打开连接页。
这一屏是「还没连上任何人」唯一能看到的页面，术语只要漏一个，用户就得先学会
「令牌 / 内网 / 外网」才敢继续。所以这里既查可见文案，也查打包产物里的状态串。

只有一次浏览器写操作：种一个指向关闭端口的 profile 让首页进入「连不上」态 —— 不落盘到别处。
"""

import argparse
import asyncio
import json
import os
import sys
import time
from pathlib import Path

from playwright.async_api import async_playwright

try:
    sys.stdout.reconfigure(encoding="utf-8")
except (AttributeError, ValueError):
    pass

ROOT = Path(__file__).resolve().parents[3]
H5 = ROOT / "client" / "dist" / "build" / "h5"
REPORT = ROOT / ".workbuddy" / "artifacts" / "copycheck-final.json"
CHROME = os.environ.get("NAS_CHECK_CHROMIUM") or next((p for p in (r"C:\Program Files\Google\Chrome\Application\chrome.exe", r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe") if os.path.exists(p)), os.path.expanduser("~/AppData/Local/ms-playwright/chromium-1228/chrome-win64/chrome.exe"))

CONNECT = "#/pages/connect/index"
PROFILE_KEY = "nas.profile.v1"

# 这些词只该出现在「连接详情」这种管理员展开区，不该出现在首页与连接页
BANNED = ["令牌", "内网地址", "外网地址", "服务器地址", "局域网"]

BODY = "() => (document.querySelector('uni-page-body') || document.body).innerText"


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


def norm(text):
    return " ".join((text or "").split())


async def body_text(page):
    return norm(await page.evaluate(BODY))


def watch_errors(page, errors):
    page.on("pageerror", lambda e: errors.append({"type": "pageerror", "text": str(e)}))
    page.on("console", lambda m: errors.append({"type": f"console.{m.type}", "text": m.text})
            if m.type == "error" else None)


def banned_hits(text):
    return [w for w in BANNED if w in text]


async def labels(page):
    return [norm(t) for t in await page.locator(".field .label").all_inner_texts()]


async def scenario_connect(browser, base, report):
    page = await browser.new_page(viewport={"width": 390, "height": 844}, device_scale_factor=2)
    errors = []
    watch_errors(page, errors)
    await page.goto(f"{base}/{CONNECT}", wait_until="domcontentloaded")
    await page.wait_for_selector(".scan-entry", timeout=15000)
    await page.wait_for_timeout(250)

    text = await body_text(page)
    report.check("页头不再自称连接 NAS", "连接你的存储" in text, text[:40])
    # 第二十轮改版：两条地址（在家 / 出门）并列常显，只留一个「密钥从哪里来」的折叠说明。
    report.check("手动区标题是「存储地址」且说明只填一条也能用", "存储地址" in text and "任填一条即可" in text)
    first = await labels(page)
    report.check("第一个地址栏叫「在家用的地址」", "在家用的地址" in first, first)
    report.check("两条地址栏并列常显（在家 / 出门）", "出门用的地址" in first, first)
    report.check("说明里讲清在家走路家里的地址", "在家走家里的地址" in text)
    report.check("扫码卡说地址和密钥会自动填好", "地址和密钥自动填好" in text)
    report.check("出门地址的说明讲清「不在家时走这条」", "不在家时走这条" in text)
    report.check("密钥栏写明「管理员给的」", "密钥（管理员给的）" in first, first)
    report.check("密钥说明指向「那台存储」而不是「服务端」", "那台存储首次启动" not in text)
    report.check("连接页只有一个进说明的折叠入口", await page.locator(".tokhelp").count() == 1,
                 await page.locator(".tokhelp").count())

    await page.click(".tokhelp >> nth=0")
    await page.wait_for_timeout(200)
    with_help = await body_text(page)
    report.check("「密钥从哪里来」展开后有取密钥的命令", "cli.js token" in with_help)
    hits = banned_hits(with_help)
    report.check("连接页文案不含术语", not hits, hits)

    report.check("连接页无页面异常", not errors, errors[:2])
    await page.close()


async def scenario_bundle(browser, base, report):
    page = await browser.new_page()
    await page.goto(f"{base}/", wait_until="domcontentloaded")
    scripts = await page.evaluate(
        "() => Array.from(document.querySelectorAll('script[src]')).map(s => s.src)"
    )
    joined = ""
    for src in scripts:
        body = await page.evaluate(
            "async (u) => { const r = await fetch(u); return await r.text(); }", src
        )
        joined += body
    report.check("首页脚本已打包（有内容）", len(joined) > 100000, len(joined))
    report.check("连接状态文案改成「正在找家里的存储」", "正在找家里的存储" in joined)
    report.check("旧文案「正在探测内网与外网地址」已消失", "正在探测内网与外网地址" not in joined)
    await page.close()


async def scenario_offline_home(browser, base, report):
    """种一个指向关闭端口的 profile：首页进入「暂时未连接」，这条路上也不该出现术语。"""
    page = await browser.new_page(viewport={"width": 390, "height": 844})
    errors = []
    watch_errors(page, errors)
    await page.goto(f"{base}/", wait_until="domcontentloaded")
    await page.evaluate(
        """(key) => localStorage.setItem(key, JSON.stringify({
             id: 'copy-proof', name: '家里的存储',
             lanUrl: 'http://127.0.0.1:49731', wanUrl: '', token: 't0ken-for-copy-check',
             updatedAt: Date.now()
           }))""",
        PROFILE_KEY,
    )
    await page.reload(wait_until="domcontentloaded")
    await page.wait_for_timeout(7000)
    text = await body_text(page)
    report.check("连不上时首页说明是「暂时未连接」", "暂时未连接" in text, text[:60])
    report.check("给出「重新连接」的出路", "重新连接" in text)
    hits = banned_hits(text)
    report.check("失败态也不提「内网 / 外网地址」", not hits, hits)
    # 引导入口只给「还没有任何档案」的人看；已经有档案就不该再劝他做第一次设置
    entry = await page.locator(".onboard-link").count()
    report.check("已连过的人看不到首次引导入口", entry == 0, entry)
    await page.close()


async def run(base, report):
    async with async_playwright() as pw:
        browser = await pw.chromium.launch(executable_path=CHROME)
        try:
            await scenario_connect(browser, base, report)
            await scenario_bundle(browser, base, report)
            await scenario_offline_home(browser, base, report)
        finally:
            await browser.close()
    return report.finish()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("port", nargs="?", type=int, default=0)
    ap.add_argument("--report", default=str(REPORT))
    args = ap.parse_args()

    sys.path.insert(0, str(Path(__file__).resolve().parent))
    from onboardcheck import StaticServer  # 复用同一套静态服务，避免两份实现漂移

    with StaticServer() as server:
        print(f"serving {H5} at {server.url}")
        return asyncio.run(run(server.url, Report(args.report)))


if __name__ == "__main__":
    raise SystemExit(main())
