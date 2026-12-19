"""H5 Chromium acceptance: mini-bar scrub, resume-after-reload, HEAD probing.

    python minicheck.py --report .workbuddy/artifacts/mini-current.json

Self-contained: it serves the current `client/dist/build/h5` build from a random
port and runs its own disposable NAS (see video_fixture.RealVideoNas) with a real
30-second WAV. No shared seed is written, no state is faked: playback position,
progress fill and resume point are read back from the real DOM and localStorage.

Touch is dispatched through CDP Input.dispatchTouchEvent so the hit area is
exercised by the compositor, not by DOM events dropped on an element we picked
ourselves. If touch dispatch is unavailable the script says so and falls back to
a synthetic TouchEvent, and reports which mechanism actually ran.
"""

import argparse
import json
import os
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import sys
import threading
import time
from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright
from video_fixture import RealVideoNas, wav_bytes

EXE = os.environ.get("NAS_CHECK_CHROMIUM") or next((p for p in (r"C:\Program Files\Google\Chrome\Application\chrome.exe", r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe") if os.path.exists(p)), os.path.expanduser("~/AppData/Local/ms-playwright/chromium-1228/chrome-win64/chrome.exe"))
ROOT = Path(__file__).resolve().parents[3]
H5 = ROOT / "client/dist/build/h5"
WAV_VIRTUAL = "/photo/家庭/音乐/试听.wav"
WAV_DISK = ("storage", "家庭", "音乐", "试听.wav")
WAV_BYTES = 480044
WAV_SECONDS = 30
RESUME_KEY = "nas.resume.v1"

try:
    sys.stdout.reconfigure(encoding="utf-8")
except (AttributeError, ValueError):
    pass

SEED = """(cfg) => {
  const now = Date.now();
  localStorage.setItem('nas.session.v1', JSON.stringify({
    token: cfg.token, expiresAt: now + 3600e3, tokenPrefix: 'ui', issuedAt: now,
  }));
  localStorage.setItem('nas.profile.v1', JSON.stringify({
    id: 'ui', name: 'UI 检查', lanUrl: cfg.url, wanUrl: '', token: cfg.token,
  }));
}"""

MINI = """() => {
  const mini = document.querySelector('.mini');
  const scrub = document.querySelector('.mini-scrub');
  const track = document.querySelector('.mini-progress');
  const fill = document.querySelector('.mini-fill');
  const tip = document.querySelector('.mini-tip');
  const card = document.querySelector('.mp-card');
  const audio = document.querySelector('audio');
  const box = (el) => el ? {left: +el.getBoundingClientRect().left.toFixed(1), top: +el.getBoundingClientRect().top.toFixed(1),
                           width: +el.getBoundingClientRect().width.toFixed(1),
                           height: +el.getBoundingClientRect().height.toFixed(1)} : null;
  const r = scrub ? box(scrub) : null;
  const probe = r ? document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) : null;
  const trackWidth = track ? track.getBoundingClientRect().width : 0;
  return {
    visible: !!mini,
    expanded: !!card,
    name: mini?.querySelector('.mini-name')?.textContent?.trim() || '',
    meta: mini?.querySelector('.mini-meta')?.textContent?.trim() || '',
    percent: fill && trackWidth ? +(fill.getBoundingClientRect().width / trackWidth * 100).toFixed(1) : null,
    tip: tip?.textContent?.trim() || '',
    tipped: !!tip,
    scrub: r,
    track: box(track),
    mini: box(mini),
    probeClass: probe ? String(probe.className || probe.tagName) : '',
    hasAudioEl: !!audio,
    currentTime: audio ? +audio.currentTime.toFixed(2) : null,
    paused: audio ? audio.paused : null,
    error: audio?.error?.code || null,
    resume: localStorage.getItem('nas.resume.v1'),
  };
}"""

TOUCH_JS = """({kind, ratio}) => {
  const scrub = document.querySelector('.mini-scrub');
  const track = document.querySelector('.mini-progress');
  const s = scrub.getBoundingClientRect();
  const t = track.getBoundingClientRect();
  const x = t.left + t.width * ratio;
  const y = s.bottom - 8;
  const touch = new Touch({identifier: 1, target: scrub, clientX: x, clientY: y,
                           pageX: x + scrollX, pageY: y + scrollY, radiusX: 6, radiusY: 6});
  const active = kind === 'touchend' || kind === 'touchcancel' ? [] : [touch];
  scrub.dispatchEvent(new TouchEvent(kind, {bubbles: true, cancelable: true, composed: true,
    touches: active, targetTouches: active, changedTouches: [touch]}));
  return {x: +x.toFixed(1), y: +y.toFixed(1)};
}"""

DRAG_JS = """({from, to, steps}) => {
  const scrub = document.querySelector('.mini-scrub');
  const track = document.querySelector('.mini-progress');
  const s = scrub.getBoundingClientRect();
  const t = track.getBoundingClientRect();
  const y = s.bottom - 8;
  const at = (ratio) => t.left + t.width * ratio;
  const send = (type, x) => {
    const touch = new Touch({identifier: 1, target: scrub, clientX: x, clientY: y,
                             pageX: x + scrollX, pageY: y + scrollY, radiusX: 6, radiusY: 6});
    const active = type === 'touchend' ? [] : [touch];
    scrub.dispatchEvent(new TouchEvent(type, {bubbles: true, cancelable: true, composed: true,
      touches: active, targetTouches: active, changedTouches: [touch]}));
  };
  send('touchstart', at(from));
  for (let i = 1; i <= steps; i += 1) send('touchmove', at(from + (to - from) * i / steps));
  send('touchend', at(to));
}"""


class Static:
    """Serve the built H5 on a random port; no-store so a rebuild is never cached."""

    class Handler(SimpleHTTPRequestHandler):
        def end_headers(self):
            self.send_header("Cache-Control", "no-store, max-age=0")
            super().end_headers()

        def log_message(self, *args):
            pass

    def __init__(self, directory: Path):
        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), partial(self.Handler, directory=str(directory)))
        self.port = self.httpd.server_address[1]
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)

    def start(self):
        self.thread.start()
        return self

    def close(self):
        self.httpd.shutdown()
        self.httpd.server_close()


