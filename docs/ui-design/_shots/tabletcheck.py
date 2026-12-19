#!/usr/bin/env python3
"""在真机（平板）上用真实触控验收 H5。

为什么单独一套：桌面 Chromium 的 `mobile` 模拟只能骗 CSS，不能验证真解码、真 IME、真触控、
真 WebView 布局。这里连的是平板上的浏览器（`com.android.browser` / Chromium 135）的调试口。

前置（见 docs/REAL-DEVICE.md）：
  adb reverse tcp:5199 tcp:5199          # H5 静态服务
  adb reverse tcp:8686 tcp:8686          # 真实 NAS（server/src/index.js）
  adb forward tcp:9333 localabstract:browser_webview_devtools_remote_<pid>

用法：
  python tabletcheck.py                    # 跑全部场景
  python tabletcheck.py --dump pages/files/index   # 打印某页 DOM 概况（调选择器用）
  python tabletcheck.py --report x.json --only layout,connect
"""

from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path

import cdp

BASE = "http://127.0.0.1:5199/#/"
SHOTS = Path(".workbuddy/artifacts")

# H5 里的关键选择器（与桌面脚本一致，真机同一份 DOM）
SEL_TABBAR = ".tabbar"
SEL_BOOT = ".boot-stage"
SEL_BOOT_LEAVING = ".boot-stage[data-leaving]"


class Report:
    def __init__(self) -> None:
        self.rows: list[dict] = []

    def check(self, name: str, ok: bool, detail: str = "") -> bool:
        self.rows.append({"check": name, "ok": bool(ok), "detail": detail})
        mark = "✓" if ok else "✗"
        print(f"  {mark} {name}{('  ' + detail) if detail and not ok else ''}")
        return ok

    @property
    def passed(self) -> int:
        return sum(1 for row in self.rows if row["ok"])

    @property
    def failed(self) -> int:
        return sum(1 for row in self.rows if not row["ok"])

    def dump(self, path: str) -> None:
        out = Path(path)
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(json.dumps({"passed": self.passed, "failed": self.failed,
                                   "checks": self.rows}, ensure_ascii=False, indent=1),
                       encoding="utf-8")


def text_of(page: cdp.Page) -> str:
    return page.eval("return document.body ? document.body.innerText : ''") or ""


def wait_text(page: cdp.Page, needle: str, timeout: float = 8.0) -> bool:
    deadline = time.time() + timeout
    while time.time() < deadline:
        if needle in text_of(page):
            return True
        time.sleep(0.15)
    return False


def go(page: cdp.Page, route: str, settle: float = 1.4) -> None:
    """整页重载到某个路由。

    必须破缓存重载：uni-app 的 hash 路由在同一 hash 上再导航**不会重新挂载**，
    于是「刷新后……」这类断言会在旧 DOM 上跑，看起来像产品缺陷。
    """
    page.open(f"{BASE}{route}", settle=settle)


def rect(page: cdp.Page, selector: str) -> dict | None:
    return page.eval(
        f"""const n = document.querySelector({json.dumps(selector)});
           if (!n) return null;
           const r = n.getBoundingClientRect();
           return {{ x: r.x, y: r.y, w: r.width, h: r.height,
                     bottom: r.bottom, right: r.right, top: r.top }};"""
    )


def metrics(page: cdp.Page) -> dict:
    return page.eval(
        """const de = document.documentElement;
           const vv = window.visualViewport;
           return { dpr: devicePixelRatio, innerW: innerWidth, innerH: innerHeight,
                    vvW: vv ? Math.round(vv.width) : null, vvH: vv ? Math.round(vv.height) : null,
                    vvScale: vv ? vv.scale : null,
                    scrollH: de.scrollHeight, clientH: de.clientHeight,
                    hash: location.hash };"""
    )


