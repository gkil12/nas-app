"""平板上的布局复核：底部导航是否与内容列同宽、「没被算进来的相册」是否只列前几个。

1.0.16 的验收脚本，**需要先把 1.0.16 装上平板**。命令：

    python docs/ui-design/_shots/applayout.py

只读：不点「开始备份」、不改任何设置，跑完把自动旋转恢复原样。
在 1.0.15 上跑应当失败 5 项左右（导航仍 833px、提示仍是一条长串），那是预期。
"""

from __future__ import annotations

import sys
import time

sys.path.insert(0, __file__.rsplit("\\", 1)[0])

import appcheck as a

# 竖屏 711dp × 2.25 = 1600 设备像素；内容列 560 CSS ≈ 1255px
CONTENT_W = (1150, 1300)
TABBAR_W = (1150, 1250)
TAB_LABELS = ("备份", "内容", "我的")


class Report:
    def __init__(self) -> None:
        self.passed = 0
        self.failed: list[str] = []

    def check(self, ok: bool, label: str, detail: str = "") -> None:
        tail = f"   {detail}" if detail else ""
        if ok:
            self.passed += 1
            print(f"  ✓ {label}{tail}")
        else:
            self.failed.append(label)
            print(f"  ✗ {label}{tail}")

    def finish(self) -> int:
        print(f"\n通过 {self.passed} 项，失败 {len(self.failed)} 项")
        for item in self.failed:
            print(f"  · {item}")
        return 0 if not self.failed else 1


def union(nodes: list["a.Node"]) -> tuple[int, int]:
    """一组节点的左右边界并集，用来量「一整行」的宽度"""
    if not nodes:
        return (0, 0)
    return (min(n.bounds[0] for n in nodes), max(n.bounds[2] for n in nodes))


def window(tree: "a.Node") -> tuple[int, int, int, int]:
    """整页窗口：面积最大的那个节点"""
    nodes = [n for n in a.flat(tree) if n.bounds[2] > n.bounds[0]]
    return max((n.bounds for n in nodes), key=lambda b: (b[2] - b[0]) * (b[3] - b[1]), default=(0, 0, 0, 0))


def contains(outer: tuple[int, int, int, int], inner: tuple[int, int, int, int]) -> bool:
    return outer[0] <= inner[0] and outer[1] <= inner[1] and outer[2] >= inner[2] and outer[3] >= inner[3]


def column(tree: "a.Node") -> tuple[int, int, int, int] | None:
    """内容列：包含「没被算进来的相册」名字行、最内层、且不是整页窗口的那个容器。

    无障碍树里文字节点比它所在的卡片窄（文字有内边距），所以尺子要取容器而不是文字的并集，
    否则会系统性少算两侧 padding（约 14 CSS ≈ 31px）。
    """
    win = window(tree)
    nodes = [n for n in a.flat(tree) if n.bounds[2] > n.bounds[0]]
    anchors = [n for n in nodes if "、" in n.text or n.text.strip().startswith("WeiXin")]
    if not anchors:
        return None
    cands = [
        n
        for n in nodes
        if n.bounds is not win
        and n.bounds != win
        and n.bounds[2] - n.bounds[0] > 700
        and n not in anchors
        and any(contains(n.bounds, x.bounds) for x in anchors)
    ]
    if not cands:
        return None
    return min(cands, key=lambda n: n.bounds[2] - n.bounds[0]).bounds


def tabbar(tree: "a.Node") -> tuple[int, int, int, int] | None:
    """底部导航胶囊：贴底、比整窗窄、比标签高一点的那个 View"""
    win = window(tree)
    nodes = [n for n in a.flat(tree) if n.bounds[2] > n.bounds[0]]
    cands = [
        n
        for n in nodes
        if n.bounds[3] >= win[3] - 140
        and 700 <= n.bounds[2] - n.bounds[0] <= win[2] - win[0] - 60
        and n.bounds[3] - n.bounds[1] < 420
    ]
    if not cands:
        return None
    return max(cands, key=lambda n: n.bounds[2] - n.bounds[0]).bounds


def note_parts(tree: "a.Node") -> tuple[str, list[str]]:
    """返回 (名字那一行, 提示块里的所有短行)"""
    parent = None
    title = None
    for n in a.flat(tree):
        if "没被算进来的相册" in n.text.strip():
            title = n
            parent = find_parent(tree, n)
            break
    if title is None or parent is None:
        return ("", [])
    siblings = [c for c in parent.children if c.text.strip()]
    idx = siblings.index(title)
    names = siblings[idx + 1].text.strip() if idx + 1 < len(siblings) else ""
    lines = [c.text.strip() for c in siblings[idx : idx + 4]]
    return (names, lines)


