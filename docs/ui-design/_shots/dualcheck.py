"""H5 Chromium acceptance for 内外网双地址（dual LAN + WAN links）.

What it proves, in a browser, against the **real** NAS (no fixture):
  1. 连接页同时给出内网、公网两条地址（不是只给一条，也不再藏在折叠里）
  2. 只填公网地址也能「测试连接」成功 —— 走向真实的 https 反代链路
  3. 不写协议时域名按 https 补（`nas.example.com/nas-sync` 能直接连通）
  4. 已保存双地址的档案连上后显示「内网直连」，断网再恢复会触发一次重判 ping

Usage:
  python docs/ui-design/_shots/dualcheck.py [--chromium PATH] [--report FILE]

Env overrides: DUAL_LAN / DUAL_WAN / DUAL_TOKEN.
Everything runs read-only against the NAS: ping only, no uploads, no writes.
"""

from __future__ import annotations

import argparse
import functools
import http.server
import json
import os
import socketserver
import sys
import threading
import time
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[3]
EXE = os.path.expanduser("~/AppData/Local/ms-playwright/chromium-1228/chrome-win64/chrome.exe")
H5 = ROOT / "client/dist/build/h5"
LAN = os.environ.get("DUAL_LAN", "http://192.0.2.10:8686")
WAN = os.environ.get("DUAL_WAN", "https://nas.example.com/nas-sync")
TOKEN = os.environ.get("DUAL_TOKEN", "probe-only-not-a-real-token")

PROFILE_KEY = "nas.profile.v1"


class QuietHandler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *_args):  # noqa: D401 - silence per-request noise
        pass


class StaticServer:
    def __init__(self) -> None:
        handler = functools.partial(QuietHandler, directory=str(H5))
        self.httpd = socketserver.ThreadingTCPServer(("127.0.0.1", 0), handler)
        self.httpd.daemon_threads = True
        self.port = self.httpd.server_address[1]
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)

    def __enter__(self) -> "StaticServer":
        self.thread.start()
        return self

    def __exit__(self, *_exc) -> None:
        self.httpd.shutdown()
        self.httpd.server_close()

    @property
    def url(self) -> str:
        return f"http://127.0.0.1:{self.port}/"


class Report:
    def __init__(self) -> None:
        self.checks: list[dict] = []

    def check(self, name: str, ok: bool, detail: str = "") -> bool:
        self.checks.append({"name": name, "ok": bool(ok), "detail": str(detail)[:400]})
        print(("  \u2713 " if ok else "  \u2717 ") + name + (f"  {detail}" if detail and not ok else ""))
        return ok

    @property
    def passed(self) -> int:
        return sum(1 for c in self.checks if c["ok"])

    @property
    def failed(self) -> int:
        return len(self.checks) - self.passed


def text_of(page) -> str:
    return page.evaluate("() => document.body.innerText.replace(/\\s+/g, ' ').trim()")


def seed_profile(page, lan: str, wan: str, token: str) -> None:
    payload = json.dumps(
        {"id": "dual", "name": "NAS", "lanUrl": lan, "wanUrl": wan, "token": token, "preferred": "auto"}
    )
    page.evaluate(
        "([key, value]) => { localStorage.setItem(key, value); localStorage.removeItem('nas.lastGoodUrl'); }",
        [PROFILE_KEY, payload],
    )


def open_connect(page, base: str) -> None:
    page.goto(base + "#/pages/connect/index", wait_until="domcontentloaded")
    page.wait_for_selector("input", timeout=10000)
    page.wait_for_timeout(600)


def fill(page, index: int, value: str) -> None:
    box = page.locator("input").nth(index)
    box.click()
    box.fill("")
    box.fill(value)


def tap_test(page) -> None:
    page.get_by_text("测试连接", exact=False).first.click()


def wait_test_result(page, timeout_ms: int = 15000) -> str:
    deadline = time.time() + timeout_ms / 1000
    while time.time() < deadline:
        body = text_of(page)
        if "连接成功" in body or "连不上" in body or "不可达" in body:
            return body
        page.wait_for_timeout(250)
    return text_of(page)


def scenario_dual_fields(page, base: str, report: Report) -> None:
    print("① 连接页同时给出两条地址")
    open_connect(page, base)
    labels = page.evaluate(
        "() => Array.from(document.querySelectorAll('.field .label')).map((n) => n.innerText.trim())"
    )
    inputs = page.locator("input").count()
    report.check("在家用的地址字段可见", "在家用的地址" in labels, str(labels))
    report.check("出门用的地址字段可见（不再折叠）", "出门用的地址" in labels, str(labels))
    report.check("两条地址同时在场", inputs >= 3, f"inputs={inputs}（两条地址+密钥）")
    body = text_of(page)
    report.check(
        "说明里讲清「两条都填最稳 / 只填一条也能用」",
        "两条都填最稳" in body and "只填一条也能用" in body,
        body[:160],
    )


