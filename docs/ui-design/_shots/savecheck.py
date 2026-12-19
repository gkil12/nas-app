"""保存到手机的验收（第十支脚本）。

验的是「真的下下来了」，不是「按钮点了有反应」：
  · 浏览器下载器必须真的接到一份文件，文件名是中文原名（服务端 filename* 生效）；
  · 字节数必须等于源文件（512 KB 填充样本，截断/换文件都会现形）；
  · 下载请求必须带 `dl=1`，响应必须是 `attachment`（否则跨源会导航走，把 SPA 顶掉）；
  · 同一张浮层上**主按钮只有一颗**：音视频是「播放」主、「保存」次；
    照片/文档反过来 —— 两颗同色等于没有主次。

用法（先在 dist/build/h5 起静态服务，再起 seed-nas.ts 拿真数据）：
    python savecheck.py 5199 http://127.0.0.1:<seed 端口> <token>
"""

import os
import sys
import tempfile

from playwright.sync_api import sync_playwright

EXE = os.environ.get("NAS_CHECK_CHROMIUM") or next(
    (p for p in (
        r"C:\Program Files\Google\Chrome\Application\chrome.exe",
        r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    ) if os.path.exists(p)),
    os.path.expanduser("~/AppData/Local/ms-playwright/chromium-1228/chrome-win64/chrome.exe"),
)
PORT = sys.argv[1] if len(sys.argv) > 1 else "5199"
BASE = f"http://127.0.0.1:{PORT}/"
NAS_URL = sys.argv[2] if len(sys.argv) > 2 else ""
NAS_TOKEN = sys.argv[3] if len(sys.argv) > 3 else ""
OUT = os.path.dirname(os.path.abspath(__file__))

# seed-nas.ts 给每个非 wav 文件写 512 KB 的填充字节（内容全是 7）。
# 用长度而不是哈希来断言：这一支要证的是「整份文件都到齐了」，
# 512 KB 恰好跨过两个 256 KB 下载缓冲，截断会立刻少一截。
SEED_BYTES = 512 * 1024

SEED = """(cfg) => {
  const now = Date.now();
  localStorage.setItem('nas.session.v1', JSON.stringify({
    token: cfg.token, expiresAt: now + 3600e3, tokenPrefix: 'ui', issuedAt: now,
  }));
  localStorage.setItem('nas.profile.v1', JSON.stringify({
    id: 'ui', name: 'UI 检查', lanUrl: cfg.url, wanUrl: '', token: cfg.token,
  }));
}"""


def seed_script(url: str, token: str) -> str:
    """会话必须在首帧之前就位：`goto` 只改 hash 属同文档跳转、不会重载，
    等 page.evaluate 之后再跳，Pinia 早已以空 localStorage 构造完。"""
    import json

    cfg = json.dumps({"url": url, "token": token})
    return f"(() => {{ ({SEED})({cfg}); }})();"


fails = []


def check(name, cond, detail=""):
    print(f"  {'✓' if cond else '✗'} {name}" + (f"   {detail}" if detail else ""))
    if not cond:
        fails.append(name)


def buttons(pg):
    """浮层上的按钮：文案 + 是不是主色。主色 = 有 `.act` 且不带 `.act-quiet`。"""
    return pg.eval_on_selector_all(
        ".det .act",
        """els => els.map(e => ({
             text: e.textContent.trim(),
             primary: !e.classList.contains('act-quiet'),
             bg: getComputedStyle(e).backgroundColor,
           }))""",
    )


