"""H5 Chromium playback acceptance with genuine audio and MP4 decoding.

Compatible CLI:
    python playercheck.py 5199 http://127.0.0.1:<shared-seed-port> <token>
    python playercheck.py 5199 --report .workbuddy/artifacts/video-current.json

With a supplied NAS, legacy WAV / mini-player checks use that service read-only.
Without one they use the disposable fixture. Video ALWAYS uses an owned random-
port real NAS and an original Canvas -> MediaRecorder MP4 (see video_fixture.py).
No synthetic API success, shared seed writes, package install, or ffmpeg is used.
This validates desktop H5 Chromium only, not iOS / Android or arbitrary codecs.
"""

import argparse
import hashlib
import json
import os
from pathlib import Path
import sys
import time
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import sync_playwright
from video_fixture import RealVideoNas, VIDEO_NAME, VIDEO_VIRTUAL, wav_bytes

EXE = os.environ.get("NAS_CHECK_CHROMIUM") or next((p for p in (r"C:\Program Files\Google\Chrome\Application\chrome.exe", r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe") if os.path.exists(p)), os.path.expanduser("~/AppData/Local/ms-playwright/chromium-1228/chrome-win64/chrome.exe"))
ROOT = Path(__file__).resolve().parents[3]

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


def seed_script(url: str, token: str) -> str:
    """Restore credentials before the first app script, not after Pinia exists."""
    cfg = json.dumps({"url": url, "token": token})
    return f"(() => {{ ({SEED})({cfg}); }})();"


GEOM = """() => {
  const nav = document.querySelector('.dock-nav');
  const mini = document.querySelector('.mini');
  if (!nav) return {err: 'no nav'};
  const g = (e) => { const r = e.getBoundingClientRect(), c = getComputedStyle(e);
    return {x: +r.left.toFixed(1), y: +r.top.toFixed(1), w: +r.width.toFixed(1), h: +r.height.toFixed(1),
            radius: c.borderRadius, bottom: +r.bottom.toFixed(1)}; };
  return {
    nav: g(nav),
    mini: mini ? g(mini) : null,
    gap: mini ? +(nav.getBoundingClientRect().top - mini.getBoundingClientRect().bottom).toFixed(1) : null,
    meta: mini ? (mini.querySelector('.mini-meta')?.textContent || '').trim() : '',
    name: mini ? (mini.querySelector('.mini-name')?.textContent || '').trim() : '',
    fill: mini ? (mini.querySelector('.mini-fill')?.getBoundingClientRect().width || 0) : 0,
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  };
}"""

AUDIO = """() => {
  const a = document.querySelector('audio');
  const card = document.querySelector('.mp-card');
  const fill = document.querySelector('.mp-fill');
  const times = [...document.querySelectorAll('.mp-times > *')].map(t => t.textContent.trim());
  const play = document.querySelector('.mp-play')?.textContent?.trim() || '';
  return {
    hasAudioEl: !!a,
    currentTime: a ? +a.currentTime.toFixed(2) : null,
    paused: a ? a.paused : null,
    error: a?.error?.code || null,
    src: a ? String(a.currentSrc || a.src) : '',
    cardVisible: !!card,
    times,
    play,
    fillWidth: fill ? +fill.getBoundingClientRect().width.toFixed(1) : 0,
  };
}"""

VIDEO = """() => {
  const v = document.querySelector('.mp-video video');
  const wrap = document.querySelector('.mp-video');
  const quality = v?.getVideoPlaybackQuality?.();
  return {
    visible: !!wrap,
    hasEl: !!v,
    src: v ? String(v.currentSrc || v.src || '') : '',
    readyState: v ? v.readyState : null,
    duration: v && Number.isFinite(v.duration) ? +v.duration.toFixed(3) : null,
    currentTime: v ? +v.currentTime.toFixed(3) : null,
    width: v?.videoWidth || 0,
    height: v?.videoHeight || 0,
    decodedFrames: v?.webkitDecodedFrameCount ?? null,
    decodedFrameMetric: 'webkitDecodedFrameCount',
    totalVideoFrames: quality?.totalVideoFrames ?? null,
    droppedFrames: quality?.droppedVideoFrames ?? v?.webkitDroppedFrameCount ?? null,
    paused: v?.paused ?? null,
    ended: v?.ended ?? null,
    seeking: v?.seeking ?? null,
    seekable: v ? Array.from({length: v.seekable.length}, (_, i) => [v.seekable.start(i), v.seekable.end(i)]) : [],
    error: v?.error ? {code: v.error.code, message: v.error.message} : null,
    uiError: document.querySelector('.mp-hint-bad')?.textContent?.trim() || '',
    title: document.querySelector('.mp-vtitle')?.textContent?.trim() || '',
  };
}"""


class Evidence:
    def __init__(self, args):
        self.args = args
        self.report = {"startedAt": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
                       "scope": "Desktop H5 Chromium only; not iOS/Android acceptance",
                       "h5": f"http://127.0.0.1:{args.port}/", "checks": [],
                       "audio": {}, "video": {}, "requests": [], "browserErrors": []}

    def check(self, name, cond, evidence=None):
        item = {"name": name, "passed": bool(cond)}
        if evidence is not None:
            item["evidence"] = evidence
        self.report["checks"].append(item)
        print(f"  {'✓' if cond else '✗'} {name}" + (f"   {evidence}" if evidence is not None else ""))
        return bool(cond)

    def save(self):
        checks = self.report["checks"]
        self.report["passed"] = sum(row["passed"] for row in checks)
        self.report["failed"] = sum(not row["passed"] for row in checks)
        self.report["finishedAt"] = time.strftime("%Y-%m-%dT%H:%M:%S%z")
        target = Path(self.args.report).resolve()
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(json.dumps(self.report, ensure_ascii=False, indent=2), encoding="utf-8")
        print(f"\n通过 {self.report['passed']} / {len(checks)}；报告 {target}")
        return 1 if self.report["failed"] else 0


def signed_url(url, long_token):
    parsed = urlsplit(url)
    query = parse_qs(parsed.query)
    return (parsed.path == "/api/v1/media/open" and set(query) == {"t", "s"}
            and bool(query.get("t")) and bool(query.get("s")) and long_token not in url)


def media_response(response, result, stage):
    if "/api/v1/" not in response.url:
        return
    request = response.request
    if request.method != "GET":
        result.report["browserErrors"].append({"nonReadOnlyRequest": request.method, "url": response.url})
    path = urlsplit(response.url).path
    if not path.startswith("/api/v1/media/"):
        return
    result.report["requests"].append({"stage": stage, "path": path, "url": response.url,
        "method": request.method, "status": response.status,
        "range": request.headers.get("range", ""),
        "contentType": response.headers.get("content-type", ""),
        "contentRange": response.headers.get("content-range", ""),
        "acceptRanges": response.headers.get("accept-ranges", ""),
        "contentLength": response.headers.get("content-length", ""),
        "hasAuthorization": bool(request.headers.get("authorization"))})


def new_page(browser, base, url, token, result, stage):
    context = browser.new_context(viewport={"width": 430, "height": 932})
    context.add_init_script(seed_script(url, token))
    # Capture real media events; do not drive progress by changing counters or timers.
    context.add_init_script("""(() => {
      window.__videoEvents = [];
      for (const name of ['loadedmetadata', 'loadeddata', 'playing', 'seeked', 'error', 'ended']) {
        document.addEventListener(name, event => {
          if (!(event.target instanceof HTMLVideoElement)) return;
          const v = event.target;
          window.__videoEvents.push({name, atMs: performance.now(), currentTime: v.currentTime,
            width: v.videoWidth, height: v.videoHeight, duration: Number.isFinite(v.duration) ? v.duration : null,
            error: v.error ? {code: v.error.code, message: v.error.message} : null});
        }, true);
      }
    })();""")
    page = context.new_page()
    page.on("response", lambda response: media_response(response, result, stage))
    page.on("pageerror", lambda error: result.report["browserErrors"].append({"stage": stage, "message": str(error)}))
    page.goto(base + "#/pages/nas-files/index", wait_until="load")
    page.locator(".flr").first.wait_for(timeout=15000)
    return context, page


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


def audio_checks(browser, result, url, token):
    print("\n① 音频：详情 → 播放 → 真解码")
    context, page = new_page(browser, result.report["h5"], url, token, result, "audio")
    try:
        enter(page, "家庭", "音乐")
        rows = page.eval_on_selector_all(".flr .n", "els => els.map(e => e.textContent.trim())")
        result.check("音乐目录列出了试听 WAV", any("试听" in row for row in rows), rows)
        page.locator(".flr", has_text="试听").first.click()
        result.check("详情浮层里出现播放按钮", page.locator(".act", has_text="播放").count() == 1)
        page.locator(".act", has_text="播放").first.click()
        page.locator(".mp-card").wait_for()
        page.wait_for_function("() => document.querySelector('audio')?.currentTime > .6", timeout=10000)
        a = page.evaluate(AUDIO)
        result.check("音频面板打开", a["cardVisible"], a["times"])
        result.check("音源是签名直链且不含长期令牌", signed_url(a["src"], token))
        if a["paused"]:
            page.locator(".mp-play").first.click()
        page.wait_for_timeout(1700)
        a2 = page.evaluate(AUDIO)
        result.check("WAV 真实解码且时间前进", a2["error"] is None and a2["currentTime"] > a["currentTime"] > .4,
                     {"before": a["currentTime"], "after": a2["currentTime"], "error": a2["error"]})
        result.check("音频进度条跟着动", a2["fillWidth"] > 4, a2["fillWidth"])
        result.check("音频时间轴是分:秒格式", bool(a2["times"]) and all(":" in value for value in a2["times"]), a2["times"])
        # Confirm that the legacy PCM fixture has not changed, including actual bytes.
        request = context.request
        ticket = request.get(url + "/api/v1/media/ticket", params={"path": "/photo/家庭/音乐/试听.wav"},
                             headers={"Authorization": "Bearer " + token})
        content = request.get(url + ticket.json()["url"]).body()
        result.check("旧 WAV 的480044字节与原正弦PCM保持一致", len(content) == 480044 and content == wav_bytes(),
                     {"bytes": len(content), "sha256": hashlib.sha256(content).hexdigest()})

        print("\n② 收起 → 迷你条")
        page.locator(".mp-grip").first.click()
        page.locator(".mini").wait_for()
        geometry = page.evaluate(GEOM)
        result.check("迷你条出现", geometry["mini"] is not None, geometry.get("meta"))
        if geometry["mini"]:
            # v4: 迷你条（r20）与 dock（r25）各用自己的圆角，宽度只差两侧各 1px；
            # 关键约束是水平居中对齐、不压导航、间距仍是 8px。
            result.check("迷你条与导航水平居中对齐", abs((geometry["mini"]["x"] + geometry["mini"]["w"] / 2) - (geometry["nav"]["x"] + geometry["nav"]["w"] / 2)) < 1.5, geometry)
            result.check("迷你条宽度接近导航（差 4px 内）", abs(geometry["mini"]["w"] - geometry["nav"]["w"]) < 4.1, geometry)
            result.check("导航实际高度64px", abs(geometry["nav"]["h"] - 64) < .6, geometry["nav"]["h"])
            result.check("迷你条与导航间距8px", abs((geometry["gap"] or 0) - 8) < 1.2, geometry["gap"])
            result.check("迷你条不压导航", geometry["mini"]["bottom"] <= geometry["nav"]["y"] + .5)
            result.check("迷你条写着播放中", "播放中" in geometry["meta"], geometry["meta"])
        result.check("页面无横向溢出", geometry["overflow"] <= 0, geometry["overflow"])
        print("\n③ 切到媒体，迷你条与播放持续")
        before = page.evaluate(AUDIO)["currentTime"]
        page.locator(".tab", has_text="相册").first.click()
        page.wait_for_timeout(2200)
        after = page.evaluate(AUDIO)
        geometry_after = page.evaluate(GEOM)
        result.check("换页后迷你条仍在", geometry_after["mini"] is not None, geometry_after.get("name"))
        result.check("跨页音频继续解码播放", after["currentTime"] > before and after["error"] is None,
                     {"before": before, "after": after["currentTime"]})
        result.check("跨页迷你条仍显示播放中", "播放中" in geometry_after["meta"], geometry_after["meta"])
        result.report["audio"] = {"nas": url, "initial": a, "advanced": a2, "geometry": geometry,
                                  "afterTab": after, "afterTabGeometry": geometry_after}
    finally:
        context.close()


def video_checks(browser, result, fixture):
    print("\n④ 原创真实 MP4：UI → 解码 → 时间推进 → seek")
    context, page = new_page(browser, result.report["h5"], fixture.url, fixture.token, result, "video")
    try:
        enter(page, "家庭", "视频")
        page.locator(".flr", has_text=VIDEO_NAME).first.click()
        page.locator(".act", has_text="播放").first.click()
        page.locator(".mp-video video").wait_for()
        page.wait_for_function("""() => {const v=document.querySelector('.mp-video video');
          return !!v && (!!v.error || (v.videoWidth > 0 && v.duration > 0 && v.currentTime > .3));}""", timeout=15000)
        first = page.evaluate(VIDEO)
        result.check("真正视频的全屏层打开", first["visible"] and first["hasEl"] and first["title"] == VIDEO_NAME, first["title"])
        result.check("视频UI真实尺寸320×180", first["width"] == 320 and first["height"] == 180,
                     {"width": first["width"], "height": first["height"]})
        result.check("视频UI真实时长与录制相符", first["duration"] is not None and 10 <= first["duration"] <= 14,
                     {"duration": first["duration"], "requestedSeconds": fixture.seconds})
        result.check("真实MP4无MediaError或播放器错误", first["error"] is None and not first["uiError"], first["error"] or first["uiError"])
        result.check("视频签名URL仅含短期t/s且无长期token", signed_url(first["src"], fixture.token))
        if first["paused"] and first["error"] is None:
            page.locator(".mp-video video").evaluate("v => v.play()")
        page.wait_for_timeout(1600)
        second = page.evaluate(VIDEO)
        result.check("视频currentTime真实前进", second["currentTime"] > first["currentTime"] + .5,
                     {"before": first["currentTime"], "after": second["currentTime"]})
        result.check("视频decodedFrames真实递增", first["decodedFrames"] is not None and second["decodedFrames"] > first["decodedFrames"] > 0,
                     {"before": first["decodedFrames"], "after": second["decodedFrames"], "dropped": second["droppedFrames"]})
        result.check("推进期间未出现解码错误", second["error"] is None and not second["uiError"] and not second["ended"])

        # Drive the real HTMLVideoElement exposed by the application's native H5
        # controls. Do not mutate Pinia/store time or any decoded-frame counters.
        seek_target = min(6.5, (second["duration"] or 0) - 2)
        seek_event = page.locator(".mp-video video").evaluate("""async (v, target) => {
          await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('real video seek timed out')), 8000);
            v.addEventListener('seeked', () => {clearTimeout(timer); resolve();}, {once:true});
            v.currentTime = target;
          });
          await v.play();
          return {target, at: v.currentTime, seeking: v.seeking};
        }""", seek_target)
        sought = page.evaluate(VIDEO)
        result.check("真实video seek触发seeked且到达目标", abs(seek_event["at"] - seek_target) < .35 and not seek_event["seeking"], seek_event)
        page.wait_for_timeout(1300)
        resumed = page.evaluate(VIDEO)
        result.check("seek后时间继续前进", resumed["currentTime"] > sought["currentTime"] + .5,
                     {"afterSeek": sought["currentTime"], "resumed": resumed["currentTime"]})
        result.check("seek后帧继续解码且无error", resumed["decodedFrames"] > sought["decodedFrames"]
                     and resumed["error"] is None and not resumed["uiError"] and not resumed["paused"],
                     {"afterSeekFrames": sought["decodedFrames"], "resumedFrames": resumed["decodedFrames"], "error": resumed["error"]})
        events = page.evaluate("() => window.__videoEvents")
        result.check("真实视频事件含metadata/playing/seeked且无error", {"loadedmetadata", "playing", "seeked"}.issubset({event["name"] for event in events})
                     and not any(event["name"] == "error" for event in events), events)
        result.report["video"] = {"initial": first, "advanced": second, "seek": seek_event,
                                  "afterSeek": sought, "resumed": resumed, "events": events,
                                  "seekScope": "Real H5 HTMLVideoElement.currentTime through browser media API; no store or clock mocking"}
    finally:
        context.close()


def network_checks(result, fixture):
    print("\n⑤ 真媒体网络层：签名 / MIME / Range 206")
    rows = result.report["requests"]
    tickets = [row for row in rows if row["path"].endswith("/ticket")]
    opens = [row for row in rows if row["path"].endswith("/open")]
    video = [row for row in opens if row["stage"] == "video"]
    result.check("ticket请求全部200", bool(tickets) and all(row["status"] == 200 for row in tickets),
                 {"count": len(tickets), "statuses": [row["status"] for row in tickets]})
    result.check("open请求全部200或206", bool(opens) and all(row["status"] in (200, 206) for row in opens),
                 {"count": len(opens), "statuses": [row["status"] for row in opens]})
    result.check("视频媒体元素真实Range请求得到206", bool(video) and any(row["range"] and row["status"] == 206 for row in video), video)
    result.check("视频MIME和Range响应头正确", bool(video) and all(row["contentType"].split(";")[0] == "video/mp4"
                 and row["acceptRanges"] == "bytes" and (row["status"] != 206 or row["contentRange"].startswith("bytes ")) for row in video))
    result.check("视频请求不带长期Authorization且URL只有签名", bool(video) and all(not row["hasAuthorization"] and signed_url(row["url"], fixture.token) for row in video))
    result.check("音频MIME保持WAV", any(row["stage"] == "audio" and row["contentType"].split(";")[0] in ("audio/wav", "audio/x-wav") for row in opens))
    result.check("无浏览器脚本异常和写请求", not result.report["browserErrors"], result.report["browserErrors"])


def parse_args():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("port", nargs="?", default="5199")
    parser.add_argument("nas_url", nargs="?", default="")
    parser.add_argument("token", nargs="?", default="")
    parser.add_argument("--chromium", default=EXE)
    parser.add_argument("--node", default=None)
    parser.add_argument("--report", default=str(ROOT / ".workbuddy/artifacts/video-current.json"))
    args = parser.parse_args()
    args.nas_url = args.nas_url.rstrip("/")
    if bool(args.nas_url) != bool(args.token):
        parser.error("NAS URL and token must be supplied together, or omitted together for the isolated fixture")
    return args


def main(args):
    result = Evidence(args)
    fixture = None
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=args.chromium,
            args=["--autoplay-policy=no-user-gesture-required", "--disable-background-timer-throttling"])
        result.report["browserVersion"] = browser.version
        try:
            fixture = RealVideoNas(playwright, browser, node=args.node)
            fixture.start()
            result.check("样本由真实MP4编码器生成且有活动帧", fixture.sample["drawnFrames"] > 100
                         and fixture.sample["mime"].startswith("video/mp4"), fixture.sample)
            audio_checks(browser, result, args.nas_url or fixture.url, args.token or fixture.token)
            video_checks(browser, result, fixture)
            network_checks(result, fixture)
        except Exception as error:
            result.check("完整播放验收无运行异常", False, str(error))
        finally:
            if fixture is not None:
                fixture.close()
                result.report["fixture"] = fixture.evidence()
                result.check("仅自建NAS已停止且临时目录已清理", all(fixture.cleanup.values()), fixture.cleanup)
            browser.close()
    return result.save()


if __name__ == "__main__":
    raise SystemExit(main(parse_args()))
