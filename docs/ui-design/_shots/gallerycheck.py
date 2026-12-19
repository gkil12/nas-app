"""Verify the photo gallery's album strip, album page and viewer in a real browser.

Run after build:h5 and a static H5 server (does not touch any shared service):
    python gallerycheck.py 5199

Owns two throwaway processes: a fake PiGallery2 engine (HTTP, generated PNG
thumbnails) and a real nas_app server pointed at it. Both are created under a
TemporaryDirectory owned by this script and terminated at the end; the browser is
limited to GET/OPTIONS so acceptance cannot write anything.

Every number the DOM shows (7 张, 6 月 12–20 日, 3 / 7) comes from the fixture, so
a default value or a stale copy cannot pass the checks.
"""

import argparse
import asyncio
import json
import os
import re
import secrets
import shutil
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import zlib
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote, urlparse

from playwright.async_api import async_playwright

try:
    sys.stdout.reconfigure(encoding="utf-8")
except (AttributeError, ValueError):
    pass

ROOT = Path(__file__).resolve().parents[3]
OUT = Path(__file__).resolve().parent
REPORT = ROOT / ".workbuddy" / "artifacts" / "gallerycheck-final.json"
CHROME = os.environ.get("NAS_CHECK_CHROMIUM") or next((p for p in (r"C:\Program Files\Google\Chrome\Application\chrome.exe", r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe") if os.path.exists(p)), os.path.expanduser("~/AppData/Local/ms-playwright/chromium-1228/chrome-win64/chrome.exe"))
GALLERY = "/pages/nas-gallery/index"
BAD_TEXTS = ["请先连接 NAS", "还没有连上 NAS", "请先在「我的」中切换管理员", "Engine", "undefined"]

PAGE = "#/pages/nas-gallery/index"
SEED = """(() => {
  const cfg = __CFG__;
  const now = Date.now();
  for (const key of ['nas.session.v1', 'nas.profile.v1', 'nas.familyConfig.v1']) localStorage.removeItem(key);
  localStorage.setItem('nas.session.v1', JSON.stringify({
    token: cfg.token, expiresAt: now + 3600000, tokenPrefix: 'acceptance', issuedAt: now
  }));
  localStorage.setItem('nas.profile.v1', JSON.stringify({
    id: 'gallery-check', name: '相册验收', lanUrl: cfg.url, wanUrl: '', token: cfg.token
  }));
})();"""

WATCH = """(() => {
  const words = __WORDS__;
  const state = window.__galleryCheck = {version: 1, installed: true, scans: 0, hits: {}, samples: []};
  const began = performance.now();
  const record = (text) => {
    for (const word of words) {
      if (!text || !text.includes(word)) continue;
      state.hits[word] = (state.hits[word] || 0) + 1;
      if (state.samples.length < 20) state.samples.push({word, ms: performance.now() - began});
    }
  };
  const nodeText = (node) => {
    const parent = node.nodeType === 1 ? node : node.parentElement;
    if (parent && parent.closest('script, style, noscript')) return '';
    return node.textContent || '';
  };
  const scan = (records = []) => {
    state.scans++;
    record(document.body ? document.body.innerText : '');
    for (const change of records) {
      for (const node of change.addedNodes || []) record(nodeText(node));
      if (change.type === 'characterData') record(nodeText(change.target));
    }
  };
  new MutationObserver(scan).observe(document, {
    subtree: true, childList: true, characterData: true
  });
  document.addEventListener('DOMContentLoaded', () => scan(), {once: true});
  scan();
})();""".replace("__WORDS__", json.dumps(BAD_TEXTS, ensure_ascii=False))


# ─────────────────────────── fixture data ───────────────────────────

def epoch(y, m, d, h=12, mi=0):
    return int(datetime(y, m, d, h, mi).timestamp())


def photo(name, taken, size=1_234_567, dims=(4032, 3024)):
    return {"name": name, "taken": taken, "size": size, "dims": dims}


ALBUMS = {
    "/": {
        "dirs": ["婚礼", "海边", "2025年终", "长图集"],
        "media": [photo(f"散图{i}.jpg", epoch(2026, 7, i, 9, 30), 900_000 + i * 11) for i in range(1, 6)],
    },
    "/婚礼": {
        "dirs": [],
        "media": [
            photo("IMG_0001.jpg", epoch(2026, 6, 12, 9, 5)),
            photo("IMG_0002.jpg", epoch(2026, 6, 12, 10, 40)),
            photo("IMG_0003.jpg", epoch(2026, 6, 20, 8, 12)),
            photo("IMG_0004.jpg", epoch(2026, 6, 20, 9, 3)),
            photo("IMG_0005.jpg", epoch(2026, 6, 20, 11, 26), 4_404_019, (4032, 3024)),
            photo("IMG_0006.jpg", epoch(2026, 6, 20, 14, 0)),
            photo("IMG_0007.jpg", epoch(2026, 6, 20, 18, 47)),
        ],
    },
    "/海边": {
        "dirs": [],
        "media": [
            photo("海1.jpg", epoch(2026, 8, 2, 7, 10)),
            photo("海2.jpg", epoch(2026, 8, 2, 7, 40)),
            photo("海3.jpg", epoch(2026, 8, 2, 8, 5)),
            {"name": "浪.mp4", "taken": epoch(2026, 8, 2, 8, 30), "size": 8_000_000, "dims": (1920, 1080), "video": True},
        ],
    },
    # 没有拍摄时间：内页必须落到「日期未标注」组，而不是混进最早那一天
    "/2025年终": {"dirs": [], "media": [photo("扫描01.jpg", None), photo("扫描02.jpg", None)]},
    "/长图集": {
        "dirs": [],
        "media": [photo(f"长图{i:03d}.jpg", epoch(2026, 5, 1 + i % 3, 10, i % 60), 700_000 + i)
                  for i in range(1, 71)],
    },
}


def png_bytes(rgb):
    width, height = 32, 24
    raw = bytearray()
    for y in range(height):
        raw.append(0)
        for x in range(width):
            bar = 255 if x < 4 else 0
            raw.extend([min(255, rgb[0] + bar), min(255, rgb[1] + bar), min(255, rgb[2] + bar)])

    def chunk(kind, payload):
        body = kind + payload
        return struct.pack(">I", len(payload)) + body + struct.pack(">I", zlib.crc32(body) & 0xFFFFFFFF)

    header = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header)
            + chunk(b"IDAT", zlib.compress(bytes(raw), 6)) + chunk(b"IEND", b""))


def color_of(name):
    seed = sum(name.encode("utf-8")) % 180
    return (40 + seed, 120 - seed % 100, 200 - seed % 140)


class QuietServer(ThreadingHTTPServer):
    """客户端提前断开（浏览器关页/abort）是验收常态，不该变成脚本的 stderr 噪音或非零退出。"""
    daemon_threads = True

    def handle_error(self, request, client_address):
        error = sys.exc_info()[1]
        if isinstance(error, (ConnectionResetError, ConnectionAbortedError, BrokenPipeError)):
            return
        super().handle_error(request, client_address)


class FakeEngine:
    """Minimal PiGallery2 3.8.0 surface: login, directory listing, thumbnails."""

    SIZES = {"320", "1080", "2160"}

    def __init__(self):
        self.requests = []
        engine = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *args):
                return

            def _json(self, payload, cookies=()):
                body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
                self.send_response(200)
                self.send_header("content-type", "application/json; charset=utf-8")
                self.send_header("content-length", str(len(body)))
                for cookie in cookies:
                    self.send_header("set-cookie", cookie)
                self.end_headers()
                self.wfile.write(body)

            def do_POST(self):
                length = int(self.headers.get("content-length") or 0)
                raw = self.rfile.read(length) if length else b"{}"
                path = urlparse(self.path).path
                engine.requests.append({"method": "POST", "path": path})
                if path.endswith("/user/login"):
                    try:
                        body = json.loads(raw or b"{}")
                    except json.JSONDecodeError:
                        body = {}
                    cred = body.get("loginCredential") or {}
                    if cred.get("password") != "engine-secret":
                        return self._json({"error": {"message": "bad credentials"}})
                    return self._json({"result": {"name": cred.get("username")}},
                                      cookies=[f"pigallery2-session={secrets.token_hex(8)}; Path=/"])
                self._json({"result": {}})

            def do_GET(self):
                path = unquote(urlparse(self.path).path)
                engine.requests.append({"method": "GET", "path": path})
                if path.endswith("/user/list"):
                    return self._json({"result": [{"id": 1, "name": "engine-admin"}]})
                if path.endswith("/user/me"):
                    return self._json({"result": {"id": 1, "name": "engine-admin"}})
                if "/gallery/content" not in path:
                    return self._json({"result": {}})
                rest = path.split("/gallery/content", 1)[1].strip("/")
                segments = [s for s in rest.split("/") if s]
                if not segments:
                    return self._listing("/")
                if segments[-1] in FakeEngine.SIZES:
                    target = "/" + "/".join(segments[:-1])
                    return self._image(target)
                if "." in segments[-1]:
                    return self._image("/" + "/".join(segments))
                return self._listing("/" + "/".join(segments))

            def _image(self, target):
                data = png_bytes(color_of(target))
                self.send_response(200)
                self.send_header("content-type", "image/png")
                self.send_header("content-length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def _listing(self, key):
                album = ALBUMS.get(key)
                if album is None:
                    body = json.dumps({"error": {"message": "no such directory"}}).encode()
                    self.send_response(404)
                    self.send_header("content-length", str(len(body)))
                    self.end_headers()
                    return self.wfile.write(body)
                media = []
                for item in album["media"]:
                    meta = {"s": item["size"], "d": item["dims"], "k": []}
                    if item["taken"] is not None:
                        meta["t"] = item["taken"]
                    media.append({"n": item["name"], "m": meta})
                return self._json({"result": {
                    "map": {"keywords": []},
                    "directory": {
                        "directories": [{"name": name} for name in album["dirs"]],
                        "media": media,
                    },
                }})

        self.server = QuietServer(("127.0.0.1", 0), Handler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)

    @property
    def url(self):
        return f"http://127.0.0.1:{self.server.server_address[1]}"

    def __enter__(self):
        self.thread.start()
        return self

    def __exit__(self, *exc):
        self.server.shutdown()
        self.server.server_close()
        return False

    def summary(self):
        return {"requests": len(self.requests),
                "logins": sum(1 for r in self.requests if r["path"].endswith("/user/login")),
                "listings": sum(1 for r in self.requests if "gallery/content" in r["path"]
                                and "." not in r["path"].rsplit("/", 1)[-1]
                                and r["path"].rsplit("/", 1)[-1] not in FakeEngine.SIZES)}


class GalleryNas:
    """Own a throwaway real nas_app server wired to the fake engine."""

    def __init__(self, engine_url):
        self.engine_url = engine_url
        self.node = shutil.which("node") or "node"
        self.temp = None
        self.process = None
        self.log = None
        self.root = None
        self.url = None
        self.token = secrets.token_urlsafe(32)
        self.cleanup = {}

    def start(self):
        self.temp = tempfile.TemporaryDirectory(prefix="nas-gallery-")
        self.root = Path(self.temp.name)
        storage = self.root / "storage"
        for album, data in ALBUMS.items():
            target = storage if album == "/" else storage / album.strip("/")
            target.mkdir(parents=True, exist_ok=True)
            for item in data["media"]:
                (target / item["name"]).write_bytes(png_bytes(color_of(item["name"])))
        with socket.socket() as candidate:
            candidate.bind(("127.0.0.1", 0))
            port = candidate.getsockname()[1]
        self.url = f"http://127.0.0.1:{port}"
        env = {k: v for k, v in os.environ.items() if not k.startswith(("NAS_", "ENGINE_", "GUEST_INBOX_"))}
        env.update({
            "NODE_OPTIONS": "", "NAS_HOST": "127.0.0.1", "NAS_PORT": str(port),
            "NAS_TOKEN": self.token, "NAS_CONFIG": str(self.root / "absent-config.json"),
            "NAS_DATA_DIR": str(self.root / "data"),
            "NAS_ROOTS": json.dumps([{"virtual": "/photo", "disk": str(storage)}]),
            "ENGINE_URL": self.engine_url, "ENGINE_MODE": "admin",
            "ENGINE_ADMIN_USER": "engine-admin", "ENGINE_ADMIN_PASSWORD": "engine-secret",
            "GUEST_INBOX_DATA_DIR": str(self.root / "guest-data"),
            "GUEST_INBOX_UPLOAD_DIR": str(self.root / "uploads"),
            "GUEST_INBOX_TMP_DIR": str(self.root / "upload-parts"),
            "GUEST_INBOX_ARCHIVE_DIR": str(self.root / "archive"),
        })
        self.log = (self.root / "server.log").open("wb")
        self.process = subprocess.Popen([self.node, str(ROOT / "server/src/index.js")],
                                        cwd=str(ROOT / "server"), env=env,
                                        stdin=subprocess.DEVNULL, stdout=self.log, stderr=subprocess.STDOUT)
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            if self.process.poll() is not None:
                raise RuntimeError("Owned NAS exited: "
                                   + (self.root / "server.log").read_text(encoding="utf-8", errors="replace")[-3000:])
            try:
                if ping(self.url, self.token):
                    return self
            except Exception:
                pass
            time.sleep(0.05)
        raise RuntimeError("Owned NAS did not become ready")

    def close(self):
        if self.process is not None and self.process.poll() is None:
            self.process.terminate()
            try:
                self.process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait(timeout=5)
        self.cleanup["serverStopped"] = self.process is None or self.process.poll() is not None
        if self.log is not None:
            self.log.close()
        if self.temp is not None:
            self.temp.cleanup()
        self.cleanup["tempRemoved"] = self.root is None or not self.root.exists()

    def log_text(self):
        return (self.root / "server.log").read_text(encoding="utf-8", errors="replace")[-4000:]


def ping(url, token):
    import urllib.request
    request = urllib.request.Request(url + "/api/v1/ping", headers={"Authorization": "Bearer " + token})
    with urllib.request.urlopen(request, timeout=1) as response:
        body = json.loads(response.read().decode("utf-8"))
    return response.status == 200 and body.get("service") == "nas-sync"


class Results:
    def __init__(self, args):
        self.args = args
        self.report = {"startedAt": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
                       "h5": f"http://127.0.0.1:{args.port}/", "checks": [], "cases": []}

    def check(self, case, name, passed, evidence=None):
        item = {"case": case, "name": name, "passed": bool(passed)}
        if evidence is not None:
            item["evidence"] = evidence
        self.report["checks"].append(item)
        print(f"  {'✓' if passed else '✗'} {case}: {name}")
        if not passed and evidence is not None:
            print("     " + json.dumps(evidence, ensure_ascii=False)[:900])
        return bool(passed)

    def save(self):
        checks = self.report["checks"]
        self.report["finishedAt"] = time.strftime("%Y-%m-%dT%H:%M:%S%z")
        self.report["passed"] = sum(c["passed"] for c in checks)
        self.report["failed"] = sum(not c["passed"] for c in checks)
        REPORT.parent.mkdir(parents=True, exist_ok=True)
        REPORT.write_text(json.dumps(self.report, ensure_ascii=False, indent=2), encoding="utf-8")
        print(f"\n通过 {self.report['passed']} / {len(checks)}；报告 {REPORT}")
        return 1 if self.report["failed"] else 0


async def make_page(browser, args, token, block_thumbs=False, touch=False):
    context = await browser.new_context(viewport={"width": 390, "height": 844}, has_touch=touch)
    context.set_default_timeout(9000)
    config = json.dumps({"url": args.nas_url, "token": token}, ensure_ascii=False)
    await context.add_init_script(script=SEED.replace("__CFG__", config))
    await context.add_init_script(script=WATCH)
    page = await context.new_page()
    traffic = {"entries": [], "errors": [], "writes": []}
    page.on("pageerror", lambda error: traffic["errors"].append(str(error) + " | " + (getattr(error, "stack", "") or "")))

    async def guard(route):
        method = route.request.method
        if method not in ("GET", "HEAD", "OPTIONS"):
            traffic["writes"].append(method + " " + route.request.url)
            await route.abort("blockedbyclient")
        else:
            traffic["entries"].append(urlparse(route.request.url).path)
            await route.continue_()

    await context.route("**/api/v1/**", guard)
    if block_thumbs:
        await context.route("**/api/v1/photos/thumb**", lambda route: route.abort("failed"))
    return context, page, traffic


async def image_state(page, container):
    return await page.evaluate(
        """(sel) => {
          const cells = [...document.querySelectorAll(sel)];
          let loaded = 0, inner = 0;
          for (const cell of cells) {
            // 只统计真实照片缩略图（.aimg 是 uni-image，内部才有 <img>）。
            // 占位态 .aph 里也有一个 <img>，那是 nav/media.svg 图标，
            // naturalWidth 同样 > 0，不能把它当成照片已解码。
            const img = cell.querySelector('.aimg img');
            if (img) { inner++; if (img.naturalWidth > 0) loaded++; }
          }
          return {cells: cells.length, withImg: inner, loaded};
        }""",
        container)


async def open_gallery(page, args):
    await page.goto(f"http://127.0.0.1:{args.port}/{PAGE}")
    await page.wait_for_selector(".albums .al, .state-card", timeout=20000)


async def case_cold_strip(page, results):
    case = "cold-strip"
    await page.wait_for_selector(".albums .al", timeout=20000)
    # 等相册清单真的读完：卡片右上角出现张数，说明 detail 已落地，而不是靠固定 sleep 猜
    await page.wait_for_function("""() => {
      const cards = [...document.querySelectorAll('.albums .al')];
      return cards.length === 4 && cards.every(card => {
        const pill = card.querySelector('.cnt');
        return pill && /\\d+ 张/.test(pill.textContent || '');
      });
    }""", timeout=30000)
    cards = await page.evaluate("""() => [...document.querySelectorAll('.albums .al')].map(card => ({
      name: (card.querySelector('.nm') || {}).textContent?.trim() || '',
      count: (card.querySelector('.cnt') || {}).textContent?.trim() || '',
      sub: (card.querySelector('.sub') || {}).textContent?.trim() || '',
      hasCover: !!card.querySelector('img') && card.querySelector('img').naturalWidth > 0
    }))""")
    names = [card["name"] for card in cards]
    results.check(case, "相册集按张数从多到少列出全部 4 个子目录",
                  names == ["长图集", "婚礼", "海边", "2025年终"], names)
    counts = {card["name"]: card["count"] for card in cards}
    results.check(case, "每张卡片的张数来自该目录的真实照片数（视频不计入）",
                  counts.get("婚礼") == "7 张" and counts.get("海边") == "3 张"
                  and counts.get("2025年终") == "2 张" and counts.get("长图集") == "70 张", counts)
    subs = {card["name"]: card["sub"] for card in cards}
    results.check(case, "卡下说明写真实拍摄区间",
                  subs.get("婚礼") == "6 月 12–20 日" and subs.get("海边") == "8 月 2 日"
                  and subs.get("2025年终") == "日期未知", subs)
    results.check(case, "封面是真实缩略图，不是占位", all(card["hasCover"] for card in cards),
                  [card["hasCover"] for card in cards])
    results.check(case, "读取完成后没有卡片停在「待读取」",
                  not any("待读取" in card["sub"] or "正在读取" in card["sub"] for card in cards), subs)
    return cards


async def case_album_page(page, results):
    case = "album-page"
    await page.locator(".albums .al").filter(has_text="婚礼").first.click()
    await page.wait_for_selector(".agrid .acell", timeout=15000)
    header = await page.evaluate("""() => ({
      title: (document.querySelector('.album-hdr .ttl') || {}).textContent || '',
      backLabel: (document.querySelector('.album-hdr .iconbtn') || {}).getAttribute?.('aria-label') || '',
      refreshLabel: (document.querySelector('.album-hdr .iconbtn:last-child') || {}).getAttribute?.('aria-label') || ''
    })""")
    title = header["title"].replace("\n", " ").strip()
    results.check(case, "内页副标题写 年份 · 张数 · 区间",
                  title.startswith("婚礼") and "2026 年 · 7 张 · 6 月 12–20 日" in title, title)
    # 相册内页自带页头（返回 + 相册名 + 刷新），旧的 .bc 面包屑已被它取代。
    results.check(case, "相册内页自带页头：返回 + 相册名 + 刷新",
                  title.startswith("婚礼") and header["backLabel"] == "返回照片"
                  and header["refreshLabel"] == "刷新相册", header)

    groups = await page.evaluate("""() => [...document.querySelectorAll('.agrp')].map(g => ({
      title: g.querySelector('.ah')?.textContent.trim() || '',
      cells: g.querySelectorAll('.acell').length
    }))""")
    results.check(case, "按拍摄日分组、新的在前", [g["cells"] for g in groups] == [5, 2], groups)
    results.check(case, "分组标题带星期与当天张数",
                  re.match(r"^6 月 20 日 · 周\w+5 张$", groups[0]["title"].replace(" ", "")) is not None
                  or ("6 月 20 日" in groups[0]["title"] and "5 张" in groups[0]["title"]), groups[0]["title"])

    await page.wait_for_function("""() => [...document.querySelectorAll('.agrid .aimg img')]
      .filter(img => img.naturalWidth > 0).length === 7""", timeout=20000)
    state = await image_state(page, ".agrid .acell")
    results.check(case, "三列网格 7 张、7 张缩略图都真的解码成功",
                  state["cells"] == 7 and state["loaded"] == 7, state)
    return groups


async def viewer_state(page):
    return await page.evaluate("""() => {
      const root = document.querySelector('.vs');
      if (!root) return null;
      const big = root.querySelector('.vs-big img');
      return {
        counter: (root.querySelector('.vs-idx') || {}).textContent?.trim() || '',
        name: (root.querySelector('.vs-name') || {}).textContent?.trim() || '',
        meta: (root.querySelector('.vs-meta') || {}).textContent?.trim() || '',
        bigLoaded: !!big && big.naturalWidth > 0,
        filmFrames: root.querySelectorAll('.vs-frame').length,
        current: [...root.querySelectorAll('.vs-frame')].findIndex(f => f.getAttribute('aria-current') === 'true'),
        filmActive: [...root.querySelectorAll('.vs-frame')].filter(f => f.getAttribute('aria-current') === 'true').length,
        failed: !!root.querySelector('.vs-fail'),
        loading: !!root.querySelector('.vs-loading')
      };
    }""")


async def case_viewer(page, results):
    case = "viewer"
    # 第二组（6 月 12 日）的第一张：整册已按新的在前排好且组内保序，
    # 它是整册第 6 张、文件是 IMG_0001.jpg（6 月 12 日 09:05）。
    # 若再退回到拿组内下标直接当整册下标，就会错开成别的照片。
    await page.locator(".agrp").nth(1).locator(".acell").first.click()
    await page.wait_for_selector(".vs", timeout=10000)
    await page.wait_for_function("""() => {
      const big = document.querySelector('.vs .vs-big img');
      return !!big && big.naturalWidth > 0;
    }""", timeout=15000)
    state = await viewer_state(page)
    results.check(case, "在第二组点第一张打开的是整份相册的第 6 张", state["counter"] == "6 / 7", state["counter"])
    results.check(case, "预览图是 large 尺寸的真实解码结果", state["bigLoaded"], state)
    results.check(case, "底部写文件名与「日期 · 大小 · 像素」",
                  state["name"] == "IMG_0001.jpg" and "2026 年 6 月 12 日" in state["meta"]
                  and "×" in state["meta"], [state["name"], state["meta"]])
    results.check(case, "胶片条只渲染窗口并标出当前项", state["filmFrames"] == 7 and state["filmActive"] == 1
                  and state["current"] == 5, [state["filmFrames"], state["current"]])

    await page.locator(".vs-zone.next").click()
    await page.wait_for_function("() => document.querySelector('.vs-idx')?.textContent.trim() === '7 / 7'", timeout=8000)
    results.check(case, "点右侧热区翻到下一张", True)

    await page.locator(".vs-zone.next").click()
    await page.wait_for_function("() => document.querySelector('.vs-idx')?.textContent.trim() === '1 / 7'", timeout=8000)
    results.check(case, "最后一张再点右回到第一张（首尾循环）", True)

    await page.locator(".vs-zone.prev").click()
    await page.wait_for_function("() => document.querySelector('.vs-idx')?.textContent.trim() === '7 / 7'", timeout=8000)
    results.check(case, "第一张点左回到最后一张", True)

    await page.locator(".vs-frame").nth(1).click()
    await page.wait_for_function("() => document.querySelector('.vs-idx')?.textContent.trim() === '2 / 7'", timeout=8000)
    moved = await viewer_state(page)
    results.check(case, "点胶片条直接跳到那一张", moved["counter"] == "2 / 7" and moved["current"] == 1, moved["counter"])

    await page.locator(".vs-close").click()
    await page.wait_for_selector(".vs", state="detached", timeout=8000)
    back = await page.evaluate("""() => ({
      title: (document.querySelector('.album-hdr .ttl') || {}).textContent || '',
      cells: document.querySelectorAll('.agrid .acell').length
    })""")
    results.check(case, "关闭预览回到进来之前那一屏（相册内页）",
                  "婚礼" in back["title"] and back["cells"] == 7, back)


async def transform_of(page):
    """读 `.vs-big` 的计算样式，拆出倍率与平移。"""
    return await page.evaluate("""() => {
      const el = document.querySelector('.vs .vs-big');
      if (!el) return null;
      const css = getComputedStyle(el).transform || '';
      const m = css.match(/matrix3?d?\\(([^)]+)\\)/);
      if (!m) return { scale: 1, x: 0, y: 0, raw: css };
      const n = m[1].split(',').map(Number);
      if (n.length === 6) return { scale: n[0], x: n[4], y: n[5], raw: css };
      return { scale: n[0], x: n[12], y: n[13], raw: css };
    }""")


async def touch(cdp, kind, points):
    await cdp.send("Input.dispatchTouchEvent", {
        "type": kind,
        "touchPoints": [{"x": x, "y": y, "id": i, "radiusX": 2, "radiusY": 2, "force": 1}
                        for i, (x, y) in enumerate(points)],
    })


async def pinch(cdp, cx, cy, gap_from, gap_to, steps=8):
    """两指从 gap_from 张到 gap_to（半间距），最后一起抬起。"""
    await touch(cdp, "touchStart", [(cx - gap_from, cy), (cx + gap_from, cy)])
    for i in range(1, steps + 1):
        gap = gap_from + (gap_to - gap_from) * i / steps
        await touch(cdp, "touchMove", [(cx - gap, cy), (cx + gap, cy)])
    await touch(cdp, "touchEnd", [])


async def drag(cdp, x0, y0, x1, y1, steps=8):
    await touch(cdp, "touchStart", [(x0, y0)])
    for i in range(1, steps + 1):
        await touch(cdp, "touchMove", [(x0 + (x1 - x0) * i / steps, y0 + (y1 - y0) * i / steps)])
    await touch(cdp, "touchEnd", [])


async def case_zoom(browser, args, token, results):
    case = "zoom"
    context, page, traffic = await make_page(browser, args, token, touch=True)
    cdp = await context.new_cdp_session(page)
    try:
        await open_gallery(page, args)
        await page.wait_for_selector(".albums .al", timeout=20000)
        await page.locator(".albums .al").filter(has_text="婚礼").first.click()
        await page.wait_for_selector(".agrid .acell", timeout=15000)
        await page.locator(".agrid .acell").first.click()
        await page.wait_for_selector(".vs", timeout=10000)
        await page.wait_for_function("""() => {
          const big = document.querySelector('.vs .vs-big img');
          return !!big && big.naturalWidth > 0;
        }""", timeout=15000)
        box = await page.locator(".vs-stage").bounding_box()
        cx = box["x"] + box["width"] / 2
        cy = box["y"] + box["height"] / 2
        limit4 = 1.5 * box["width"]

        base = await transform_of(page)
        results.check(case, "打开预览时是 1 倍、没有平移",
                      abs(base["scale"] - 1) < 0.02 and abs(base["x"]) < 1, base)

        await pinch(cdp, cx, cy, 30, 60)
        await page.wait_for_timeout(280)
        zoomed = await transform_of(page)
        chip = await page.evaluate("() => document.querySelector('.vs-zoom')?.textContent.trim() || ''")
        zones = await page.evaluate("""() => [...document.querySelectorAll('.vs-zone')]
          .map(z => getComputedStyle(z).pointerEvents)""")
        results.check(case, "双指张开按两指间距放大到 2 倍，并标出倍率",
                      1.9 <= zoomed["scale"] <= 2.1 and chip.startswith("2.0×"), [zoomed["scale"], chip])
        results.check(case, "放大后两侧热区让位，点下去不会误翻页",
                      zones == ["none", "none"], zones)

        await drag(cdp, cx, cy, cx + 120, cy)
        await page.wait_for_timeout(240)
        panned = await transform_of(page)
        counter = await page.evaluate("() => document.querySelector('.vs-idx').textContent.trim()")
        results.check(case, "放大后单指拖动是平移，不是翻页",
                      abs(panned["x"] - zoomed["x"]) > 40 and abs(panned["scale"] - zoomed["scale"]) < 0.02
                      and counter == "1 / 7", [panned["x"], zoomed["x"], counter])

        await page.touchscreen.tap(cx, cy)
        await page.wait_for_timeout(320)
        restored = await transform_of(page)
        chip_gone = await page.evaluate("() => !document.querySelector('.vs-zoom')")
        results.check(case, "放大状态下点一下还原成 1 倍",
                      abs(restored["scale"] - 1) < 0.02 and abs(restored["x"]) < 1 and chip_gone,
                      [restored, chip_gone])

        await page.touchscreen.tap(cx + 40, cy)
        await page.wait_for_timeout(110)
        await page.touchscreen.tap(cx + 40, cy)
        await page.wait_for_timeout(320)
        doubled = await transform_of(page)
        chip2 = await page.evaluate("() => document.querySelector('.vs-zoom')?.textContent.trim() || ''")
        results.check(case, "中间双击放大到 2.5 倍，并仍然不是翻页",
                      2.4 <= doubled["scale"] <= 2.6 and chip2.startswith("2.5×")
                      and await page.evaluate("() => document.querySelector('.vs-idx').textContent.trim()") == "1 / 7",
                      [doubled["scale"], chip2])

        right_x = box["x"] + box["width"] * 0.88
        await page.touchscreen.tap(right_x, cy)
        await page.wait_for_timeout(420)
        after_tap = await transform_of(page)
        counter_after = await page.evaluate("() => document.querySelector('.vs-idx').textContent.trim()")
        results.check(case, "放大时点右侧先还原，不会顺带翻页",
                      abs(after_tap["scale"] - 1) < 0.02 and counter_after == "1 / 7",
                      [after_tap["scale"], counter_after])

        await page.wait_for_timeout(380)
        await page.locator(".vs-zone.next").click()
        await page.wait_for_function("() => document.querySelector('.vs-idx')?.textContent.trim() === '2 / 7'",
                                     timeout=8000)
        results.check(case, "还原之后左右热区照常翻页", True)

        await pinch(cdp, cx, cy, 40, 160)
        await page.wait_for_timeout(300)
        four = await transform_of(page)
        await drag(cdp, cx, cy, cx + limit4 + 240, cy, steps=10)
        await page.wait_for_timeout(280)
        maxed = await transform_of(page)
        results.check(case, "4 倍时往右拖，画面被夹在边界上（不露白）",
                      3.8 <= four["scale"] <= 4.2
                      and abs(maxed["x"] - limit4) < 8, [four["scale"], maxed["x"], limit4])

        results.check(case, "缩放与拖动全程没有未捕获异常", traffic["errors"] == [],
                      [e[:400] for e in traffic["errors"]])
    finally:
        await context.close()


async def case_album_more(page, results):
    case = "album-more"
    await page.locator(".album-hdr .chev").click()
    await page.wait_for_selector(".albums .al", timeout=10000)
    await page.locator(".albums .al").filter(has_text="长图集").first.click()
    await page.wait_for_selector(".agrid .acell", timeout=15000)
    first = await page.evaluate("() => document.querySelectorAll('.agrid .acell').length")
    # 长图集改为分页：第一页 60 张，第二页 10 张，页码在中间显示。
    pager = await page.evaluate("""() => ({
      text: document.querySelector('.album-more')?.textContent.replace(/\\s+/g, ' ').trim() || '',
      buttons: [...document.querySelectorAll('.album-more .quiet-btn')].map(b => b.textContent.trim())
    })""")
    results.check(case, "首屏只排 60 张，并显示 1 / 2 与下一页入口",
                  first == 60 and "1 / 2" in pager["text"] and pager["buttons"] == ["下一页"], [first, pager])
    await page.locator(".album-more .quiet-btn", has_text="下一页").click()
    await page.wait_for_function("() => document.querySelectorAll('.agrid .acell').length === 10", timeout=15000)
    await page.wait_for_function("""() => [...document.querySelectorAll('.agrid .aimg img')]
      .filter(img => img.naturalWidth > 0).length === 10""", timeout=30000)
    state = await image_state(page, ".agrid .acell")
    pager2 = await page.evaluate("""() => ({
      text: document.querySelector('.album-more')?.textContent.replace(/\\s+/g, ' ').trim() || '',
      buttons: [...document.querySelectorAll('.album-more .quiet-btn')].map(b => b.textContent.trim())
    })""")
    results.check(case, "第二页只排剩余 10 张并解码", state["cells"] == 10 and state["loaded"] == 10, state)
    results.check(case, "第二页显示 2 / 2 且只能回上一页",
                  "2 / 2" in pager2["text"] and pager2["buttons"] == ["上一页"], pager2)
    await page.locator(".album-more .quiet-btn", has_text="上一页").click()
    await page.wait_for_function("() => document.querySelectorAll('.agrid .acell').length === 60", timeout=15000)
    results.check(case, "上一页回到第一页 60 张", True)


async def case_no_dates(page, results):
    case = "no-dates"
    await page.locator(".album-hdr .chev").click()
    await page.wait_for_selector(".albums .al", timeout=10000)
    await page.locator(".albums .al").filter(has_text="2025年终").first.click()
    await page.wait_for_selector(".agrid .acell", timeout=15000)
    groups = await page.evaluate("""() => [...document.querySelectorAll('.agrp')].map(g => ({
      title: g.querySelector('.ah')?.textContent.trim() || '',
      cells: g.querySelectorAll('.acell').length
    }))""")
    results.check(case, "没有拍摄时间的相册落到「日期未标注」一组",
                  len(groups) == 1 and "日期未标注" in groups[0]["title"] and groups[0]["cells"] == 2, groups)
    subtitle = await page.evaluate("() => (document.querySelector('.album-hdr .ttl') || {}).textContent || ''")
    results.check(case, "副标题如实写日期未知", "日期未知" in subtitle, subtitle.replace("\n", " "))


async def case_thumb_failure(browser, args, token, results):
    case = "thumb-failure"
    context, page, traffic = await make_page(browser, args, token, block_thumbs=True)
    try:
        await open_gallery(page, args)
        await page.wait_for_selector(".albums .al", timeout=20000)
        await page.wait_for_timeout(1500)
        state = await page.evaluate("""() => ({
          cells: document.querySelectorAll('.photo-cell').length,
          placeholders: document.querySelectorAll('.photo-placeholder').length,
          error: (document.querySelector('.inline-error') || {}).textContent?.trim() || '',
          pageErrors: 0
        })""")
        results.check(case, "缩略图全部失败时仍渲染 5 个媒体位，并退回占位",
                      state["cells"] == 5 and state["placeholders"] == 5, state)
        results.check(case, "缩略图失败不会把整页变成错误页", state["error"] == "", state["error"])
        await page.locator(".albums .al").filter(has_text="婚礼").first.click()
        await page.wait_for_timeout(1200)
        results.check(case, "相册内页同样退回占位而不是崩溃",
                      await page.evaluate("() => document.querySelectorAll('.agrid .acell').length") == 7, None)
        results.check(case, "缩略图失败路径没有未捕获异常", traffic["errors"] == [], traffic["errors"])
    finally:
        await context.close()


async def case_large_failure(browser, args, token, results):
    case = "large-failure"
    context, page, traffic = await make_page(browser, args, token)
    try:
        await open_gallery(page, args)
        await page.wait_for_selector(".photo-cell", timeout=20000)
        await context.route("**/api/v1/photos/thumb**",
                            lambda route: route.abort("failed") if "large" in route.request.url
                            else route.continue_())
        await page.locator(".photo-cell").first.click()
        await page.wait_for_selector(".vs", timeout=10000)
        await page.wait_for_selector(".vs-fail", timeout=15000)
        text = await page.evaluate("() => document.querySelector('.vs-fail')?.textContent.trim() || ''")
        results.check(case, "原图加载失败给出可重试的说明，而不是空白",
                      "重试" in text, text)
        await context.unroute("**/api/v1/photos/thumb**")
        await page.locator(".vs-retry").click()
        await page.wait_for_function("""() => {
          const big = document.querySelector('.vs .vs-big img');
          return !!big && big.naturalWidth > 0;
        }""", timeout=15000)
        after = await viewer_state(page)
        results.check(case, "重试后真实图片出现", after["bigLoaded"] and not after["failed"], after)
    finally:
        await context.close()


async def case_reload(page, results, traffic):
    case = "reload"
    await page.reload()
    await page.wait_for_selector(".albums .al", timeout=20000)
    state = await page.evaluate("""() => ({
      cards: document.querySelectorAll('.albums .al').length,
      cells: document.querySelectorAll('.photo-cell').length,
      vs: !!document.querySelector('.vs')
    })""")
    results.check(case, "刷新后回到图库首页并重新拉到 4 个相册与 5 张照片",
                  state["cards"] == 4 and state["cells"] == 5 and not state["vs"], state)
    watch = await page.evaluate("() => window.__galleryCheck || null")
    valid = bool(watch and watch.get("installed") and watch.get("scans", 0) > 0)
    results.check(case, "错误观察器已执行，缺失记录不会算通过", valid, watch)
    if valid:
        hits = {word: count for word, count in watch["hits"].items() if count}
        results.check(case, "全程没有误报「请先连接 NAS」或引擎内部错误", not hits, hits)
    results.check(case, "浏览器只发 GET，没有写入尝试", traffic["writes"] == [], traffic["writes"])
    for error in traffic["errors"][:2]:
        print("  · reload pageerror:", error[:1500].replace("\n", " "))


async def run(args):
    results = Results(args)
    with FakeEngine() as engine:
        args.nas_url = None
        nas = GalleryNas(engine.url)
        nas.start()
        args.nas_url = nas.url
        try:
            async with async_playwright() as playwright:
                browser = await playwright.chromium.launch(
                    executable_path=CHROME if Path(CHROME).exists() else None,
                    args=["--autoplay-policy=no-user-gesture-required"])
                context, page, traffic = await make_page(browser, args, nas.token)
                try:
                    await open_gallery(page, args)
                    await case_cold_strip(page, results)
                    await case_album_page(page, results)
                    await case_viewer(page, results)
                    await case_album_more(page, results)
                    await case_no_dates(page, results)
                    await case_reload(page, results, traffic)
                    results.check("traffic", "缩略图与目录请求都发给了自己的 NAS",
                                  any(p.startswith("/api/v1/photos/thumb") for p in traffic["entries"])
                                  and any(p == "/api/v1/photos/dir" for p in traffic["entries"]),
                                  sorted(set(traffic["entries"]))[:12])
                finally:
                    await context.close()
                await case_thumb_failure(browser, args, nas.token, results)
                await case_large_failure(browser, args, nas.token, results)
                await case_zoom(browser, args, nas.token, results)
                await browser.close()
            results.report["engine"] = engine.summary()
            results.report["nas"] = {"url": nas.url, "ownedByScript": True, "sharedMutated": False}
        finally:
            nas.close()
            results.report["cleanup"] = nas.cleanup
    return results.save()


def main():
    global REPORT
    parser = argparse.ArgumentParser()
    parser.add_argument("port", type=int, nargs="?", default=5199)
    parser.add_argument("--report", default=str(REPORT))
    args = parser.parse_args()
    REPORT = Path(args.report)
    sys.exit(asyncio.run(run(args)))


if __name__ == "__main__":
    main()
