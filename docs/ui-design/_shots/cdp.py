"""最小的 CDP 客户端：够用就行。

为什么不用 Playwright 的 `connect_over_cdp`：平板上是 **WebView**（`com.android.browser`
的 `browser_webview_devtools_remote_<pid>`），它只暴露 page target，没有 browser context
管理接口；Playwright 连上去第一件事就是 `Browser.setDownloadBehavior`，于是直接报
`Browser context management is not supported`。这里退一步，直接连 page 的
`webSocketDebuggerUrl`，只发我们真正需要的几个方法。

依赖：`websocket-client`（`import websocket`），本机 venv 里已有。
"""

from __future__ import annotations

import itertools
import json
import time
import urllib.request
from pathlib import Path

import websocket


def http_json(url: str, timeout: float = 5.0) -> object:
    with urllib.request.urlopen(url, timeout=timeout) as response:
        return json.loads(response.read().decode("utf-8"))


def page_target(port: int, match: str = "5199") -> dict:
    """挑出 App 所在的那个 page target —— **优先看得见的那个**。

    平板上很容易同时开着两个标签（一个在前台、一个 screenX=-2560 在后台）。
    CDP 的输入事件只送到前台页面，所以挑错 target 时「点了没反应」会被误判成产品缺陷：
    真机上就吃过这个亏（同样的脚本在桌面端一直是对的，因为桌面只有一个标签）。
    """
    targets = [t for t in http_json(f"http://127.0.0.1:{port}/json/list") if t.get("type") == "page"]

    def on_screen(target: dict) -> bool:
        try:
            meta = json.loads(target.get("description") or "{}")
        except ValueError:
            return False
        return bool(meta.get("visible")) and (meta.get("screenX") or 0) >= 0

    ordered = sorted(
        [t for t in targets if match in (t.get("url") or "")] + [t for t in targets if match not in (t.get("url") or "")],
        key=lambda t: 0 if on_screen(t) else 1,
    )
    for target in ordered:
        if target.get("type") == "page" and (on_screen(target) or match in (target.get("url") or "")):
            return target
    if targets:
        return targets[0]
    raise SystemExit(f"没有找到 type=page 的调试目标（端口 {port}）")


def _adb() -> str | None:
    import os
    import shutil

    for candidate in (os.environ.get("ADB"), shutil.which("adb")):
        if candidate and Path(candidate).exists():
            return candidate
    return None


def ensure_forward(port: int = 9222) -> bool:
    """把平板的 WebView 调试口接到本机 `port` 上。

    方向容易搞反：**devtools 是设备上的 abstract socket，要用 `adb forward`（本机→设备）**，
    `adb reverse` 是反的。socket 名字带着 WebView 进程号（`browser_webview_devtools_remote_<pid>`），
    浏览器一重启就变，所以每次都重新解析一遍，而不是记住上次的名字。
    """
    import subprocess

    adb = _adb()
    if not adb:
        return False
    try:
        unix = subprocess.run(
            [adb, "shell", "cat", "/proc/net/unix"],
            capture_output=True, text=True, timeout=20,
        ).stdout
        names = [line.split()[-1].lstrip("@") for line in unix.splitlines() if "devtools_remote" in line]
        # 优先浏览器/WebView 的 socket，其次任意 WebView
        names.sort(key=lambda n: (0 if "browser" in n else 1, n))
        if not names:
            return False
        subprocess.run([adb, "forward", f"tcp:{port}", f"localabstract:{names[0]}"],
                       capture_output=True, text=True, timeout=20, check=True)
        return True
    except Exception:
        return False


def connect(port: int = 9222, match: str = "5199") -> "Page":
    """一条命令连上平板 App：修好调试口再挑 target。"""
    import urllib.error

    try:
        http_json(f"http://127.0.0.1:{port}/json/list", timeout=3.0)
    except (urllib.error.URLError, OSError):
        ensure_forward(port)
        time.sleep(0.8)
    return Page(page_target(port, match)["webSocketDebuggerUrl"])