# ── 场景 ────────────────────────────────────────────────────────────
def scenario_splash(page: cdp.Page, rep: Report) -> None:
    print("① 冷启动与启动动画")
    page.navigate(f"{BASE}pages/index/index", settle=0.0)
    # 真机上「导航 → 文档可查询」的时间不固定（几百毫秒到两秒），
    # 一次性问一句很容易问在旧文档上，所以这里轮询，抓第一次出现
    early = {"present": False}
    shot = None
    for _ in range(30):
        try:
            early = page.eval(
                f"""const n = document.querySelector({json.dumps(SEL_BOOT)});
                   return n ? {{ present: true, opacity: getComputedStyle(n).opacity,
                                pointerEvents: getComputedStyle(n).pointerEvents }} : {{ present: false }};"""
            ) or {"present": False}
        except Exception:
            early = {"present": False}
        if early.get("present"):
            shot = page.screenshot(SHOTS / "real-splash.png")
            break
        time.sleep(0.1)
    rep.check("冷启动能看到启动画布", bool(early.get("present")),
              json.dumps(early, ensure_ascii=False))
    time.sleep(2.6)
    gone = page.eval(f"return !document.querySelector({json.dumps(SEL_BOOT)});")
    rep.check("启动画布自行退场", gone is True)
    body = text_of(page)
    rep.check("冷启动不误报「请先连接 NAS」", "请先连接" not in body)
    rep.check("退场后露出首页", "家庭备份" in body or "NAS 同步" in body,
              body[:120].replace("\n", " / "))
    if shot:
        print(f"    截图 {shot}")


def scenario_layout(page: cdp.Page, rep: Report) -> None:
    print("② 平板宽屏布局")
    go(page, "pages/index/index")
    m = metrics(page)
    print(f"    {json.dumps(m, ensure_ascii=False)}")
    rep.check("视口被正确识别", (m.get("innerW") or 0) >= 600,
              f"innerW={m.get('innerW')} dpr={m.get('dpr')}")
    rep.check("没有整页横向滚动",
              page.eval("return document.documentElement.scrollWidth <= innerWidth + 1;") is True)

    bar = rect(page, SEL_TABBAR)
    rep.check("底部 Tab 存在", bar is not None)
    # 底部留白可能挂在外层 .page、也可能挂在 .body 上（首页/文件页就是后者），
    # 只看 .page 会误判成「没留出来」—— 取两者里较大的那个
    padding = page.eval(
        """const nodes = [document.querySelector('.page'), document.querySelector('.body')].filter(Boolean);
           if (!nodes.length) return null;
           let best = 0;
           for (const n of nodes) {
             const cs = getComputedStyle(n);
             best = Math.max(best, parseFloat(cs.paddingBottom || '0'),
                             parseFloat(cs.marginBottom || '0'));
           }
           return { padBottom: Math.round(best) };"""
    ) or {}
    bar_h = (bar or {}).get("h", 0)
    rep.check("内容底部留出了 Tab 的高度（不被压住）",
              padding.get("padBottom", 0) >= bar_h - 1,
              f"padding={padding} tabbar_h={round(bar_h, 1)}")

    # 滚到底之后，最后一块**内容**要能完整露出（排除标签栏和固定底栏本身）
    page.eval("window.scrollTo(0, document.documentElement.scrollHeight); return true;")
    time.sleep(0.4)
    clear = page.eval(
        # 注意：这里不能写成 f-string —— JS 里有 `n => {`，会把花括号当表达式
        """const bar = document.querySelector(__SEL__);
           if (!bar) return null;
           const barTop = bar.getBoundingClientRect().top;
           const leaves = [...document.querySelectorAll('.page uni-view, .page uni-text')]
             .filter(n => {
               const r = n.getBoundingClientRect();
               if (r.height < 6 || r.width < 6) return false;
               if (n.closest('.tabbar, .bottombar')) return false;
               if (getComputedStyle(n).position === 'fixed') return false;
               return (n.innerText || '').trim().length > 0 && !n.querySelector('uni-view, uni-text');
             })
             .map(n => n.getBoundingClientRect().bottom);
           if (!leaves.length) return null;
           const bottom = Math.round(Math.max(...leaves));
           return { bottom, barTop: Math.round(barTop), clear: bottom <= barTop + 2 };""".replace(
            "__SEL__", json.dumps(SEL_TABBAR)
        )
    ) or {}
    rep.check("滚到底后最后一块内容没被 Tab 压住", bool(clear.get("clear")),
              json.dumps(clear, ensure_ascii=False))
    page.screenshot(SHOTS / "real-layout.png")


