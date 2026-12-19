"""相册卡失败态验收：用真实的 8686 NAS，只拦请求来制造「读不到」。

用法：
    python docs/ui-design/_shots/galleryerrorcheck.py        # 默认连 http://127.0.0.1:8686

断言：
1. 相册详情全拦：卡片显示「读取失败，点开可重试」，区块头出现「重试 N 个」，不再停在「待读取」
2. 只拦一个相册：只有那一张卡失败，同批其他相册照常显示张数
3. 失败的那张卡点进去：相册页说「这个相册暂时读不到」+ 重试，而不是「还没有照片」
4. 放开后点「重试 N 个」：失败卡片补上张数，重试入口消失
5. 正常相册能打开且不报「暂时读不到」；全程没有把失败错报成「请先连接 NAS」

每个用例都用新的 page：SPA 的 hash 路由对同一 URL 的 goto 不会重新加载，复用页面会读到上一步的旧 DOM。
"""

from __future__ import annotations

import asyncio
import json
import os
import sys
from pathlib import Path

from playwright.async_api import async_playwright

CHROME = os.path.expanduser("~/AppData/Local/ms-playwright/chromium-1228/chrome-win64/chrome.exe")
H5 = os.environ.get("H5_URL", "http://127.0.0.1:5199/")
PROFILE_FILE = Path(__file__).with_name("_profile.json")

CARDS = """
(() => {
  const cards = [...document.querySelectorAll('.al')].map((el) => ({
    name: (el.querySelector('.nm') || {}).textContent || '',
    count: (el.querySelector('.cnt') || {}).textContent || '',
    sub: (el.querySelector('.sub') || {}).textContent || '',
  }));
  const head = [...document.querySelectorAll('.section-heading')].map((el) => el.textContent.replace(/\\s+/g, ' ').trim());
  const state = [...document.querySelectorAll('.state-card, .empty-card, .inline-error')].map((el) => el.textContent.trim());
  return JSON.stringify({ cards, head, state, body: document.body ? document.body.innerText : '' });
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


async def read(page) -> dict:  # type: ignore[no-untyped-def]
    return json.loads(await page.evaluate(CARDS))


async def open_page(context, block):  # type: ignore[no-untyped-def]
    """新开一页，按 block(url)->bool 决定拦不拦相册详情请求。"""
    page = await context.new_page()
    aborted: list[str] = []

    async def gate(route):  # type: ignore[no-untyped-def]
        url = route.request.url
        # 只拦 deep 的那种（相册详情）；根目录那一次放行，否则整页进错误态就验不到卡片
        if "deep=1" in url and block(url):
            aborted.append(url.split("/api/v1/")[-1])
            await route.abort()
        else:
            await route.continue_()

    await page.route("**/api/v1/photos/dir*", gate)
    await page.goto(H5 + "#/pages/nas-gallery/index", wait_until="domcontentloaded")
    await page.wait_for_selector(".al", state="attached", timeout=45_000)
    await page.wait_for_timeout(3000)
    page.aborted = aborted  # type: ignore[attr-defined]
    return page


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

        # ① 相册详情全拦
        page = await open_page(context, lambda url: True)
        data = await read(page)
        subs = [card["sub"] for card in data["cards"]]
        report.check(subs and all("读取失败" in s for s in subs), "全部失败时卡片说读取失败", str(subs[:4]))
        report.check("待读取" not in json.dumps(data, ensure_ascii=False), "不再停在待读取")
        report.check(any("重试" in h for h in data["head"]), "区块头出现重试入口", str(data["head"]))
        report.check("请先连接 NAS" not in data["body"], "没有把失败错报成未连接")
        report.check(bool(page.aborted), "确实拦到了详情请求", str(page.aborted[:2]))
        await page.close()

        # ② 只拦「文档」
        target = "%E6%96%87%E6%A1%A3"
        page = await open_page(context, lambda url: target in url)
        data = await read(page)
        by_name = {card["name"]: card for card in data["cards"]}
        report.check("读取失败" in by_name.get("文档", {}).get("sub", ""), "只有被拦的相册失败", str(by_name.get("文档")))
        report.check("张" in by_name.get("照片", {}).get("count", ""), "其余相册照常显示张数", str(by_name.get("照片")))
        report.check("重试" in " ".join(data["head"]), "重试入口按失败数量出现", str(data["head"]))

        # ③ 点失败的那张卡
        await page.click(".al:has-text('文档')")
        await page.wait_for_timeout(3000)
        album = await read(page)
        report.check(any("暂时读不到" in s for s in album["state"]), "相册页说暂时读不到", str(album["state"]))
        report.check("还没有照片" not in album["body"], "没把失败说成空相册")
        await page.close()

        # ④ 放开后重试
        page = await open_page(context, lambda url: True)
        data = await read(page)
        had = any("重试" in h for h in data["head"])
        report.check(had, "重试前确实有失败卡片", str(data["head"]))
        await page.unroute("**/api/v1/photos/dir*")
        if had:
            await page.click(".section-heading .act:has-text('重试')")
            await page.wait_for_timeout(6000)
        data = await read(page)
        subs = [card["sub"] for card in data["cards"]]
        report.check(not any("读取失败" in s for s in subs), "重试后失败卡片补上内容", str(subs[:4]))
        report.check(not any("重试" in h for h in data["head"]), "重试入口消失", str(data["head"]))

        # ⑤ 正常相册能打开
        await page.click(".al:has-text('照片')")
        await page.wait_for_timeout(4000)
        album = await read(page)
        report.check("这个相册里还没有照片" not in album["body"], "有照片的相册不再被当成空", album["body"][:60])
        report.check(not any("读不到" in s for s in album["state"]), "相册页没有报错", str(album["state"]))
        await page.close()

        await browser.close()
    return report.finish()


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
