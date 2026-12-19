#!/usr/bin/env python3
"""真机 APK 验收：用 adb 驱动装好的 App（不是浏览器里的 H5）。

为什么另写一套：App 本体跑在 plus runtime 里，页面在 WebView 中，
但**没有**浏览器那套 devtools 端口可连（release 包不开 WebView 调试），
所以 H5 那套 `cdp.py` 用不上。这里退回到最稳的一层：
`uiautomator dump` 读无障碍树 + `input tap/text` 注入点击与输入，
再加 `screencap` 当证据。

用法：
  python docs/ui-design/_shots/appcheck.py probe          # 打印当前界面结构
  python docs/ui-design/_shots/appcheck.py run            # 跑验收
  python docs/ui-design/_shots/appcheck.py shot out.png   # 只截图
"""

from __future__ import annotations

import argparse
import re
import subprocess
import sys
import time
import xml.etree.ElementTree as ET
from pathlib import Path

ADB = "adb"
SERIAL = None
PKG = "com.nassync.app"
SHOTS = Path(__file__).resolve().parent


def adb(*args: str, timeout: int = 60) -> str:
    out = subprocess.run(
        [ADB, *(["-s", SERIAL] if SERIAL else []), *args],
        capture_output=True,
        timeout=timeout,
    )
    if out.returncode != 0:
        raise RuntimeError(
            f"adb {' '.join(args)} 失败 ({out.returncode}): "
            + out.stderr.decode("utf-8", "replace").strip()
        )
    return out.stdout.decode("utf-8", "replace")


def shell(cmd: str, timeout: int = 60) -> str:
    return adb("shell", cmd, timeout=timeout)


# ── 界面结构 ──────────────────────────────────────────────────────────


class Node:
    __slots__ = ("text", "desc", "cls", "bounds", "clickable", "children")

    def __init__(self, el: ET.Element):
        self.text = el.get("text") or ""
        self.desc = el.get("content-desc") or ""
        self.cls = el.get("class") or ""
        m = re.match(r"\[(\d+),(\d+)\]\[(\d+),(\d+)\]", el.get("bounds") or "")
        self.bounds = tuple(int(v) for v in m.groups()) if m else (0, 0, 0, 0)
        self.clickable = el.get("clickable") == "true"
        self.children = [Node(c) for c in el]


def dump(timeout: int = 60) -> Node:
    """读一次无障碍树。空树时重试一次 —— 冷启动初期 WebView 还没挂上节点。"""
    for attempt in range(6):
        shell("uiautomator dump /sdcard/ui.xml", timeout=timeout)
        raw = adb("exec-out", "cat /sdcard/ui.xml", timeout=timeout)
        raw = raw[raw.find("<?xml") :] if "<?xml" in raw else raw
        raw = raw[: raw.rfind(">") + 1] if ">" in raw else raw
        try:
            root = ET.fromstring(raw)
        except ET.ParseError:
            time.sleep(0.5)
            continue
        tree = Node(root)
        if flat(tree):
            return tree
        time.sleep(0.6)
    return tree


def flat(node: Node, out: list[Node] | None = None) -> list[Node]:
    out = [] if out is None else out
    out.append(node)
    for child in node.children:
        flat(child, out)
    return out


def texts(node: Node) -> list[str]:
    return [n.text for n in flat(node) if n.text.strip()]


def page(tree: Node, route: str) -> Node | None:
    """按页面路径取子树。

    uni-app 的每个页面是一个独立 WebView，**切走之后它们并没有被销毁** ——
    uiautomator 会把所有页面的无障碍节点都吐出来。不按页面裁剪的话，
    「找不到『相机胶卷』」这类断言会命中后台页留下的旧文案，
    而点击坐标也可能落到别的页面上。
    WebView 节点的 text 正好是它的路由（`pages/content/index[2]`）。

    同一个路由会存在多个实例（tab 页来回切、从首页反复进同一子页），
    uiautomator 的节点顺序里**最后一个是最近一次压栈的**，也就是用户眼前那个。
    """
    found = None
    for n in flat(tree):
        if n.cls.endswith("WebView") and n.text.startswith(route):
            found = n
    return found


