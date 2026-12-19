#!/usr/bin/env python3
"""连上平板上的浏览器（Android Chrome/WebView over adb），做一次探针。

前提：
  adb reverse tcp:5199 tcp:5199          # H5 静态服务在本机
  adb reverse tcp:8686 tcp:8686          # 真实 NAS 在本机
  adb forward tcp:9333 localabstract:browser_webview_devtools_remote_<pid>

用法：python tabletprobe.py [ws_port]
"""

import json
import sys

from playwright.sync_api import sync_playwright

PORT = sys.argv[1] if len(sys.argv) > 1 else "9333"
URL = "http://127.0.0.1:5199/#/pages/index/index"


def main() -> int:
    with sync_playwright() as pw:
        browser = pw.chromium.connect_over_cdp(f"http://127.0.0.1:{PORT}")
        ctx = browser.contexts[0]
        page = None
        for p in ctx.pages:
            if "5199" in p.url:
                page = p
                break
        if page is None:
            page = ctx.new_page()
            page.goto(URL, wait_until="load")

        page.bring_to_front()
        page.reload(wait_until="load")
        page.wait_for_timeout(1200)

        info = page.evaluate(
            """() => {
              const de = document.documentElement;
              const bar = document.querySelector('.tabbar, .tab-bar, .tabs');
              const shell = document.querySelector('.shell, .page, .app-shell');
              return {
                url: location.href,
                dpr: devicePixelRatio,
                innerWidth, innerHeight,
                visualViewport: window.visualViewport
                  ? { w: Math.round(visualViewport.width), h: Math.round(visualViewport.height),
                      scale: visualViewport.scale }
                  : null,
                docHeight: de.scrollHeight,
                bodyHeight: document.body.getBoundingClientRect().height,
                tabbar: bar ? bar.getBoundingClientRect().toJSON() : null,
                shell: shell ? shell.getBoundingClientRect().toJSON() : null,
                classes: Array.from(document.querySelectorAll('[class]')).slice(0, 3)
                  .map((n) => n.className),
              };
            }"""
        )
        print(json.dumps(info, ensure_ascii=False, indent=2))

        page.screenshot(path=".workbuddy/artifacts/real-probe.png")
        browser.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
