"""验证 docs/prototype.html 的令牌同步没有改动任何布局。

仓库不是 git 仓库，拿不到「改前」状态。做法与 layout-check.py 一致：
把本次插入的块**从当前文件里删掉**重建一份「改前」副本，再用同一个浏览器
分别量同一组元素的几何，逐值比对。重建是否可信由「删掉 61 行后行数
回到 1245」自证 —— 对不上就直接报错，不会给出假绿。

用法：python client/tools/visual-check/prototype-sync-check.py
"""

import io
import os
import pathlib
import shutil
import sys
import tempfile

ROOT = pathlib.Path(__file__).resolve().parents[3]          # D:/code/nas_app
SRC = ROOT / 'docs' / 'prototype.html'
INSERTED = 61
ORIGINAL_LINES = 1245

SELECTORS = ['.stage', '.brief', '.tabbar']
VARS = ['--glass', '--blur', '--glass-2', '--r-pill', '--blur-s']


def split_current():
    s = io.open(SRC, encoding='utf-8', newline='').read()
    nl = '\r\n' if '\r\n' in s else '\n'
    return s.replace('\r\n', '\n').split('\n'), nl


def rebuild_before(lines):
    """定位插入块并删掉。锚点：含「同步自」的注释行 → 往前找到 /* 开头；.perf-simple 规则 → 往后找到 }"""
    marker = [i for i, l in enumerate(lines) if '同步自 client/src/styles/tokens.css' in l]
    assert len(marker) == 1, f'同步标记应唯一，实得 {len(marker)}'
    start = marker[0]
    while not lines[start].strip().startswith('/*'):
        start -= 1
        assert start >= 0, '找不到注释起始 /*'

    rule = [i for i, l in enumerate(lines) if l.strip() == '.perf-simple{']
    assert len(rule) == 1, f'.perf-simple 规则应唯一，实得 {len(rule)}'
    # `.perf-low,` 与 `.perf-simple{` 两行 → 回退一行才是选择器起点
    assert lines[rule[0] - 1].strip() == '.perf-low,', '选择器起点的上一行应为 .perf-low,'
    end = rule[0]
    while lines[end].strip() != '}':
        end += 1
        assert end < len(lines), '找不到规则收尾 }'

    removed = lines[start:end + 1]
    # 插入块的字符串首尾各带一个换行，落在文件里就是块前后各一个空行——
    # 重建「改前」必须把它们一并删掉，否则会多留两行空白。
    assert lines[start - 1].strip() == '', '块首应为一个空行'
    assert lines[end + 1].strip() == '', '块尾应为一个空行'
    removed = lines[start - 1:end + 2]
    assert len(removed) == INSERTED, f'重建应删掉 {INSERTED} 行，实得 {len(removed)}'
    return lines[:start - 1] + lines[end + 2:]


def measure(url, browser):
    import json
    page = browser.new_page(viewport={'width': 1280, 'height': 900})
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.goto(url)
    page.wait_for_timeout(320)          # 让 body::before/after 的 drift 动画走上同一相位
    out = page.evaluate(
        """([sels, vars]) => {
             const root = getComputedStyle(document.documentElement);
             const r = { vars: {}, rects: {}, scrollHeight: document.body.scrollHeight };
             for (const v of vars) r.vars[v] = root.getPropertyValue(v).trim();
             for (const s of sels) {
               const el = document.querySelector(s);
               if (!el) { r.rects[s] = null; continue; }
               const b = el.getBoundingClientRect();
               r.rects[s] = { x: Math.round(b.x), y: Math.round(b.y),
                              w: Math.round(b.width), h: Math.round(b.height) };
             }
             return r;
           }""",
        [SELECTORS, VARS],
    )
    page.close()
    return out, errors


def main():
    lines, nl = split_current()
    before = rebuild_before(lines)
    assert len(before) == ORIGINAL_LINES, f'改前行数应回到 {ORIGINAL_LINES}，实得 {len(before)}'

    tmpdir = tempfile.mkdtemp(prefix='proto-sync-')
    before_path = os.path.join(tmpdir, 'before.html')
    io.open(before_path, 'w', encoding='utf-8', newline='').write('\n'.join(before))

    from playwright.sync_api import sync_playwright

    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(channel='chrome')
            a, err_a = measure(SRC.as_uri(), browser)
            b, err_b = measure(pathlib.Path(before_path).as_uri(), browser)
            browser.close()
    finally:
        # 删不掉要出声。本项目的规矩：静默吞掉的清理失败，和没有清理是一回事。
        try:
            shutil.rmtree(tmpdir)
        except OSError as e:
            print(f'⚠️ 临时副本没删掉，留在 {tmpdir}（{e}）')

    failures = []
    if err_a or err_b:
        failures.append(f'页面报错：改后 {err_a} / 改前 {err_b}')

    for s in SELECTORS:
        if a['rects'][s] != b['rects'][s]:
            failures.append(f'{s} 几何变了：{b["rects"][s]} → {a["rects"][s]}')
    for v in VARS:
        if a['vars'][v] != b['vars'][v]:
            failures.append(f'{v} 变了：{b["vars"][v]!r} → {a["vars"][v]!r}')
    if a['scrollHeight'] != b['scrollHeight']:
        failures.append(f'页面高度变了：{b["scrollHeight"]} → {a["scrollHeight"]}')

    print('改前：%s' % b['rects'])
    print('改后：%s' % a['rects'])
    print('变量（会话期应由 @media 决定，两边必须一致）：')
    for v in VARS:
        print('  %-10s %r' % (v, a['vars'][v]))
    print('页面高度：%s → %s' % (b['scrollHeight'], a['scrollHeight']))
    print('─' * 56)
    if failures:
        print('布局发生了变化（共 %d 项）：' % len(failures))
        for f in failures:
            print('  ✗ ' + f)
        return 1
    print('通过：令牌同步未改动任何几何')
    return 0


if __name__ == '__main__':
    sys.exit(main())
