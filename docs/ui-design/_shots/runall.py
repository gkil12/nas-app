#!/usr/bin/env python3
"""一次跑齐全部 H5 验收脚本，汇总成一张表。

每个 check 脚本自己起静态服务器、自己造夹具（route 拦截或自建 NAS），端口都是随机的，
所以这里只负责：按固定顺序跑、给每个脚本设超时、读回它的 JSON 报告、汇总成一张表。

需要**外部 NAS** 的脚本（`readycheck.py`）默认跳过 —— 它会往共享 seed 里写东西，
必须由人显式给地址与令牌：

    python docs/ui-design/_shots/runall.py --nas http://127.0.0.1:59766 --token test-token

产物：`.workbuddy/artifacts/ui-suite-<时间戳>.json`（每套的 passed/failed 与失败项名称）。
任何一套失败，本脚本以退出码 1 结束 —— 可以直接挂在 CI 或提交前跑。

用法：
    $env:PYTHONUTF8 = '1'
    python docs/ui-design/_shots/runall.py                # 跑全部免依赖的
    python docs/ui-design/_shots/runall.py --only rulecheck,copycheck
    python docs/ui-design/_shots/runall.py --list
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import threading
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
SHOTS = Path(__file__).resolve().parent
OUT = ROOT / ".workbuddy/artifacts"

# (name, 说明, 额外参数, 是否需要外部 NAS, 超时秒)
#
# 位置参数这里的「额外参数」留空：需要静态服务器的脚本由本脚本统一起一个（见 StaticServer），
# 端口在运行时决定，见 NEEDS_PORT。
SUITES = [
    ("bootcheck", "启动动画 / 图标 / 离线兜底", [], False, 300),
    ("copycheck", "连接页说人话（无术语）", [], False, 240),
    ("onboardcheck", "首次引导三步", [], False, 300),
    ("rulecheck", "目录规则先给结论", [], False, 240),
    ("navcheck", "导航与返回（自报全通/失败，无 JSON）", [], False, 300),
    ("gallerycheck", "相册集 / 相册内页 / 预览", [], False, 300),
    ("actionscheck", "文件动作：分享 / 移动 / 回收站", [], False, 300),
    ("minicheck", "迷你条拖动 / 续听 / HEAD", [], False, 420),
    ("playercheck", "真实 MP4 播放", [], False, 420),
    ("savecheck", "保存到手机（App 出口）", [], True, 300),
    ("readycheck", "冷启动 / 刷新恢复（12 页）", [], True, 600),
]

# 这几套自己不起静态服务器，而是连命令行给的端口 —— 由本脚本统一托管一个。
NEEDS_PORT = {"gallerycheck", "actionscheck", "playercheck", "savecheck"}

DIST = ROOT / "client/dist/build/h5"


class StaticServer:
    """把 `client/dist/build/h5` 挂在随机端口上，供需要端口的脚本连。

    带 `no-store`：脚本验的必须是这次构建的产物，不能是浏览器缓存。
    """

    def __init__(self, directory: Path = DIST):
        from functools import partial
        from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

        class Handler(SimpleHTTPRequestHandler):
            def end_headers(self):
                self.send_header("Cache-Control", "no-store, must-revalidate")
                super().end_headers()

            def log_message(self, *_args):  # 别把每个请求都刷到控制台
                pass

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), partial(Handler, directory=str(directory)))
        self.port = self.httpd.server_address[1]
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)

    def __enter__(self):
        self.thread.start()
        return self

    def __exit__(self, *_exc):
        self.httpd.shutdown()
        self.httpd.server_close()



def pick_python() -> str:
    return sys.executable


def read_report(path: Path) -> dict:
    """两种报告形状都认：rows[{pass}] 与 checks[{passed}]。"""
    if not path.is_file():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return {}
    rows = data.get("rows") or data.get("checks") or []
    passed = failed = 0
    names = []
    for row in rows:
        ok = row.get("pass") if "pass" in row else row.get("passed")
        if ok is None:
            continue
        if ok:
            passed += 1
        else:
            failed += 1
            names.append(str(row.get("name") or row.get("case") or "?"))
    return {"passed": passed, "failed": failed, "failedNames": names[:12],
            "browserErrors": len(data.get("browserErrors") or [])}


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--only", default="", help="只跑这些（逗号分隔）")
    ap.add_argument("--skip", default="", help="跳过这些（逗号分隔）")
    ap.add_argument("--nas", default="", help="外部 NAS 地址；给了才会跑需要它的脚本")
    ap.add_argument("--token", default="", help="外部 NAS 的令牌")
    ap.add_argument("--chromium", default="", help="显式指定 Chromium 路径")
    ap.add_argument("--list", action="store_true", help="只列脚本，不跑")
    args = ap.parse_args()

    only = {s for s in args.only.split(",") if s}
    skip = {s for s in args.skip.split(",") if s}
    if args.list:
        for name, desc, _, needs, secs in SUITES:
            mark = "需外部 NAS" if needs else "自带夹具"
            print(f"{name:14} {mark:10} ~{secs}s  {desc}")
        return 0

    OUT.mkdir(parents=True, exist_ok=True)
    run_dir = OUT / "runall"
    run_dir.mkdir(exist_ok=True)
    stamp = time.strftime("%Y%m%d-%H%M%S")
    env = dict(os.environ, PYTHONUTF8="1", PYTHONIOENCODING="utf-8")

    if not DIST.is_dir():
        print(f"找不到 {DIST} —— 先 `npm run build:h5`", file=sys.stderr)
        return 2
    static = StaticServer()
    static.thread.start()
    port = static.port
    print(f"静态服务器 http://127.0.0.1:{port}/  ({DIST.relative_to(ROOT)})")

    results = []
    for name, desc, extras, needs_nas, timeout in SUITES:
        if only and name not in only:
            continue
        if name in skip:
            results.append({"suite": name, "status": "SKIP", "reason": "--skip"})
            print(f"[SKIP] {name}  (--skip)")
            continue
        if needs_nas and not args.nas:
            results.append({"suite": name, "status": "SKIP", "reason": "需要 --nas / --token"})
            print(f"[SKIP] {name}  需要 --nas / --token")
            continue

        script = SHOTS / f"{name}.py"
        if not script.is_file():
            results.append({"suite": name, "status": "SKIP", "reason": "脚本不存在"})
            print(f"[SKIP] {name}  脚本不存在")
            continue

        report = run_dir / f"{name}.json"
        argv = [pick_python(), "-B", str(script), *extras]
        if name in NEEDS_PORT:
            argv += [str(port), "--report", str(report)]
        elif name == "readycheck":
            argv = [pick_python(), "-B", str(script), "0", args.nas, args.token,
                    "--report", str(report)]
        else:
            argv += ["--report", str(report)]
        if args.chromium and name in {"bootcheck", "minicheck", "playercheck"}:
            argv += ["--chromium", args.chromium]
        if name == "readycheck" and args.chromium:
            argv += ["--chromium", args.chromium]

        print(f"\n=== {name}  {desc}")
        started = time.time()
        try:
            proc = subprocess.run(argv, cwd=str(ROOT), env=env, timeout=timeout,
                                  stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
            code = proc.returncode
            stdout_all = proc.stdout.decode("utf-8", "replace")
            tail = stdout_all.strip().splitlines()[-14:]
        except subprocess.TimeoutExpired:
            code, tail = 124, [f"超时（>{timeout}s）"]
            stdout_all = ""
        seconds = round(time.time() - started, 1)

        counted = read_report(report)
        counted["counted"] = bool(counted)
        if not counted["counted"]:
            # 有的脚本（navcheck）不写 JSON，只打印「全通 / 失败」并总是 exit 0。
            # 那就按输出判：出现失败标记才算失败，绝不因为「没解析到」就报 PASS。
            blob = "\n".join(tail) + "\n" + stdout_all
            counted["failed"] = 1 if ("失败" in blob or "✗" in blob or "[FAIL]" in blob) else 0
            counted["passed"] = 0
            counted["failedNames"] = ["(脚本未提供 JSON，按输出判定)"]
        if code == 0 and counted.get("failed", 0) == 0:
            status = "PASS"
        elif counted.get("passed", 0) or counted.get("failed", 0):
            status = "FAIL"
        else:
            status = "ERROR" if code != 0 else "PASS"
        results.append({
            "suite": name, "status": status, "exitCode": code, "seconds": seconds,
            "report": str(report.relative_to(ROOT)).replace("\\", "/"),
            **counted,
            **({"tail": tail} if status != "PASS" else {}),
        })
        mark = {"PASS": "PASS", "FAIL": "FAIL", "ERROR": "ERR "}[status]
        ratio = (f"{counted.get('passed', 0)}/{counted.get('passed', 0) + counted.get('failed', 0)}"
                 if counted.get("counted") else "按输出判定")
        print(f"[{mark}] {name}  {ratio}  {seconds}s")
        if status != "PASS":
            for line in tail:
                print("      " + line)

    failed = [r for r in results if r["status"] in ("FAIL", "ERROR")]
    skipped = [r for r in results if r["status"] == "SKIP"]
    static.httpd.shutdown()
    static.httpd.server_close()
    total_pass = sum(r.get("passed", 0) for r in results)
    total_fail = sum(r.get("failed", 0) for r in results)

    summary = {
        "startedAt": stamp,
        "suites": results,
        "total": {"passed": total_pass, "failed": total_fail,
                  "ran": len(results) - len(skipped), "skipped": len(skipped)},
        "scope": "Desktop H5 Chromium only; not iOS/Android acceptance",
    }
    out = OUT / f"ui-suite-{stamp}.json"
    out.write_text(json.dumps(summary, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    print("\n" + "=" * 62)
    print(f"跑了 {len(results) - len(skipped)} 套，跳过 {len(skipped)} 套；"
          f"断言 {total_pass} 通过 / {total_fail} 失败")
    for r in results:
        note = r.get("reason", "")
        if note:
            detail = note
        elif not r.get("counted", True):
            detail = "按输出判定"
        else:
            detail = f"{r.get('passed', 0)}/{r.get('passed', 0) + r.get('failed', 0)}"
        print(f"  {r['suite']:14} {r['status']:5} {detail}")
    print(f"报告：{out.relative_to(ROOT)}")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
