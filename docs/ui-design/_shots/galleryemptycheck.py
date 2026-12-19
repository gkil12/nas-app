"""相册集分桶验收：有照片的排前面，0 张的目录折起来。

根目录来自真实的 8686 NAS（`/chunchu` 下就是 照片 / 文档 / 音乐 三个目录），
只把「相册详情」（`deep=1`）换成桩数据，于是同一台 NAS 既能演「只有一个相册有照片」，
也能演「三个相册张数不同」：形状永远和真实响应一致，不会因为自造字段把页面弄崩。

用法：
    python docs/ui-design/_shots/galleryemptycheck.py
"""

from __future__ import annotations

import asyncio
import json
import os
import sys
import time
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlparse

from playwright.async_api import async_playwright

CHROME = os.path.expanduser("~/AppData/Local/ms-playwright/chromium-1228/chrome-win64/chrome.exe")
H5 = os.environ.get("H5_URL", "http://127.0.0.1:5199/")
PROFILE_FILE = Path(__file__).with_name("_profile.json")
STAMP = 1_766_000_000_000

PROBE = """
(() => {
  const cards = [...document.querySelectorAll('.al')].map((el) => ({
    name: (el.querySelector('.nm') || {}).textContent || '',
    count: (el.querySelector('.cnt') || {}).textContent || '',
    sub: (el.querySelector('.sub') || {}).textContent || '',
  }));
  const toggle = [...document.querySelectorAll('.album-empty .act')]
    .map((el) => el.textContent.replace(/\\s+/g, ' ').trim());
  return JSON.stringify({ cards, toggle, body: document.body ? document.body.innerText : '' });
})()
"""


class Report:
    def __init__(self) -> None:
        self.passed = 0
        self.failed: list[str] = []

    def check(self, ok: bool, label: str, detail: str = "") -> None:
        if ok:
            self.passed += 1
            print(f"  ✓ {label}")
        else:
            self.failed.append(f"{label} {detail}".strip())
            print(f"  ✗ {label} {detail}")

    def finish(self) -> int:
        total = self.passed + len(self.failed)
        print(f"\n{self.passed}/{total} 通过")
        for item in self.failed:
            print("  ✗", item)
        return 0 if not self.failed else 1


def payload(path: str, count: int, dirs: list[dict]) -> dict:
    """和真实 `/photos/dir` 同形：根目录带 directories，相册详情带 media。"""
    name = path.rsplit("/", 1)[-1]
    return {
        "ok": True,
        "path": path,
        "enginePath": None,
        "directories": dirs,
        "media": [
            {"name": f"{name}-{index + 1}.jpg", "type": "photo", "size": 1024,
             "takenAt": STAMP - index * 3_600_000, "width": 1600, "height": 1200}
            for index in range(count)
        ],
        "total": count,
    }


async def open_gallery(context, counts: dict[str, int]):  # type: ignore[no-untyped-def]
    """counts 按目录名给张数；根目录那一次照常放行，好让真实目录结构参与。"""
    page = await context.new_page()

    async def stub(route):  # type: ignore[no-untyped-def]
        query = parse_qs(urlparse(route.request.url).query)
        path = unquote((query.get("path") or [""])[0])
        name = path.rsplit("/", 1)[-1]
        await route.fulfill(status=200, content_type="application/json",
                            body=json.dumps(payload(path, counts.get(name, 0), []), ensure_ascii=False))

    async def gate(route):  # type: ignore[no-untyped-def]
        if "deep=1" in route.request.url:
            await stub(route)
        else:
            await route.continue_()

    await page.route("**/api/v1/photos/dir*", gate)
    await page.goto(H5 + "#/pages/nas-gallery/index", wait_until="domcontentloaded")
    await page.wait_for_timeout(6000)
    return page


async def read(page) -> dict:  # type: ignore[no-untyped-def]
    return json.loads(await page.evaluate(PROBE))


async def main() -> int:
    report = Report()
    profile = json.loads(PROFILE_FILE.read_text(encoding="utf-8"))
    async with async_playwright() as playwright:
        browser = await playwright.chromium.launch(
            executable_path=CHROME if Path(CHROME).exists() else None,
            args=["--no-sandbox", "--disable-dev-shm-usage"],
        )
        context = await browser.new_context(viewport={"width": 420, "height": 860})
        await context.add_init_script(
            f"localStorage.setItem('nas.profile.v1', {json.dumps(json.dumps(profile))});"
        )

        # ① 只有「照片」有内容：它排在前面，另外两个折起来
        page = await open_gallery(context, {"照片": 4, "文档": 0, "音乐": 0})
        data = await read(page)
        names = [card["name"] for card in data["cards"]]
        report.check(names == ["照片"], "只有有照片的相册占位", str(names))
        report.check(data["cards"] and data["cards"][0]["count"] == "4 张", "张数照实显示", str(data["cards"][:1]))
        report.check(any("另有 2 个目录里没有照片" in t for t in data["toggle"]), "给出折叠入口", str(data["toggle"]))
        report.check("读取失败" not in data["body"] and "待读取" not in data["body"], "没有误报失败或待读取")

        # ② 展开 / 收起
        await page.click(".album-empty .act")
        await page.wait_for_timeout(800)
        opened = await read(page)
        opened_names = [card["name"] for card in opened["cards"]]
        report.check(opened_names[0] == "照片" and set(opened_names[1:]) == {"文档", "音乐"},
                     "展开后空目录排在后面", str(opened_names))
        report.check(any("收起没有照片的目录" in t for t in opened["toggle"]), "入口变成收起", str(opened["toggle"]))
        await page.click(".album-empty .act")
        await page.wait_for_timeout(600)
        folded = await read(page)
        report.check([card["name"] for card in folded["cards"]] == names, "再点一次收起", str(folded["cards"]))
        await page.close()

        # ③ 三个相册都有照片：按张数从多到少，没有折叠入口
        page = await open_gallery(context, {"照片": 4, "文档": 21, "音乐": 7})
        data = await read(page)
        ordered = [card["name"] for card in data["cards"]]
        report.check(ordered == ["文档", "音乐", "照片"], "按张数从多到少排", str(ordered))
        report.check([c["count"] for c in data["cards"]] == ["21 张", "7 张", "4 张"], "张数都对", str([c["count"] for c in data["cards"]]))
        report.check(data["toggle"] == [], "全都有照片时没有折叠入口", str(data["toggle"]))
        await page.close()

        # ④ 反向对照：全都 0 张 —— 一张卡都不留，但说清有几个目录
        page = await open_gallery(context, {"照片": 0, "文档": 0, "音乐": 0})
        data = await read(page)
        report.check(data["cards"] == [], "全空时不留假卡片", str(data["cards"]))
        report.check(any("另有 3 个目录里没有照片" in t for t in data["toggle"]), "全空时说清目录数", str(data["toggle"]))
        report.check("读取失败" not in data["body"], "全空不是读取失败")
        await page.close()

        await browser.close()
    return report.finish()


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