def scenario_wan_only(page, base: str, report: Report) -> None:
    print("② 只填公网地址也能测试连接（真实 https 反代）")
    open_connect(page, base)
    fill(page, 0, "")  # 内网清空
    fill(page, 1, WAN)
    fill(page, 2, TOKEN)
    tap_test(page)
    body = wait_test_result(page)
    report.check("只填公网即可发起测试", "连接成功" in body or "连不上" in body, body[-160:])
    if "连接成功" in body:
        report.check("测试结果标出公网链路", "公网中转" in body, body[-160:])
    else:
        report.check("公网链路连通", False, body[-200:])


def scenario_bare_domain(page, base: str, report: Report) -> None:
    print("③ 不写协议时域名按 https 补")
    open_connect(page, base)
    bare = WAN.replace("https://", "").rstrip("/")
    fill(page, 0, "")
    fill(page, 1, bare)
    fill(page, 2, TOKEN)
    tap_test(page)
    body = wait_test_result(page)
    report.check(f"裸域名 {bare} 能连通（说明补成了 https）", "连接成功" in body, body[-200:])


def scenario_network_switch(page, base: str, context, report: Report) -> None:
    print("④ 双地址档案连上后用内网，断网恢复会重判")
    page.goto(base + "#/pages/index/index", wait_until="domcontentloaded")
    seed_profile(page, LAN, WAN, TOKEN)
    pings: list[str] = []
    page.on("request", lambda req: pings.append(req.url) if "/api/v1/ping" in req.url else None)
    page.reload(wait_until="domcontentloaded")
    deadline = time.time() + 15
    while time.time() < deadline:
        if "已连接" in text_of(page):
            break
        page.wait_for_timeout(300)
    body = text_of(page)
    report.check("冷启动连上（双地址档案）", "已连接" in body, body[:120])
    report.check("用的是内网直连", "内网直连" in body, body[:200])

    before = len(pings)
    context.set_offline(True)
    page.wait_for_timeout(1200)
    context.set_offline(False)
    deadline = time.time() + 8
    while time.time() < deadline and len(pings) <= before:
        page.wait_for_timeout(250)
    report.check(
        "网络恢复触发一次重判 ping",
        len(pings) > before,
        f"ping 次数 {before} → {len(pings)}",
    )
    report.check("重判后仍在已连接", "已连接" in text_of(page), text_of(page)[:120])


def main() -> int:
    try:  # Windows 控制台默认 cp936，勾号会炸
        sys.stdout.reconfigure(encoding="utf-8")
    except Exception:  # noqa: BLE001
        pass
    here = Path(__file__).resolve().parent
    parser = argparse.ArgumentParser()
    parser.add_argument("--chromium", default=EXE)
    parser.add_argument("--report", default=str(ROOT / ".workbuddy/artifacts/dualcheck-final.json"))
    args = parser.parse_args()

    if not (H5 / "index.html").exists():
        print(f"缺少 H5 产物：{H5}，先 npm run build:h5", file=sys.stderr)
        return 2

    report = Report()
    with StaticServer() as server, sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=args.chromium, args=["--disable-background-timer-throttling"])
        context = browser.new_context(viewport={"width": 412, "height": 860}, ignore_https_errors=True)
        page = context.new_page()
        errors: list[str] = []
        page.on("pageerror", lambda exc: errors.append(str(exc)))
        try:
            scenario_dual_fields(page, server.url, report)
            scenario_wan_only(page, server.url, report)
            scenario_bare_domain(page, server.url, report)
            scenario_network_switch(page, server.url, context, report)
            page.screenshot(path=str(here / "dual-connect.png"))
        finally:
            context.close()
            browser.close()

    report.check("无未捕获页面错误", not errors, "; ".join(errors[:3]))

    out = Path(args.report)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(
        json.dumps(
            {
                "generatedAt": time.strftime("%Y-%m-%dT%H:%M:%S"),
                "h5": str(H5),
                "lan": LAN,
                "wan": WAN,
                "passed": report.passed,
                "failed": report.failed,
                "checks": report.checks,
            },
            ensure_ascii=False,
            indent=1,
        ),
        encoding="utf-8",
    )
    print(f"\n结果：{report.passed}/{len(report.checks)} 通过，失败 {report.failed}")
    print(f"报告：{out}")
    return 0 if report.failed == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