def main():
    with sync_playwright() as p:
        br = p.chromium.launch(executable_path=EXE)
        ctx = br.new_context(viewport={"width": 430, "height": 932}, accept_downloads=True)
        ctx.add_init_script(seed_script(NAS_URL, NAS_TOKEN))
        pg = ctx.new_page()

        hits = []
        pg.on(
            "response",
            lambda r: hits.append((r.request.url, r.status, r.headers.get("content-disposition", "")))
            if "/api/v1/media/open" in r.url
            else None,
        )
        pg.on("console", lambda m: print("   console:", m.type, m.text) if m.type == "error" else None)

        pg.goto(BASE + "#/pages/nas-files/index", wait_until="load")
        pg.wait_for_timeout(1500)

        def click_row(name):
            """按文件名**完全相等**点一行。

            不用 `has_text`：它是子串匹配，「家庭」会先撞上「家庭预算 2026.xlsx」，
            一点就打开文件浮层，后面的点击全被 mask 接走。
            """
            ok = pg.evaluate(
                """(name) => {
                  const rows = [...document.querySelectorAll('.set .flr')];
                  const hit = rows.find(r => (r.querySelector('.n')?.textContent || '').trim() === name);
                  if (!hit) return false;
                  hit.click();
                  return true;
                }""",
                name,
            )
            if not ok:
                seen = pg.eval_on_selector_all(
                    ".set .flr .n", "els => els.map(e => e.textContent.trim())"
                )
                raise RuntimeError(f"找不到行：{name}；当前行：{seen}")
            pg.wait_for_timeout(900)

        def enter(*names):
            for n in names:
                click_row(n)

        # —— ① 文档：没有播放能力，保存就是主按钮 ——
        print("\n① 文档（项目合同.pdf）")
        enter("家庭", "项目")
        click_row("项目合同.pdf")
        pg.wait_for_timeout(500)

        rows = buttons(pg)
        print("   按钮:", [(r["text"], "主" if r["primary"] else "次") for r in rows])
        check("浮层里有「保存到手机」", any("保存到手机" in r["text"] for r in rows), str(len(rows)))
        check("★ 文档没有播放按钮", not any("播放" in r["text"] for r in rows))
        check("★ 保存是唯一的主按钮", sum(1 for r in rows if r["primary"]) == 1,
              f'主按钮 {sum(1 for r in rows if r["primary"])} 颗')

        tmp = tempfile.NamedTemporaryFile(delete=False, suffix=".pdf")
        tmp.close()
        with pg.expect_download(timeout=20000) as info:
            pg.locator(".det .act", has_text="保存到手机").first.click()
        dl = info.value
        dl.save_as(tmp.name)
        size = os.path.getsize(tmp.name)
        os.unlink(tmp.name)

        check("浏览器真的接到一份下载", dl is not None)
        check("★ 文件名是中文原名（filename* 生效）", dl.suggested_filename == "项目合同.pdf",
              dl.suggested_filename)
        check("★ 字节数与源文件一致（整份到齐）", size == SEED_BYTES, f"{size} / {SEED_BYTES}")

        pg.wait_for_timeout(400)
        note = pg.locator(".save-note").first
        shown = note.text_content() if note.count() else ""
        check("界面说清了「交给浏览器」而不是假装已保存", "浏览器" in (shown or ""), (shown or "").strip())

        dl_hits = [h for h in hits if "dl=1" in h[0]]
        check("★ 下载请求带 dl=1", bool(dl_hits), f"{len(dl_hits)} 条")
        check("★ 响应声明 attachment（否则跨源会导航走）",
              bool(dl_hits) and all("attachment" in h[2] for h in dl_hits),
              str([(h[1], h[2][:34]) for h in dl_hits]) if dl_hits else "无")
        check("下载状态是 200 或 206", bool(dl_hits) and all(h[1] in (200, 206) for h in dl_hits),
              str(sorted({h[1] for h in dl_hits})))

        pg.screenshot(path=os.path.join(OUT, "save-doc.png"))

        # —— ② 音频：能播，于是播放是主、保存是次 ——
        print("\n② 音频（试听.wav）：主次不能反")
        # 冷启动/刷新恢复已由 readycheck.py 单独验收。
        # 本例继续覆盖下载后的真实导航：关浮层 → 点面包屑回根目录。
        pg.locator(".mask").click(position={"x": 215, "y": 80})
        pg.wait_for_timeout(400)
        pg.locator(".crumb", has_text="根目录").first.click()
        pg.wait_for_timeout(900)
        enter("家庭", "音乐")
        click_row("试听.wav")
        pg.wait_for_timeout(500)

        rows = buttons(pg)
        print("   按钮:", [(r["text"], "主" if r["primary"] else "次") for r in rows])
        play = [r for r in rows if "播放" in r["text"]]
        save = [r for r in rows if "保存到手机" in r["text"]]
        check("音频有播放按钮", bool(play))
        check("★ 音频的主按钮是播放，不是保存", bool(play) and play[0]["primary"] and bool(save) and not save[0]["primary"])
        check("主按钮仍然只有一颗", sum(1 for r in rows if r["primary"]) == 1)
        check("★ H5 上音频也能下载（App 端才只有相册这条路）", bool(save))

        with pg.expect_download(timeout=20000) as info:
            pg.locator(".det .act", has_text="保存到手机").first.click()
        dl = info.value
        tmp = tempfile.NamedTemporaryFile(delete=False, suffix=".wav")
        tmp.close()
        dl.save_as(tmp.name)
        dlis = os.path.getsize(tmp.name)
        os.unlink(tmp.name)
        # 30 秒 8kHz 16bit 单声道 + 44 字节头 ≈ 480 KB；手写 WAV 的确切长度以 seed 为准，
        # 所以这里只锁「是个像样的 WAV、原名回来了」
        check("★ 音频下载非空且原名回来了", dlis > 1000 and dl.suggested_filename == "试听.wav",
              f"{dlis} 字节 / {dl.suggested_filename}")
        pg.screenshot(path=os.path.join(OUT, "save-audio.png"))

        br.close()

    print("\n结果")
    if fails:
        print(f"  {len(fails)} 项未通过：")
        for f in fails:
            print("   -", f)
        sys.exit(1)
    print("  全部通过")


main()