class Report:
    def __init__(self, args):
        self.args = args
        self.data = {"startedAt": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
                     "scope": "Desktop H5 Chromium only; not iOS/Android acceptance",
                     "checks": [], "requests": [], "browserErrors": [], "drag": {}}

    def check(self, name, cond, evidence=None):
        self.data["checks"].append({"name": name, "passed": bool(cond),
                                    **({"evidence": evidence} if evidence is not None else {})})
        print(f"  {'✓' if cond else '✗'} {name}" + (f"   {evidence}" if evidence is not None else ""))
        return bool(cond)

    def save(self):
        checks = self.data["checks"]
        self.data["passed"] = sum(row["passed"] for row in checks)
        self.data["failed"] = sum(not row["passed"] for row in checks)
        self.data["finishedAt"] = time.strftime("%Y-%m-%dT%H:%M:%S%z")
        target = Path(self.args.report).resolve()
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(json.dumps(self.data, ensure_ascii=False, indent=2), encoding="utf-8")
        print(f"\n通过 {self.data['passed']} / {len(checks)}；报告 {target}")
        return 1 if self.data["failed"] else 0


def seed_script(url: str, token: str) -> str:
    return f"(() => {{ ({SEED})({json.dumps({'url': url, 'token': token})}); }})();"


def enter(page, *names):
    for name in names:
        with page.expect_response(lambda response: urlsplit(response.url).path == "/api/v1/fs/list"
                                  and response.status == 200) as pending:
            page.locator(".flr", has_text=name).first.click()
        expected = sorted(entry["name"] for entry in pending.value.json()["entries"])
        page.wait_for_function("""({name, expected}) => {
          const crumb = document.querySelector('.crumb.on')?.textContent?.trim();
          const names = [...document.querySelectorAll('.flr .n')].map(e => e.textContent.trim()).sort();
          return crumb === name && JSON.stringify(names) === JSON.stringify(expected);
        }""", arg={"name": name, "expected": expected})