def center_of(page: cdp.Page, selector: str) -> tuple[float, float] | None:
    box = rect(page, selector)
    if not box or box["w"] < 2 or box["h"] < 2:
        return None
    return (box["x"] + box["w"] / 2, box["y"] + box["h"] / 2)


def tap_text(page: cdp.Page, pattern: str, scope: str = "body") -> str:
    """按文字找元素，用真实触摸点它的中心（不是 el.click()）。"""
    box = page.eval(
        f"""const scope = document.querySelector({json.dumps(scope)}) || document.body;
           const re = new RegExp({json.dumps(pattern)});
           const hits = [...scope.querySelectorAll('*')]
             .filter(n => re.test((n.innerText || '').trim()))
             .sort((a, b) => (a.innerText || '').length - (b.innerText || '').length);
           const node = hits[0];
           if (!node) return null;
           node.scrollIntoView({{ block: 'center' }});
           const r = node.getBoundingClientRect();
           return {{ x: r.x + r.width / 2, y: r.y + r.height / 2,
                     w: r.width, h: r.height,
                     text: (node.innerText || '').trim().slice(0, 20) }};"""
    )
    if not box:
        return f"not-found:{pattern}"
    page.tap(box["x"], box["y"])
    return f"tapped:{box['text']}"


def scenario_connect(page: cdp.Page, rep: Report, lan: str, token: str) -> None:
    print("③ 连真实 NAS（真实触摸）")
    go(page, "pages/connect/index")
    page.eval(
        """const inputs = [...document.querySelectorAll('input')];
           const setter = Object.getOwnPropertyDescriptor(
             window.HTMLInputElement.prototype, 'value').set;
           inputs.forEach((el) => {
             setter.call(el, '');
             el.dispatchEvent(new Event('input', { bubbles: true }));
             el.dispatchEvent(new Event('change', { bubbles: true }));
           });
           return true;"""
    )
    time.sleep(0.4)
    shape = page.eval(
        """return { inputs: [...document.querySelectorAll('input')]
                     .map(i => ({ type: i.type, value: i.value })),
                   buttons: [...document.querySelectorAll('.btn')]
                     .map(n => ({ text: (n.innerText || '').trim(),
                                  disabled: n.className.includes('disabled'),
                                  rect: n.getBoundingClientRect().toJSON() })) };"""
    ) or {}
    print(f"    页面结构 {json.dumps(shape, ensure_ascii=False)}")
    rep.check("连接页有两个输入框（地址 / 密钥）", len(shape.get("inputs", [])) >= 2,
              json.dumps(shape, ensure_ascii=False))
    rep.check("空表单时按钮是禁用的（不会让人点进死胡同）",
              all(btn["disabled"] for btn in shape.get("buttons", [])) is True
              if shape.get("buttons") else False,
              json.dumps(shape.get("buttons"), ensure_ascii=False))

    page.eval(
        f"""const values = [{json.dumps(lan)}, {json.dumps(token)}];
           const inputs = [...document.querySelectorAll('input')];
           inputs.forEach((el, i) => {{
             if (i >= values.length) return;
             const setter = Object.getOwnPropertyDescriptor(
               window.HTMLInputElement.prototype, 'value').set;
             setter.call(el, values[i]);
             el.dispatchEvent(new Event('input', {{ bubbles: true }}));
             el.dispatchEvent(new Event('change', {{ bubbles: true }}));
           }});
           return inputs.map(i => i.value);"""
    )
    time.sleep(0.4)
    enabled = page.eval(
        """return [...document.querySelectorAll('.btn')]
             .map(n => ({ text: (n.innerText || '').trim(),
                          disabled: n.className.includes('disabled') }));"""
    )
    rep.check("填完表单后按钮可用",
              all(not btn["disabled"] for btn in (enabled or [])) if enabled else False,
              json.dumps(enabled, ensure_ascii=False))

    tapped = tap_text(page, "仅测试连接")
    print(f"    {tapped}")
    rep.check("点得中「仅测试连接」", tapped.startswith("tapped"), tapped)
    ok = wait_text(page, "连接成功", timeout=12)
    body = text_of(page)
    rep.check("真实 NAS 连通（页面给出成功反馈）", ok, body[-200:].replace("\n", " / "))
    rep.check("成功卡片带版本与往返时延", "nas-sync" in body and "ms" in body,
              body[-160:].replace("\n", " / "))
    page.screenshot(SHOTS / "real-connect-test.png")

    diag = page.eval(
        """return [...document.querySelectorAll('.btn')].map(n => ({
             text: (n.innerText || '').trim(), cls: String(n.className),
             r: n.getBoundingClientRect().toJSON(),
             pe: getComputedStyle(n).pointerEvents }));"""
    )
    print(f"    按钮诊断 {json.dumps(diag, ensure_ascii=False)}")
    tapped = tap_text(page, "保存并进入")
    print(f"    {tapped}")
    if not tapped.startswith("tapped"):
        # 兜底：直接点最后一个 .btn
        box = page.eval(
            """const btns = [...document.querySelectorAll('.btn')];
               const node = btns[btns.length - 1];
               if (!node) return null;
               const r = node.getBoundingClientRect();
               return { x: r.x + r.width / 2, y: r.y + r.height / 2 };"""
        )
        if box:
            page.tap(box["x"], box["y"])
            tapped = "tapped-fallback:last-btn"
    ok = wait_text(page, "把回忆，安心存进家里", timeout=15) or wait_text(page, "家庭备份", timeout=6)
    body = text_of(page)
    rep.check("保存后回到首页", ok, body[:160].replace("\n", " / "))
    chip = page.eval(
        """const n = document.querySelector('.banner.ok, .connection-chip');
           return n ? (n.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 60) : null;"""
    )
    print(f"    首页连接状态 {chip}")
    rep.check("首页显示已连接（不再说「未连接」）",
              bool(chip) and "已连接" in (chip or ""), str(chip))
    page.screenshot(SHOTS / "real-connected.png")