def find_parent(root: "a.Node", target: "a.Node", parent: "a.Node | None" = None) -> "a.Node | None":
    if root is target:
        return parent
    for child in root.children:
        found = find_parent(child, target, root)
        if found is not None:
            return found
    return None


def names_in(line: str) -> list[str]:
    return [x.strip() for x in line.split("、") if x.strip()]


def dismiss_version_dialog() -> None:
    """打包版启动时会弹「本应用使用 HBuilderX 5.24 或对应的 cli」——点忽略，不影响运行"""
    if a.has_text("忽略", timeout=0.5):
        a.tap_text("忽略", exact=True)
        time.sleep(1.5)


def restore_rotation() -> None:
    """把平板的自动旋转还回去 —— 脚本为了量竖屏把它锁成竖屏过"""
    a.shell("cmd window user-rotation lock -1")
    a.shell("settings put system accelerometer_rotation 1")
    a.shell("settings put system user_rotation 1")


def main() -> int:
    report = Report()
    version = a.shell("dumpsys package com.nassync.app | grep versionName").strip()
    print(f"设备版本：{version}")
    report.check("1.0.16" in version, "装的是 1.0.16", version)

    a.launch()
    dismiss_version_dialog()

    a.shell("settings put system accelerometer_rotation 0")
    a.shell("settings put system user_rotation 0")
    a.shell("cmd window user-rotation lock 0")
    time.sleep(3)

    a.tap_text("内容")
    time.sleep(2.5)
    if a.has_text("收起", timeout=0.6):  # 上一轮展开过的话先收起来，量「默认形态」
        a.tap_text("收起", exact=True)
        time.sleep(1)

    print("\n① 竖屏：导航是否与内容列同宽")
    tree = a.dump()
    col = column(tree)
    nav = tabbar(tree)
    if col is None or nav is None:
        report.check(False, "在内容页量到内容列与导航", f"内容列 {col} / 导航 {nav}")
        a.shot("app-1016-content")
        restore_rotation()
        return report.finish()

    col_w = col[2] - col[0]
    nav_w = nav[2] - nav[0]
    ratio = nav_w / col_w if col_w else 0
    mid = (col[0] + col[2] - nav[0] - nav[2]) / 2
    report.check(CONTENT_W[0] <= col_w <= CONTENT_W[1], "内容列宽度", f"{col_w}px（{col}）")
    report.check(TABBAR_W[0] <= nav_w <= TABBAR_W[1], "导航宽度", f"{nav_w}px（{nav}）")
    # 设计上导航比内容列窄一圈（左右各省 14 CSS ≈ 31px，即 560−28 CSS），所以看比例与居中
    report.check(0.92 <= ratio <= 0.99, "导航几乎撑满内容列", f"内容 {col_w} / 导航 {nav_w} = {ratio:.2f}")
    report.check(abs(mid) <= 12, "导航在内容列里居中", f"中心差 {mid:.0f}px")
    report.check(nav[3] >= window(tree)[3] - 200, "导航仍贴在底部", f"底边 {nav[3]}")
    report.check(all(a.has_text(label, timeout=0.2) for label in TAB_LABELS), "三个标签都在", "、".join(TAB_LABELS))

    print("\n② 内容页：「没被算进来的相册」只列前几个")
    tree = a.dump()
    names_line, lines = note_parts(tree)
    if not names_line:
        report.check(False, "找得到那条提示", "这台设备相册全被算进来了，换个有未匹配相册的设备再跑")
        a.shot("app-1016-content")
        restore_rotation()
        return report.finish()

    names = names_in(names_line)
    report.check(len(names) <= 3, "收起时最多列 3 个", f"{len(names)} 个")
    report.check(all(len(n) <= 15 for n in names), "长名字被截断", "、".join(names))
    more = next((line for line in lines if line.startswith("展开其余")), "")
    report.check(bool(more), "有展开入口", more)
    a.shot("app-1016-content-collapsed")

    if more:
        node = a.find(tree, more, exact=True)
        if node:
            a.tap(node)
            time.sleep(1.2)
            names_after, lines_after = note_parts(a.dump())
            report.check(len(names_in(names_after)) > len(names), "展开后列出更多", f"{len(names)} → {len(names_in(names_after))} 个")
            report.check(any(line == "收起" for line in lines_after), "展开后能收起", "")
            a.shot("app-1016-content-expanded")

    restore_rotation()
    return report.finish()


if __name__ == "__main__":
    sys.exit(main())