def drag(page, cdp, start: float, end: float, steps: int = 6):
    """Drag along the real progress track. Returns {mechanism, ...}.

    CDP touch is preferred: the compositor does the hit test, so a mispositioned
    hot zone fails here instead of silently receiving a synthetic event. If the
    browser refuses touch dispatch we say so and fall back to a synthetic
    `TouchEvent` (which still exercises the handlers, just not the hit area).
    """
    state = page.evaluate(MINI)
    track, scrub = state["track"], state["scrub"]
    if not track or not scrub:
        return {"mechanism": "none", "error": "no .mini-progress / .mini-scrub"}
    x0 = track["left"] + track["width"] * start
    x1 = track["left"] + track["width"] * end
    y = scrub["top"] + scrub["height"] - 8
    handled = False
    if cdp is not None:
        try:
            cdp.send("Emulation.setTouchEmulationEnabled", {"enabled": True, "maxTouchPoints": 5})
            cdp.send("Input.dispatchTouchEvent", {"type": "touchStart",
                                                  "touchPoints": [{"x": x0, "y": y, "id": 1}]})
            for i in range(1, steps + 1):
                cdp.send("Input.dispatchTouchEvent", {"type": "touchMove", "touchPoints": [
                    {"x": x0 + (x1 - x0) * i / steps, "y": y, "id": 1}]})
            handled = page.evaluate(MINI)["tipped"]
            cdp.send("Input.dispatchTouchEvent", {"type": "touchEnd", "touchPoints": []})
        except Exception as error:  # noqa: BLE001 - recorded, fallback follows
            print(f"    (CDP touch 不可用：{error}；改用合成 TouchEvent)")
        finally:
            try:
                cdp.send("Emulation.setTouchEmulationEnabled", {"enabled": False})
            except Exception:  # noqa: BLE001
                pass
    mechanism = "cdp" if handled else "synthetic"
    if not handled:
        page.evaluate(DRAG_JS, {"from": start, "to": end, "steps": steps})
    return {"mechanism": mechanism, "from": start, "to": end,
            "x0": round(x0, 1), "x1": round(x1, 1), "y": round(y, 1)}