def scenario_album(page: cdp.Page, rep: Report) -> None:
    print("⑤ 相册：张数、进入、预览与手势")
    go(page, "pages/nas-gallery/index", settle=2.8)
    cards = page.eval(
        """return [...document.querySelectorAll('.al')].map(n => ({
             text: (n.innerText || '').replace(/\\s+/g, ' ').trim() }));"""
    ) or []
    print(f"    相册卡 {json.dumps(cards, ensure_ascii=False)}")
    photo_card = next((c for c in cards if "照片" in c["text"]), None)
    rep.check("相册卡列出了「照片」", photo_card is not None, json.dumps(cards, ensure_ascii=False))
    # 真机上撞到的缺陷：照片在 年/月 子目录里，只数一层就是 0 张
    rep.check("「照片」相册张数不再是 0（递归计数）",
              bool(photo_card) and "0 张" not in photo_card["text"],
              (photo_card or {}).get("text", ""))
    page.screenshot(SHOTS / "real-gallery.png")

    tapped = tap_row(page, "照片")
    rep.check("点得中相册卡", tapped.startswith("tapped"), tapped)
    time.sleep(1.8)
    body = text_of(page)
    print(f"    相册内页 {body[:150].replace(chr(10), ' / ')}")
    rep.check("进入相册后不再是「这个相册里还没有照片」", "还没有照片" not in body,
              body[:150].replace("\n", " / "))

    cells = page.eval(
        """return [...document.querySelectorAll('.acell')].map(n => {
             const r = n.getBoundingClientRect();
             const bg = [...n.querySelectorAll('*')]
               .map(c => getComputedStyle(c).backgroundImage)
               .filter(b => b && b !== 'none');
             return { w: Math.round(r.width), x: Math.round(r.x + r.width / 2),
                      y: Math.round(r.y + r.height / 2),
                      img: Boolean(bg.length) && bg[0].includes('data:image') };
           });"""
    ) or []
    print(f"    格子 {json.dumps(cells, ensure_ascii=False)}")
    # uni-app 的 <image> 渲染成 uni-image + background-image，没有 <img>，
    # 所以「有没有真图」要看背景图是不是 data:（真机上这里曾经全是占位）
    rep.check("相册内页有缩略图格子", len(cells) >= 1, json.dumps(cells, ensure_ascii=False))
    rep.check("缩略图在平板上真解码了（背景是 data:image）",
              len([c for c in cells if c["img"]]) >= 1,
              json.dumps(cells, ensure_ascii=False))
    page.screenshot(SHOTS / "real-album.png")

    if cells:
        page.tap(int(cells[0]["x"]), int(cells[0]["y"]))
        time.sleep(1.8)

    viewer = page.eval(
        """const vs = document.querySelector('.vs');
           if (!vs) return { hasViewer: false };
           const big = document.querySelector('.vs-big');
           const bg = big ? getComputedStyle(big.querySelector('*') || big).backgroundImage : 'none';
           return {
             hasViewer: true,
             idx: (document.querySelector('.vs-idx')?.innerText || '').trim(),
             bigBg: (bg || '').includes('data:image'),
             bigW: big ? Math.round(big.getBoundingClientRect().width) : 0,
             meta: (vs.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 90) };"""
    ) or {}
    print(f"    预览 {json.dumps(viewer, ensure_ascii=False)}")
    rep.check("预览层打开", bool(viewer.get("hasViewer")), json.dumps(viewer, ensure_ascii=False))
    rep.check("预览显示「第几张 / 共几张」且总数是 4",
              viewer.get("idx") == "1 / 4", str(viewer.get("idx")))
    rep.check("预览显示的是大图（不是小缩略图）",
              bool(viewer.get("bigBg")) and (viewer.get("bigW") or 0) > 400,
              json.dumps(viewer, ensure_ascii=False))
    page.screenshot(SHOTS / "real-viewer.png")

    # 翻页靠两侧热区点击（预览不做「滑动翻页」，滑动留给放大后的平移）
    zone = page.eval(
        """const z = document.querySelector('.vs-zone.next');
           if (!z) return null; const r = z.getBoundingClientRect();
           return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };"""
    )
    if zone:
        page.tap(int(zone["x"]), int(zone["y"]))
        time.sleep(1.3)
    after_next = page.eval("""return (document.querySelector('.vs-idx')?.innerText || '').trim();""")
    print(f"    点右侧热区后 {after_next}")
    rep.check("点右侧热区翻到第 2 张", after_next == "2 / 4", f"1 / 4 → {after_next}")

    # 双指放大：两指在 .vs-stage 里**张开**（收拢是缩小，会被 scale>=1 的下限吃掉）
    stage = rect(page, ".vs-stage") or {"x": 0, "y": 229, "w": 1264, "h": 334}
    cx = stage["x"] + stage["w"] / 2
    cy = stage["y"] + stage["h"] / 2
    page.pinch(cx, cy, 120, 420, steps=14)
    time.sleep(1.2)
    zoom = page.eval(
        """const label = document.querySelector('.vs-zoom');
           const big = document.querySelector('.vs-big');
           const m = big ? getComputedStyle(big).transform : 'none';
           return { label: label ? (label.innerText || '').trim() : null, transform: m };"""
    ) or {}
    print(f"    双指 {json.dumps(zoom, ensure_ascii=False)}")
    rep.check("双指放大了原图（出现 N.N× 提示）",
              bool(zoom.get("label")) and "×" in (zoom.get("label") or ""),
              json.dumps(zoom, ensure_ascii=False))
    page.screenshot(SHOTS / "real-zoom.png")


