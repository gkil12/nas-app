"""导航 5 项与媒体三段的可量测验收（这一轮的验收脚本）。

不靠眼睛：
  · 胶囊必须和选中项四边对齐（横向误差 ≤1.5px，宽度差 2px 内缩）；
  · 5 个标签必须都在导航里、都不换行、页面不横向溢出；
  · 媒体三段的选中块必须真的是白纸（rgb(255,255,255)），不是库默认灰块。

管理员导航只在「本地有未过期的管理会话」时出现，所以脚本先往 localStorage
塞一份假会话 —— 它只影响 `isAdmin` 这个布尔量，不发任何请求，也不进产品代码。

用法（先在 dist/build/h5 起静态服务）：
    python navfiles.py 5199
"""

import json
import os
import sys

from playwright.sync_api import sync_playwright

EXE = os.path.expanduser("~/AppData/Local/ms-playwright/chromium-1228/chrome-win64/chrome.exe")
PORT = sys.argv[1] if len(sys.argv) > 1 else "5199"
BASE = f"http://127.0.0.1:{PORT}/"
# 可选：后面两个参数指向 seed-nas.ts 起的那台真服务端，喂真实目录数据
NAS_URL = sys.argv[2] if len(sys.argv) > 2 else ""
NAS_TOKEN = sys.argv[3] if len(sys.argv) > 3 else ""
OUT = os.path.dirname(os.path.abspath(__file__))

SEED = """(cfg) => {
  const now = Date.now();
  const token = cfg.token || 'ui-check-token';
  localStorage.setItem('nas.session.v1', JSON.stringify({
    token, expiresAt: now + 3600e3, tokenPrefix: 'ui', issuedAt: now,
  }));
  localStorage.setItem('nas.profile.v1', JSON.stringify({
    id: 'ui', name: 'UI 检查', lanUrl: cfg.url || 'http://127.0.0.1:1', wanUrl: '', token,
  }));
}"""

NAV = """() => {
  const nav = document.querySelector('.tabbar');
  if (!nav) return {err: 'no nav'};
  const nr = nav.getBoundingClientRect();
  const tabs = [...nav.querySelectorAll('.tab')].map(t => {
    const r = t.getBoundingClientRect();
    const c = getComputedStyle(t);
    const lbl = t.querySelector('.lbl');
    return {label: (lbl || t).textContent.trim(), x: +(r.left - nr.left).toFixed(1), w: +r.width.toFixed(1),
            h: +r.height.toFixed(1), fs: c.fontSize, ws: c.whiteSpace,
            on: t.classList.contains('cur')};
  });
  const cur = tabs.find(t => t.on) || null;
  const pill = nav.querySelector('.nv-pill');
  const pr = pill.getBoundingClientRect();
  const cs = getComputedStyle(pill);
  return {
    nav: {w: +nr.width.toFixed(1), h: +nr.height.toFixed(1), radius: getComputedStyle(nav).borderRadius,
          blur: getComputedStyle(nav).backdropFilter || getComputedStyle(nav).webkitBackdropFilter},
    tabs, cur,
    pill: {w: +pr.width.toFixed(1), h: +pr.height.toFixed(1), opacity: +cs.opacity,
           dx: cur ? +((pr.left - nr.left) - cur.x).toFixed(1) : null,
           dw: cur ? +(pr.width - cur.w).toFixed(1) : null},
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  };
}"""

SEG = """() => {
  const seg = document.querySelector('.mseg');
  if (!seg) return {err: 'no mseg'};
  const parts = [...seg.querySelectorAll('.wd-segmented__item')].map(s => {
    const c = getComputedStyle(s), r = s.getBoundingClientRect();
    return {text: s.textContent.trim(), bg: c.backgroundColor, radius: c.borderRadius,
            w: +r.width.toFixed(1), h: +r.height.toFixed(1), on: s.classList.contains('on')};
  });
  const on = parts.find(p => p.on);
  const slider = seg.querySelector('.wd-segmented__slider');
  return {root: {radius: getComputedStyle(seg).borderRadius, bg: getComputedStyle(seg).backgroundColor},
          parts, onBg: on ? on.bg : null, onRadius: on ? on.radius : null,
          slider: slider ? {bg: getComputedStyle(slider).backgroundColor,
                            radius: getComputedStyle(slider).borderRadius,
                            w: +slider.getBoundingClientRect().width.toFixed(1)} : null};
}"""