def main(args):
    if not H5.exists():
        raise SystemExit(f"missing build: {H5} (run npm run build:h5 in client/)")
    report = Report(args)
    static = Static(H5).start()
    base = f"http://127.0.0.1:{static.port}/"
    report.data["h5"] = base
    report.check("静态服务指向本次 H5 构建产物", H5.exists(), str(H5))

    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=args.chromium,
            args=["--autoplay-policy=no-user-gesture-required", "--disable-background-timer-throttling"])
        report.data["browserVersion"] = browser.version
        fixture = None
        try:
            fixture = RealVideoNas(playwright, browser, node=args.node)
            fixture.start()
            context = browser.new_context(viewport={"width": 430, "height": 932})
            context.add_init_script(seed_script(fixture.url, fixture.token))
            page = context.new_page()
            page.on("pageerror", lambda error: report.data["browserErrors"].append({"message": str(error)}))
            page.on("request", lambda request: report.data["requests"].append(
                {"method": request.method, "path": urlsplit(request.url).path}))
            cdp = context.new_cdp_session(page)
            page.goto(base + "#/pages/nas-files/index", wait_until="load")
            page.locator(".flr").first.wait_for(timeout=20000)

            print("\n① 打开音频 → 收起 → 拖动热区")
            enter(page, "家庭", "音乐")
            page.locator(".flr", has_text="试听").first.click()
            page.locator(".act", has_text="播放").first.click()
            page.locator(".mp-card").wait_for()
            page.wait_for_function("() => document.querySelector('audio')?.currentTime > .8", timeout=15000)
            page.locator(".mp-grip").first.click()
            page.locator(".mini").wait_for()
            before = page.evaluate(MINI)
            report.check("收起后迷你条出现", before["visible"] and not before["expanded"], before["meta"])
            report.check("热区高 24px 且横跨整条", before["scrub"] is not None
                         and abs(before["scrub"]["height"] - 24) < .6
                         and abs(before["scrub"]["width"] - before["mini"]["width"]) < .6, before["scrub"])
            report.check("热区命中：该点最上层元素就是 .mini-scrub",
                         "mini-scrub" in before["probeClass"], before["probeClass"])

            # 拖到 60%：先看拖动中的预览，再看松手后的真实 seek。
            press = page.evaluate(TOUCH_JS, {"kind": "touchstart", "ratio": .6})
            mid = page.evaluate(MINI)
            report.check("拖动中显示预览时间（不边拖边 seek）",
                         mid["tipped"] and mid["tip"] == "0:18", {"tip": mid["tip"],
                         "stillAt": mid["currentTime"], "press": press})
            report.check("预览期间播放头没动", abs((mid["currentTime"] or 0) - (before["currentTime"] or 0)) < 1.5,
                         {"before": before["currentTime"], "during": mid["currentTime"]})
            page.evaluate(TOUCH_JS, {"kind": "touchend", "ratio": .6})
            page.wait_for_timeout(700)
            seeked = page.evaluate(MINI)
            report.check("松手后播放头跳到 60%（≈18s）",
                         seeked["currentTime"] is not None and abs(seeked["currentTime"] - 18) < 1.2,
                         seeked["currentTime"])
            report.check("进度条跟到 60%", abs((seeked["percent"] or 0) - 60) < 3, seeked["percent"])
            report.check("拖动不会误展开播放器", not seeked["expanded"])
            saved = json.loads(seeked["resume"] or "null") or {}
            report.check("拖动位置立刻落盘（切走也不丢）",
                         abs((saved.get("position") or 0) - 18) < 2 and saved.get("kind") == "audio",
                         {"position": saved.get("position"), "duration": saved.get("duration")})

            print("\n② 刷新 → 从续听点恢复（暂停态，不自动播）")
            page.reload(wait_until="load")
            page.locator(".mini").wait_for(timeout=15000)
            restored = page.evaluate(MINI)
            report.check("刷新后迷你条从续听点回来", restored["visible"] and not restored["expanded"],
                         {"name": restored["name"], "meta": restored["meta"]})
            report.check("恢复的是暂停态，且没有偷偷自动播", restored["meta"].endswith("已暂停")
                         and not restored["hasAudioEl"], {"meta": restored["meta"],
                         "audioEl": restored["hasAudioEl"]})
            report.check("恢复的进度约 60%", abs((restored["percent"] or 0) - 60) < 4, restored["percent"])
            page.locator(".mini-btn").first.click()
            # 恢复出来的迷你条带着 src 与位置，`seek(18)` 会让 currentTime 立刻变成 18 ——
            # 所以「等时间」证明不了播放开始，得等文案真的翻成「播放中」。
            page.wait_for_function("""() => document.querySelector('.mini-meta')?.textContent?.includes('播放中')
                                       && document.querySelector('audio')?.currentTime > 18""", timeout=15000)
            resumed = page.evaluate(MINI)
            report.check("按播放从续听点接着放（不是从头）",
                         resumed["currentTime"] is not None and resumed["currentTime"] > 18
                         and resumed["error"] is None, {"at": resumed["currentTime"], "error": resumed["error"]})
            report.check("续播时文案变成播放中", "播放中" in resumed["meta"], resumed["meta"])
            page.wait_for_timeout(1500)
            advancing = page.evaluate(MINI)
            report.check("续播后时间真实前进", advancing["currentTime"] > (resumed["currentTime"] or 0) + .5,
                         {"from": resumed["currentTime"], "to": advancing["currentTime"]})

            print("\n③ 拖到 20% 再切页：位置不丢、迷你条常在")
            report.data["drag"] = drag(page, cdp, .15, .2, steps=3)
            report.check("拖动由浏览器真实触摸命中驱动（CDP）",
                         report.data["drag"].get("mechanism") == "cdp", report.data["drag"])
            page.wait_for_timeout(600)
            moved = page.evaluate(MINI)
            report.check("第二次拖动把播放头拖回 20%（≈6s）",
                         moved["currentTime"] is not None and abs(moved["currentTime"] - 6) < 1.4,
                         moved["currentTime"])
            position_before_tab = moved["currentTime"]
            page.locator(".tab", has_text="相册").first.click()
            page.wait_for_timeout(1200)
            after_tab = page.evaluate(MINI)
            report.check("切到相册后迷你条仍在", after_tab["visible"], after_tab["name"])
            report.check("切页后播放从拖动位置继续", after_tab["currentTime"] > position_before_tab,
                         {"before": position_before_tab, "after": after_tab["currentTime"]})

            print("\n④ HEAD：只回头、不读盘")
            ticket = context.request.get(fixture.url + "/api/v1/media/ticket", params={"path": WAV_VIRTUAL},
                                         headers={"Authorization": "Bearer " + fixture.token})
            open_url = fixture.url + ticket.json()["url"]
            head = context.request.head(open_url)
            headers = {key.lower(): value for key, value in head.headers.items()}
            report.check("HEAD 直链回 200", head.status == 200, f"HTTP {head.status}")
            report.check("HEAD 的头与 GET 一致（长度 / 类型 / Range）",
                         headers.get("content-length") == str(480044)
                         and headers.get("content-type", "").startswith("audio/")
                         and headers.get("accept-ranges") == "bytes",
                         {key: headers.get(key) for key in ("content-length", "content-type", "accept-ranges")})
            report.check("HEAD 没有正文", head.body() == b"", len(head.body()))
            ranged = context.request.head(open_url, headers={"Range": "bytes=10-19"})
            report.check("HEAD + Range 回 206", ranged.status == 206, f"HTTP {ranged.status}")
            ranged_headers = {key.lower(): value for key, value in ranged.headers.items()}
            report.check("HEAD + Range 的 content-range 与 GET 一致",
                         ranged_headers.get("content-range") == "bytes 10-19/480044",
                         ranged_headers.get("content-range"))
            over = context.request.head(open_url, headers={"Range": "bytes=999999-1000000"})
            report.check("HEAD 越界回 416", over.status == 416, f"HTTP {over.status}")
            unsigned = context.request.head(open_url.split("?")[0])
            report.check("HEAD 不带签名回 403", unsigned.status == 403, f"HTTP {unsigned.status}")

            print("\n⑤ 文件被删 → 刷新：迷你条自行消失")
            wav_disk = fixture.root.joinpath(*WAV_DISK)
            wav_disk.unlink()
            page.reload(wait_until="load")
            # 恢复先挂一条暂停的迷你条，再探 ticket；404 之后迷你条与续听点一起消失。
            page.wait_for_function("""() => !document.querySelector('.mini')
                                       && !localStorage.getItem('nas.resume.v1')""", timeout=20000)
            gone = page.evaluate(MINI)
            report.check("删掉的文件的迷你条不再出现", not gone["visible"], {"visible": gone["visible"]})
            report.check("失效的续听点也被清掉", gone["resume"] is None, gone["resume"])

            print("\n⑥ 关闭播放器 → 刷新不复活")
            wav_disk.write_bytes(wav_bytes())
            # 上一轮停在「媒体」标签页，直接 reload 会回到媒体页；这里显式回到文件页
            page.goto(base + "#/pages/nas-files/index", wait_until="load")
            page.locator(".flr").first.wait_for(timeout=20000)
            enter(page, "家庭", "音乐")
            page.locator(".flr", has_text="试听").first.click()
            page.locator(".act", has_text="播放").first.click()
            page.wait_for_function("() => document.querySelector('audio')?.currentTime > .8", timeout=15000)
            page.locator(".mp-grip").first.click()
            page.locator(".mini").wait_for()
            page.locator(".mini-btn.quiet").first.click()
            page.wait_for_function("() => !document.querySelector('.mini')", timeout=10000)
            closed = page.evaluate(MINI)
            report.check("点 × 后迷你条立刻消失", not closed["visible"])
            report.check("关闭同时清掉续听点", closed["resume"] is None, closed["resume"])
            page.reload(wait_until="load")
            page.wait_for_timeout(1500)
            after_close = page.evaluate(MINI)
            report.check("刷新后也不复活", not after_close["visible"])

            print("\n⑦ 请求审计")
            methods = sorted({row["method"] for row in report.data["requests"]})
            report.check("浏览器只发 GET/HEAD", set(methods) <= {"GET", "HEAD"}, methods)
            report.check("无页面脚本异常", not report.data["browserErrors"], report.data["browserErrors"])
            context.close()
        except Exception as error:  # noqa: BLE001 - reported as a failed check, not swallowed
            report.check("完整验收无运行异常", False, f"{type(error).__name__}: {error}")
        finally:
            if fixture is not None:
                fixture.close()
                report.data["fixture"] = fixture.evidence()
                report.check("仅自建 NAS 已停止且临时目录已清理", all(fixture.cleanup.values()), fixture.cleanup)
            browser.close()
    static.close()
    return report.save()


def parse_args():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--chromium", default=EXE)
    parser.add_argument("--node", default=None)
    parser.add_argument("--report", default=str(ROOT / ".workbuddy/artifacts/mini-current.json"))
    return parser.parse_args()


if __name__ == "__main__":
    raise SystemExit(main(parse_args()))