def scope(tree: Node, route: str | None) -> Node:
    if not route:
        return tree
    return page(tree, route) or tree


def find(node: Node, needle: str, exact: bool = False) -> Node | None:
    """按文案找最小可点节点；文案在 WebView 里常常挂在不可点的 div 上，
    所以找不到可点祖先时退回文案节点本身（点它的中心一样能命中链接）。"""
    hits = [
        n
        for n in flat(node)
        if (n.text.strip() == needle if exact else needle in n.text)
    ]
    if not hits:
        return None
    hits.sort(key=lambda n: (n.bounds[2] - n.bounds[0]) * (n.bounds[3] - n.bounds[1]))
    return hits[0]


def center(node: Node) -> tuple[int, int]:
    x1, y1, x2, y2 = node.bounds
    return (x1 + x2) // 2, (y1 + y2) // 2


def tap(node: Node) -> None:
    x, y = center(node)
    shell(f"input tap {x} {y}")


def tap_text(needle: str, timeout: float = 8.0, exact: bool = False, route: str | None = None) -> bool:
    deadline = time.time() + timeout
    while time.time() < deadline:
        node = find(scope(dump(), route), needle, exact=exact)
        if node:
            tap(node)
            return True
        time.sleep(0.4)
    return False


def has_text(needle: str, timeout: float = 8.0, route: str | None = None) -> bool:
    deadline = time.time() + timeout
    while time.time() < deadline:
        if find(scope(dump(), route), needle):
            return True
        time.sleep(0.4)
    return False


def wait_gone(needle: str, timeout: float = 20.0, route: str | None = None) -> bool:
    deadline = time.time() + timeout
    while time.time() < deadline:
        if not find(scope(dump(), route), needle):
            return True
        time.sleep(0.5)
    return False


def input_text(node: Node, value: str) -> None:
    tap(node)
    time.sleep(0.4)
    shell("input keyevent KEYCODE_MOVE_END")
    for _ in range(60):
        shell("input keyevent KEYCODE_DEL")
    # input text 不吃空格与中文；地址与令牌都是 ASCII，够用
    shell(f"input text {value.replace(' ', '%s')}")
    time.sleep(0.4)
    shell("input keyevent KEYCODE_BACK")  # 收起键盘


def shot(name: str) -> Path:
    path = SHOTS / name
    data = subprocess.run(
        [ADB, "-s", SERIAL, "exec-out", "screencap", "-p"], capture_output=True, timeout=90
    ).stdout
    path.write_bytes(data)
    return path


# ── 应用生命周期 ──────────────────────────────────────────────────────


def launch() -> None:
    shell(f"am start -n {PKG}/io.dcloud.PandoraEntry")


def stop() -> None:
    shell(f"am force-stop {PKG}")


def clear_data() -> None:
    shell(f"pm clear {PKG}")


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("cmd", choices=["probe", "shot", "run", "launch", "stop"])
    ap.add_argument("arg", nargs="?")
    args = ap.parse_args()

    if args.cmd == "launch":
        launch()
        return 0
    if args.cmd == "stop":
        stop()
        return 0
    if args.cmd == "shot":
        print(shot(args.arg or "app.png"))
        return 0
    if args.cmd == "probe":
        tree = dump()
        for n in flat(tree):
            if n.text.strip() or n.desc.strip():
                print(f"{n.bounds}  {n.cls.split('.')[-1]:<12} {n.text!r} {n.desc!r}")
        print(f"共 {len(flat(tree))} 个节点")
        return 0

    print("run 还没实现，先用 probe 摸结构")
    return 1


if __name__ == "__main__":
    sys.exit(main())