def tap_js_center(page: cdp.Page, expression: str) -> str:
    box = page.eval(expression)
    if not box:
        return "not-found"
    page.tap(box["x"], box["y"])
    return f"tapped:{box.get('text', '')}"


def tap_row(page: cdp.Page, name: str) -> str:
    return tap_js_center(
        page,
        f"""const re = new RegExp({json.dumps(name)});
           const row = [...document.querySelectorAll('.al, .folder-row, .row')]
             .find(n => re.test((n.innerText || '')));
           if (!row) return null;
           row.scrollIntoView({{ block: 'center' }});
           const r = row.getBoundingClientRect();
           return {{ x: r.x + r.width / 2, y: r.y + r.height / 2,
                     text: (row.innerText || '').replace(/\\s+/g, ' ').slice(0, 24) }};""",
    )
def scenario_content(page: cdp.Page, rep: Report) -> None:
    print("④ 内容页（H5 只能看 NAS 上已存的，本机目录浏览是 App 的事）")
    go(page, "pages/content/index", settle=2.0)
    body = text_of(page)
    rep.check("内容页给出「照片与视频 · 按时间看」入口", "照片与视频" in body and "按时间看" in body,
              body[:200].replace("\n", " / "))
    rep.check("H5 如实说明本机相册扫描不可用（不假装能扫）",
              "网页版没有这个能力" in body or "选择并立即备份" in body,
              body[:200].replace("\n", " / "))
    # 平板上量到过「存入：家里的 NAS」被标签栏压住 5px：底栏用写死的 62px 让位
    overlap = page.eval(
        """const bar = document.querySelector('.tabbar');
           const dest = document.querySelector('.dest');
           if (!bar || !dest) return null;
           return { barTop: Math.round(bar.getBoundingClientRect().top),
                    destBottom: Math.round(dest.getBoundingClientRect().bottom) };"""
    ) or {}
    rep.check("底部说明不被标签栏压住",
              bool(overlap) and overlap.get("destBottom", 10 ** 6) <= overlap.get("barTop", 0) + 1,
              json.dumps(overlap, ensure_ascii=False))
    page.screenshot(SHOTS / "real-content.png")


