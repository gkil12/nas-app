"""布局回归检查：确认安全区改动在「没有安全区」的环境下不产生任何位移。

思路不是「改前改后截图对比」（仓库不是 git 仓库，拿不到改前状态），
而是**断言计算值等于改动前的硬编码常量**：
  .tabbar bottom 原为 8px、.foot padding-bottom 原为 16px、
  album 页 .page > .foot bottom 原为 75px。
如果 calc(... + var(--safe-b)) 在 --safe-b 为 0 时算出来不是这几个数，
说明我用 calc 重写常量时写错了 —— 那就等于全站位移。

用法：python layout-check.py <baseUrl>
"""

import json
import sys

from playwright.sync_api import sync_playwright

BASE = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:5199"

PROBE = """
() => {
  const out = {};
  const tb = document.querySelector('.tabbar');
  if (tb) {
    const cs = getComputedStyle(tb);
    out.tabbar = { bottom: cs.bottom, position: cs.position, marginBottom: cs.marginBottom };
  }
  const foot = document.querySelector('.page > .foot') || document.querySelector('.foot');
  if (foot) {
    const cs = getComputedStyle(foot);
    out.foot = {
      bottom: cs.bottom,
      paddingBottom: cs.paddingBottom,
      sticky: cs.position,
      inPage: foot.parentElement ? foot.parentElement.className : null,
    };
  }
  const page = document.querySelector('.page');
  if (page) out.pageChildren = page.children.length;
  out.perfClassOnBody = document.body.className;
  return out;
}
"""


def main() -> int:
    with sync_playwright() as p:
        browser = p.chromium.launch(channel="chrome")
        page = browser.new_page(viewport={"width": 390, "height": 844})
        page.goto(BASE, wait_until="load")
        page.wait_for_timeout(2500)

        first = page.evaluate(PROBE)
        print("index:", json.dumps(first, ensure_ascii=False))

        page.goto(f"{BASE}/#/pages/album/index", wait_until="load")
        page.wait_for_timeout(2500)
        second = page.evaluate(PROBE)
        print("album:", json.dumps(second, ensure_ascii=False))

        browser.close()

    fails = []
    tb = first.get("tabbar") or {}
    if tb.get("bottom") != "8px":
        fails.append(f".tabbar bottom 期望 8px，实际 {tb.get('bottom')}")
    ft = first.get("foot") or {}
    if ft and ft.get("paddingBottom") not in (None, "16px"):
        fails.append(f".foot padding-bottom 期望 16px，实际 {ft.get('paddingBottom')}")
    alb = second.get("foot") or {}
    if alb.get("bottom") not in (None, "75px"):
        fails.append(f"相册页 .page > .foot bottom 期望 75px，实际 {alb.get('bottom')}")

    if fails:
        print("布局回归：")
        for f in fails:
            print("  ✗", f)
        return 1
    print("布局回归：✓ .tabbar 8px / .foot 16px / 相册 foot 75px，与改动前的硬编码常量一致")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