def main() -> int:
    fails = []
    with sync_playwright() as p:
        br = p.chromium.launch(executable_path=EXE)
        pg = br.new_page(viewport={"width": 390, "height": 844}, device_scale_factor=2)

        pg.goto(BASE + "index.html", wait_until="load")
        pg.evaluate(SEED, {"url": NAS_URL, "token": NAS_TOKEN})

        # —— 文件页：5 项导航 + 胶囊对位 ——
        pg.goto(f"{BASE}#/pages/nas-files/index", wait_until="load")
        pg.wait_for_timeout(1500)
        nav = pg.evaluate(NAV)
        print("NAV", json.dumps(nav, ensure_ascii=False, indent=1))

        if nav.get("err"):
            fails.append(f"导航没渲染：{nav['err']}")
        else:
            labels = [t["label"] for t in nav["tabs"]]
            if labels != ["看板", "媒体", "文件", "收件", "我的"]:
                fails.append(f"管理员导航应为 5 项，实际 {labels}")
            if nav["overflow"] > 0:
                fails.append(f"页面横向溢出 {nav['overflow']}px")
            for t in nav["tabs"]:
                if t["ws"] != "nowrap":
                    fails.append(f"{t['label']} 允许换行")
                if t["h"] < 40:
                    fails.append(f"{t['label']} 触控高度只有 {t['h']}px")
            pill = nav["pill"]
            if pill["opacity"] < 0.99:
                fails.append(f"胶囊未显示 opacity={pill['opacity']}")
            if pill["dx"] is not None and abs(pill["dx"]) > 1.5:
                fails.append(f"胶囊与选中项 X 偏 {pill['dx']}px")
            if pill["dw"] is not None and abs(abs(pill["dw"]) - 2) > 1.5:
                fails.append(f"胶囊宽度未按 2px 内缩（差 {pill['dw']}px）")
            if "blur(22px)" not in (nav["nav"]["blur"] or ""):
                fails.append(f"导航没有 22px 模糊：{nav['nav']['blur']}")
        rows = pg.eval_on_selector_all(".flr", "els => els.map(e => e.textContent.replace(/\\s+/g, ' ').trim())")
        print("ROWS@root", rows)
        pg.screenshot(path=os.path.join(OUT, "nav-files.png"))

        if NAS_URL:
            # 钻进「家庭」：目录下钻、类型筛选、行内三列都要真数据才看得出来
            pg.get_by_text("家庭", exact=True).first.click()
            pg.wait_for_timeout(1200)
            rows = pg.eval_on_selector_all(".flr", "els => els.map(e => e.textContent.replace(/\\s+/g, ' ').trim())")
            print("ROWS@家庭", rows)
            if len(rows) < 4:
                fails.append(f"下钻后应有目录条目，实际 {len(rows)} 行")
            pg.screenshot(path=os.path.join(OUT, "nav-files-tree.png"))

            # 打进「项目」看文件行（类型 · 时间 / 大小）
            pg.get_by_text("项目", exact=True).first.click()
            pg.wait_for_timeout(1200)
            rows = pg.eval_on_selector_all(".flr", "els => els.map(e => e.textContent.replace(/\\s+/g, ' ').trim())")
            print("ROWS@项目", rows)
            if not any("项目合同.pdf" in r for r in rows):
                fails.append("项目目录里没看到 项目合同.pdf")
            chips = pg.eval_on_selector_all(".chip", "els => els.map(e => e.textContent.replace(/\\s+/g, ' ').trim())")
            print("CHIPS", chips)
            if not any("文档" in c for c in chips):
                fails.append(f"类型筛选缺「文档」：{chips}")
            pg.screenshot(path=os.path.join(OUT, "nav-files-files.png"))

            # 点一行看详情浮层
            pg.get_by_text("项目合同.pdf", exact=True).first.click()
            pg.wait_for_timeout(600)
            pg.screenshot(path=os.path.join(OUT, "nav-files-detail.png"))
            if not pg.query_selector(".det"):
                fails.append("文件详情浮层没打开")

        # —— 媒体页（同一份导航，另存一张） ——
        pg.goto(f"{BASE}#/pages/nas-gallery/index", wait_until="load")
        pg.wait_for_timeout(1200)
        pg.screenshot(path=os.path.join(OUT, "nav-media.png"))

        # —— 组件对照页里的 MediaSeg：媒体页要有数据才出三段，形状单独验 ——
        pg.goto(f"{BASE}#/pages/_libcheck/index", wait_until="load")
        pg.wait_for_timeout(1200)
        seg = pg.evaluate(SEG)
        print("SEG", json.dumps(seg, ensure_ascii=False, indent=1))
        if seg.get("err"):
            fails.append(f"媒体三段没渲染：{seg['err']}")
        else:
            if "8px" not in seg["root"]["radius"] and "999px" not in seg["root"]["radius"]:
                fails.append(f"三段底槽圆角异常：{seg['root']['radius']}")
            slider = seg.get("slider") or {}
            if slider.get("bg") != "rgb(255, 255, 255)":
                fails.append(f"选中滑块不是白纸底：{slider.get('bg')}")
            if slider.get("radius") != "7px":
                fails.append(f"滑块圆角应为 7px，实际 {slider.get('radius')}")
            if seg["parts"][0]["h"] != 32:
                fails.append(f"段高应为 32px，实际 {seg['parts'][0]['h']}")
            if len(seg["parts"]) != 3:
                fails.append(f"应为 3 段，实际 {len(seg['parts'])}")
        box = pg.query_selector(".mseg")
        if box:
            box.screenshot(path=os.path.join(OUT, "media-seg.png"))
        br.close()

    print("\n结果：")
    if fails:
        for f in fails:
            print("  ✗", f)
        return 1
    print("  ✓ 导航 5 项 / 胶囊对位 / 22px 玻璃 / 三段控件 / 无溢出 全部通过")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