class Page:
    def __init__(self, ws_url: str, timeout: float = 20.0):
        self.ws = websocket.create_connection(ws_url, timeout=timeout,
                                              suppress_origin=True)
        self.ids = itertools.count(1)
        self.timeout = timeout

    def close(self) -> None:
        try:
            self.ws.close()
        except Exception:  # noqa: BLE001 —— 关闭失败不影响结论
            pass

    def send(self, method: str, params: dict | None = None) -> dict:
        msg_id = next(self.ids)
        self.ws.send(json.dumps({"id": msg_id, "method": method, "params": params or {}}))
        deadline = time.time() + self.timeout
        while time.time() < deadline:
            raw = self.ws.recv()
            if not raw:
                continue
            data = json.loads(raw)
            if data.get("id") == msg_id:
                if "error" in data:
                    raise RuntimeError(f"{method}: {data['error']}")
                return data.get("result", {})
            # 其它事件（Runtime.consoleAPICalled 等）这里不排队，直接丢
        raise TimeoutError(f"{method} 超时")

    def eval(self, expression: str, await_promise: bool = False):
        result = self.send("Runtime.evaluate", {
            "expression": f"(() => {{ {expression} }})()" if not expression.strip().startswith("(")
                          and not await_promise else expression,
            "returnByValue": True,
            "awaitPromise": await_promise,
            "userGesture": True,
        })
        if "exceptionDetails" in result:
            raise RuntimeError(json.dumps(result["exceptionDetails"], ensure_ascii=False)[:400])
        return result.get("result", {}).get("value")

    def screenshot(self, path: str | Path) -> Path:
        data = self.send("Page.captureScreenshot", {"format": "png", "captureBeyondViewport": False})
        out = Path(path)
        out.parent.mkdir(parents=True, exist_ok=True)
        import base64

        out.write_bytes(base64.b64decode(data["data"]))
        return out

    def navigate(self, url: str, settle: float = 1.2) -> None:
        self.send("Page.enable")
        self.send("Page.navigate", {"url": url})
        time.sleep(settle)

    def open(self, url: str, settle: float = 1.6) -> None:
        """带破缓存参数打开，保证是整页重载（同 hash 再导航不会重新挂载）。"""
        if "#" in url:
            head, tail = url.split("#", 1)
            joiner = "&" if "?" in head else "?"
            url = f"{head}{joiner}_t={int(time.time() * 1000)}#{tail}"
        self.navigate(url, settle=settle)

    # ── 触摸 ─────────────────────────────────────────────────────────
    def touch(self, kind: str, points: list[tuple[float, float]]) -> None:
        self.send("Input.dispatchTouchEvent", {
            "type": kind,
            "touchPoints": [{"x": x, "y": y, "id": i} for i, (x, y) in enumerate(points)],
        })

    def tap(self, x: float, y: float) -> None:
        self.touch("touchStart", [(x, y)])
        time.sleep(0.06)
        self.touch("touchEnd", [])

    def swipe(self, x1: float, y1: float, x2: float, y2: float,
              steps: int = 12, step_ms: float = 0.016) -> None:
        self.touch("touchStart", [(x1, y1)])
        for i in range(1, steps + 1):
            t = i / steps
            self.touch("touchMove", [(x1 + (x2 - x1) * t, y1 + (y2 - y1) * t)])
            time.sleep(step_ms)
        self.touch("touchEnd", [])

    def pinch(self, cx: float, cy: float, from_gap: float, to_gap: float,
              steps: int = 10) -> None:
        """双指缩放：两指从 from_gap 对称地张开/收拢到 to_gap。"""
        half = from_gap / 2
        self.touch("touchStart", [(cx - half, cy), (cx + half, cy)])
        for i in range(1, steps + 1):
            t = i / steps
            gap = (from_gap + (to_gap - from_gap) * t) / 2
            self.touch("touchMove", [(cx - gap, cy), (cx + gap, cy)])
            time.sleep(0.02)
        self.touch("touchEnd", [])