def dump(page: cdp.Page, route: str) -> None:
    go(page, route, settle=2.0)
    info = page.eval(
        """const seen = new Set();
           const classes = [];
           for (const n of document.querySelectorAll('[class]')) {
             const key = n.tagName + ':' + n.className;
             if (seen.has(key)) continue;
             seen.add(key);
             if (classes.length < 60) classes.push(key);
           }
           return { hash: location.hash, text: (document.body.innerText || '').slice(0, 900),
                    classes, inputs: [...document.querySelectorAll('input')]
                      .map(i => ({ ph: i.getAttribute('placeholder') || '', type: i.type })),
                    buttons: [...document.querySelectorAll('button,.btn,.primary')]
                      .map(n => (n.innerText || '').trim()).filter(Boolean).slice(0, 12) };"""
    )
    print(json.dumps(info, ensure_ascii=False, indent=1))


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", default="9333")
    ap.add_argument("--report", default=".workbuddy/artifacts/tabletcheck-final.json")
    ap.add_argument("--dump", default="")
    ap.add_argument("--only", default="")
    ap.add_argument("--lan", default="http://127.0.0.1:8686")
    ap.add_argument("--token", default="tablet-test-token")
    args = ap.parse_args()

    page = cdp.connect(int(args.port))
    print("目标：平板 WebView（cdp.connect 已自动修好调试口）")
    page.send("Page.enable")
    page.send("Runtime.enable")

    if args.dump:
        dump(page, args.dump)
        page.close()
        return 0

    want = {name.strip() for name in args.only.split(",") if name.strip()}
    rep = Report()
    started = time.time()
    steps = {
        "splash": lambda: scenario_splash(page, rep),
        "layout": lambda: scenario_layout(page, rep),
        "connect": lambda: scenario_connect(page, rep, args.lan, args.token),
        "content": lambda: scenario_content(page, rep),
        "album": lambda: scenario_album(page, rep),
    }
    for name, run in steps.items():
        if want and name not in want:
            continue
        run()

    rep.dump(args.report)
    print(f"\n{rep.passed}/{rep.passed + rep.failed} 通过，{rep.failed} 失败，"
          f"{time.time() - started:.1f}s → {args.report}")
    page.close()
    return 0 if rep.failed == 0 else 1


if __name__ == "__main__":
    sys.exit(main())

