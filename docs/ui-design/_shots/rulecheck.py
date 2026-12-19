"""检查「放进去之后怎么分」是否还逼人先选四个词。

    python rulecheck.py

`UPGRADE-BATCH6` 第 4 节第 3 条：默认值收进高级设置。这一屏原来的问题是
先把「按日期 / 按相册名 / 平铺 / 自定义」摆出来让人挑 —— 四个词都要懂一点才敢选，
而九成人的答案就是第一个。现在只给一句结论和一条样例路径，四个选项收进「换个方法」。

接口全是脚本内伪造的（`context.route`），不连任何真实 NAS，也不写共享 seed。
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
REPORT = ROOT / ".workbuddy" / "artifacts" / "rulecheck-final.json"
CHROME = os.environ.get("NAS_CHECK_CHROMIUM") or next((p for p in (r"C:\Program Files\Google\Chrome\Application\chrome.exe", r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe") if os.path.exists(p)), os.path.expanduser("~/AppData/Local/ms-playwright/chromium-1228/chrome-win64/chrome.exe"))

TARGET = "#/pages/target/index"
PROFILE_KEY = "nas.profile.v1"
ROOT_DIR = "/volume1/照片"

BODY = "() => (document.querySelector('uni-page-body') || document.body).innerText"

PING = {
    "ok": True,
    "service": "nas-sync",
    "version": "1.7.0",
    "serverTime": 1791350246299,
    "chunkSize": 8388608,
    "roots": ["/volume1/照片", "/volume2/备份"],
    "defaultTarget": ROOT_DIR,
    "features": {},
}

LIST = {
    "path": ROOT_DIR,
    "parent": "/volume1",
    "writable": True,
    "isRoot": False,
    "space": {"free": 512 * 1024**3, "total": 1024 * 1024**3, "used": 512 * 1024**3},
    "entries": [
        {"name": "家", "type": "dir", "isSymlink": False, "size": None, "mtime": 1791350246299, "writable": True},
        {"name": "工作", "type": "dir", "isSymlink": False, "size": None, "mtime": 1791350246299, "writable": True},
    ],
}

SEED = """(() => {
  const cfg = __CFG__;
  try { localStorage.setItem(cfg.key, JSON.stringify(cfg.profile)); } catch (e) {}
})"""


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


async def fake_api(route):
    path = route.request.url.split("?")[0]
    if path.endswith("/ping"):
        body = PING
    elif path.endswith("/fs/list"):
        body = LIST
    elif path.endswith("/admin/status"):
        body = {"version": "1.7.0", "uptime": 1, "devices": 0, "queue": {}, "settings": {}}
    elif path.endswith("/fs/recent"):
        body = {"recent": [], "rootDirs": [ROOT_DIR]}
    else:
        body = {"ok": True}
    await route.fulfill(status=200, content_type="application/json",
                        headers={"access-control-allow-origin": "*"},
                        body=json.dumps(body, ensure_ascii=False))


async def open_target(browser, base):
    """
    先让首页把连接建立起来，再在同一个文档里跳到选择页。

    选择页只能从「文件 / 相册」里的落点入口进（那里要管理员会话），冷开这一页
    连档案都没恢复完，看到的会是「还没有连接 NAS」——那不是本次要验的东西。
    """
    context = await browser.new_context(viewport={"width": 390, "height": 844}, device_scale_factor=2)
    await context.route("**/api/v1/**", fake_api)
    page = await context.new_page()
    errors = []
    watch_errors(page, errors)
    await page.goto(f"{base}/", wait_until="domcontentloaded")
    await page.evaluate(
        SEED.replace("__CFG__", json.dumps(
            {"key": PROFILE_KEY,
             "profile": {"id": "rule-check", "name": "测试 NAS", "lanUrl": base, "wanUrl": "",
                         "token": "rule-check-token", "updatedAt": 1791350246299}},
            ensure_ascii=False)),
    )
    await page.reload(wait_until="domcontentloaded")
    # v4：首页在线状态是 .online-label（内网直连 / 出门地址直连），不再是旧版「✓ 已连接」。
    await page.wait_for_selector(".online-label", timeout=20000)
    await page.evaluate("(h) => { location.hash = h; }", TARGET)
    await page.wait_for_selector(".rulesum", timeout=20000)
    await page.wait_for_timeout(800)
    return context, page, errors


async def main(port, report_path):
    report = Report(report_path)
    from onboardcheck import StaticServer  # 复用同一套静态服务，避免两份实现漂移

    with StaticServer() as server:
        base = server.url
        print(f"静态服务 {base}")
        async with async_playwright() as pw:
            browser = await pw.chromium.launch(executable_path=CHROME, headless=True)
            context, page, errors = await open_target(browser, base)
            try:
                text = await body_text(page)
                report.check("页头不再叫「选择 NAS 目录」", "选择 NAS 目录" not in text and "选个地方放" in text, text[:40])
                report.check("区块说「放进去之后怎么分」", "放进去之后怎么分" in text)

                head = norm(await page.inner_text(".rulesumhead"))
                path = norm(await page.inner_text(".rulesumpath"))
                report.check("默认结论是「按拍摄时间分年、分月」", head.startswith("按拍摄时间分年、分月"), head)
                report.check("结论写明「一般不用改」", "一般不用改" in head, head)
                report.check("样例路径给出真实的年月", path.startswith("例如 ") and "/20" in path, path)
                report.check("样例不带整条绝对路径", "/volume1" not in path, path)

                chips = await page.locator(".rulechips .chip").all_inner_texts()
                report.check("四个选项默认收起", len(chips) == 0, chips)
                # 注意：同一页下方的「文件名」区本来就有「自定义」这类词，所以只查规则区
                sumtext = head + " " + path
                report.check("规则区默认不出现「自定义 / 平铺」这类词", "自定义" not in sumtext and "平铺" not in sumtext, sumtext)

                entries = await page.locator(".row .n").all_inner_texts()
                report.check("目录列表照常可读", any("家" == norm(e) for e in entries), entries)

                await page.click('.sect:has-text("放进去之后怎么分") .more')
                await page.wait_for_timeout(250)
                chips = [norm(c) for c in await page.locator(".rulechips .chip").all_inner_texts()]
                report.check("点「换个方法」后四个选项出现", chips == ["按日期", "按相册名", "平铺", "自定义"], chips)

                await page.click(".rulechips .chip >> nth=1")
                await page.wait_for_timeout(250)
                head = norm(await page.inner_text(".rulesumhead"))
                path = norm(await page.inner_text(".rulesumpath"))
                report.check("选「按相册名」后结论跟着变", head.startswith("按相册分开"), head)
                report.check("按相册时样例含相册名", "相机胶卷" in path, path)

                await page.click(".rulechips .chip >> nth=2")
                await page.wait_for_timeout(250)
                head = norm(await page.inner_text(".rulesumhead"))
                path = norm(await page.inner_text(".rulesumpath"))
                report.check("选「平铺」后结论说明不建子目录", head.startswith("都放在这一个目录里"), head)
                report.check("平铺时样例不再分层", "/" not in path.replace("例如 ", ""), path)

                await page.click('.sect:has-text("放进去之后怎么分") .more')
                await page.wait_for_timeout(250)
                chips = await page.locator(".rulechips .chip").all_inner_texts()
                body = await body_text(page)
                report.check("收起后选项又消失", len(chips) == 0, chips)
                report.check("收起后结论仍保留刚才的选择", "都放在这一个目录里" in body)

                report.check("全程没有页面异常", not errors, errors[:2])
            finally:
                await context.close()
                await browser.close()

    return report.finish()


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("port", nargs="?", type=int, default=0)
    ap.add_argument("--report", default=str(REPORT), type=Path)
    args = ap.parse_args()
    sys.exit(asyncio.run(main(args.port, args.report)))
