"""验证 A1（视觉降级）整条链路真的通了：存储 → store → platform → CSS。

只读代码是看不出「写了但没挂上」的 —— 这个项目就吃过一次：
`.perf-low` 类定义了整整一版，全仓没有一个地方挂它。
所以这里真的开浏览器点一遍。

用法：python perf-check.py <baseUrl>
"""

import json
import sys

from playwright.sync_api import sync_playwright

BASE = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:5199"


def read_state(page):
    return page.evaluate(
        """() => {
      // 未配对时页面上可能一张卡片都没有，探针自己造一个 .card：
      // 要验的是「--blur 这个变量有没有被降级覆盖」，不是某个具体元素存不存在
      let probe = document.getElementById('__probe');
      if (!probe) {
        probe = document.createElement('div');
        probe.id = '__probe';
        probe.className = 'card';
        document.body.appendChild(probe);
      }
      const cs = getComputedStyle(probe);
      return {
        bodyClass: document.body.className,
        backdrop: cs.backdropFilter || cs.webkitBackdropFilter,
        cardBg: cs.backgroundColor,
        scrollY: Math.round(window.scrollY),
        scrollable: document.documentElement.scrollHeight > window.innerHeight + 4,
      };
    }"""
    )


def main() -> int:
    fails = []
    with sync_playwright() as p:
        browser = p.chromium.launch(channel="chrome")
        page = browser.new_page(viewport={"width": 390, "height": 844})

        # —— ① 手选「简化」后是否真的落到 body + 真的关掉模糊 ——
        page.goto(BASE, wait_until="load")
        page.wait_for_timeout(2000)
        page.evaluate("""() => localStorage.setItem('nas.appearance.v1', JSON.stringify({mode:'simplified'}))""")
        page.reload(wait_until="load")
        page.wait_for_timeout(2200)
        simp = read_state(page)
        print("simplified:", json.dumps(simp, ensure_ascii=False))

        if "perf-simple" not in simp["bodyClass"]:
            fails.append(f"手选简化后 body 上没有 perf-simple（body.className={simp['bodyClass']!r}）")
        if simp["backdrop"] not in ("none", ""):
            fails.append(f"简化后 backdrop-filter 仍为 {simp['backdrop']!r}")

        # —— ② 手选「完整」是最高优先级，必须能把它开回来 ——
        page.evaluate("""() => localStorage.setItem('nas.appearance.v1', JSON.stringify({mode:'full'}))""")
        page.reload(wait_until="load")
        page.wait_for_timeout(2200)
        full = read_state(page)
        print("full:", json.dumps(full, ensure_ascii=False))
        if "perf-simple" in full["bodyClass"]:
            fails.append("手选完整后 body 上仍挂着 perf-simple —— 手选没有压过自动判定")
        if not full["backdrop"] or "blur" not in full["backdrop"]:
            fails.append(f"完整效果下 backdrop-filter 应含 blur，实际 {full['backdrop']!r}")

        # —— ③ 滚动中临时降级、停手后恢复 ——
        # 先撑高页面，否则短页根本滚不动，也就测不到 scroll 事件
        page.evaluate("""() => {
          const d = document.createElement('div');
          d.id = '__tall';
          d.style.height = '3000px';
          (document.querySelector('.page') || document.body).appendChild(d);
        }""")
        page.wait_for_timeout(200)
        page.evaluate("() => window.scrollTo(0, 600)")
        page.wait_for_timeout(60)
        during = read_state(page)
        print("during scroll:", json.dumps(during, ensure_ascii=False))

        page.wait_for_timeout(400)
        after = read_state(page)
        print("after scroll:", json.dumps(after, ensure_ascii=False))

        if not during["scrollable"]:
            fails.append("页面在 H5 下不可滚动，回滚降级这条测不到（需要另找可滚动页面）")
        elif during["scrollY"] < 100:
            fails.append(f"window.scrollTo 没生效（scrollY={during['scrollY']}），降级路径未被执行")
        else:
            if "perf-low" not in during["bodyClass"]:
                fails.append(f"滚动中 body 上没有 perf-low（body.className={during['bodyClass']!r}）")
            if "perf-low" in after["bodyClass"]:
                fails.append("停手 400ms 后 perf-low 仍未摘掉 —— 恢复逻辑没生效")

        browser.close()

    if fails:
        print("\nA1 链路检查：")
        for f in fails:
            print("  ✗", f)
        return 1
    print("\nA1 链路检查：✓ 手选简化/完整生效、滚动降级挂上并在停手后恢复")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
