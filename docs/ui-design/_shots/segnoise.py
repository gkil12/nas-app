"""MediaSeg「No nodes found」噪音复现探针（只读，不写产物之外的任何东西）。

为什么单独写一个探针：这条 pageerror 只有在「组件挂载后极短时间内被卸载」
时才出现，正常点页面几乎碰不到。所以要人为制造这种时序，而不是靠刷新碰运气。

用法：
    python segnoise.py 5271
"""
from __future__ import annotations

import functools
import http.server
import os
import socketserver
import sys
import threading
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[3] / "client" / "dist" / "build" / "h5"
EXE = os.path.expanduser("~/AppData/Local/ms-playwright/chromium-1228/chrome-win64/chrome.exe")


class Quiet(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *args):  # noqa: D102
        pass


def serve(port: int):
    handler = functools.partial(Quiet, directory=str(ROOT))
    httpd = socketserver.TCPServer(("127.0.0.1", port), handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return httpd


def main() -> int:
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 5271
    sys.stdout.reconfigure(encoding="utf-8")
    httpd = serve(port)
    base = f"http://127.0.0.1:{port}"
    hits = 0
    with sync_playwright() as p:
        browser = p.chromium.launch(executable_path=EXE)
        page = browser.new_page()
        noise = []
        page.on("pageerror", lambda e: noise.append(str(e)) if "No nodes found" in str(e) else None)
        # ① 挂载后立刻离开：正是 wot-ui 那个 100ms 的 pause 还没走完就被卸载的时序
        for _ in range(8):
            page.goto(f"{base}/#/pages/_libcheck/index?nosplash=1")
            page.goto(f"{base}/#/pages/library/index")
        # ② 目标页里反复切段：每次切换都会 updateActiveStyle
        page.goto(f"{base}/#/pages/_libcheck/index?nosplash=1")
        page.wait_for_timeout(800)
        segs = page.locator(".mseg .wd-segmented__item")
        for i in range(segs.count()):
            segs.nth(i).click()
            page.wait_for_timeout(120)
        page.wait_for_timeout(400)
        hits = len(noise)
        mounted = page.locator(".mseg").count()
        # ③ 根因演示：wot-ui 在 onMounted 之后 `await pause()`（1000/30 ≈ 33ms）
        #    再去量节点。若这 33ms 内组件被卸载，量不到节点就 reject('No nodes found')，
        #    而源码里那个 `getRect(...).then(...)` 没有 catch —— 于是成了一条
        #    unhandled rejection。这里用「挂载后 5ms 内把节点摘掉」把它逼出来。
        removed = 0
        for _ in range(4):
            page.goto(f"{base}/#/pages/_libcheck/index?nosplash=1")
            # 位置参数 + 页面内自带 deadline：节点迟迟不出现时也要返回，
            # 否则 evaluate 会一直等下去，整个探针卡死（第一版就卡在这里）
            page.evaluate(
                """() => new Promise((done) => {
                  const t = setInterval(() => {
                    const el = document.querySelector('.mseg');
                    if (el) { clearInterval(t); el.remove(); done('removed'); }
                  }, 5);
                  setTimeout(() => { clearInterval(t); done('missing'); }, 1500);
                })"""
            )
            page.wait_for_timeout(150)
        removed = len(noise) - hits
        browser.close()
    httpd.shutdown()
    print(f"MediaSeg 挂载数: {mounted}")
    print(f"① 快速离开 + ② 切段 → No nodes found: {hits}")
    print(f"③ 挂载后 5ms 内摘除节点 → No nodes found: {removed}")
    for n in noise[:3]:
        print(" —", n[:160])
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
