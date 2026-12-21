#!/usr/bin/env python3
"""
把 server/ 打成一个「传到群晖解压即用」的部署包。

用法（在项目根）：
    python deploy/make-package.py

产出：deploy/nas_app.zip

设计要点：
- zip 内顶层目录名固定为 `nas_app`，所以解压到 `/volume1/docker/` 之后
  正好是 `/volume1/docker/nas_app/`，不多不少一层。目录名与 compose 里的
  container_name / 部署路径保持同一个词，避免「解压出来套了两层」这种低级事故。
- **只收白名单文件**，不做排除式打包。data/ 里有元数据库、回收站、
  data-test*/ 里有历次测试的残留、config.json 里有真实令牌和本机路径 ——
  这些一旦进包就是既丢隐私又误导。白名单意味着新增文件必须显式加进来，
  漏掉会在打包时 assert 报错，而不是静默漏发。
- Dockerfile 里 `COPY config.example.json ./` 是真的会 COPY，所以它必须在包里，
  否则 build 直接失败。这也是下面 assert 存在的原因。
"""

import os
import sys
import zipfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SERVER = os.path.join(ROOT, "server")
GUEST_INBOX = os.path.join(ROOT, "guest-inbox")
DEPLOY = os.path.join(ROOT, "deploy")
OUT = os.path.join(DEPLOY, "nas_app.zip")

# 必须存在的顶层文件。config.example.json 是 Dockerfile 明确 COPY 的，
# 少了它 build 会失败。
TOP_LEVEL = [
    "Dockerfile.nas",
    "docker-compose.yml",
    "package.json",
    "config.example.json",
]

# 额外附送、不属于服务端代码但用户在 NAS 上会想看的
EXTRA = [(os.path.join(DEPLOY, "DEPLOY-DSM.md"), "DEPLOY-DSM.md")]


def main() -> int:
    entries = []

    for name in TOP_LEVEL:
        p = os.path.join(SERVER, name)
        if not os.path.isfile(p):
            print("缺文件: %s" % p, file=sys.stderr)
            return 1
        # NAS 包是扁平上下文（src/ 直接在 nas_app 根），必须用 Dockerfile.nas；
        # 仓库根的 Dockerfile 以仓库根为上下文，放进 nas_app/ 会因 COPY server/... 找不到文件。
        entries.append((p, "nas_app/" + ("Dockerfile" if name == "Dockerfile.nas" else name)))

    src = os.path.join(SERVER, "src")
    if not os.path.isdir(src):
        print("缺目录: %s" % src, file=sys.stderr)
        return 1
    for dirpath, dirnames, filenames in os.walk(src):
        dirnames.sort()
        for fn in sorted(filenames):
            full = os.path.join(dirpath, fn)
            rel = os.path.relpath(full, SERVER).replace("\\", "/")
            entries.append((full, "nas_app/" + rel))

    # server/src/guest-inbox.js 会 import ../../guest-inbox/server.mjs；Dockerfile 也 COPY 这三个目录。
    # 漏掉它们时镜像能构建、但启动即 ERR_MODULE_NOT_FOUND，所以和 src 一样按目录全收（不含 test）。
    for name in ("server.mjs",):
        full = os.path.join(GUEST_INBOX, name)
        if not os.path.isfile(full):
            print("缺文件: %s" % full, file=sys.stderr)
            return 1
        entries.append((full, "nas_app/guest-inbox/" + name))
    for sub in ("lib", "public"):
        for dirpath, dirnames, filenames in os.walk(os.path.join(GUEST_INBOX, sub)):
            dirnames.sort()
            for fn in sorted(filenames):
                full = os.path.join(dirpath, fn)
                rel = os.path.relpath(full, GUEST_INBOX).replace("\\", "/")
                entries.append((full, "nas_app/guest-inbox/" + rel))

    for full, arc in EXTRA:
        if not os.path.isfile(full):
            print("缺文件: %s" % full, file=sys.stderr)
            return 1
        entries.append((full, "nas_app/" + arc))

    with zipfile.ZipFile(OUT, "w", zipfile.ZIP_DEFLATED) as z:
        for full, arc in entries:
            z.write(full, arc)

    print("已生成 %s" % OUT)
    print("  %d 个文件" % len(entries))
    for full, arc in entries:
        print("    %-46s %7d B" % (arc, os.path.getsize(full)))
    print("  zip 体积: %d B" % os.path.getsize(OUT))

    # 自检：包里不该出现任何运行数据或带令牌的配置
    with zipfile.ZipFile(OUT) as z:
        names = z.namelist()
        leaks = [
            n
            for n in names
            if "node_modules" in n
            or n.endswith("/config.json")
            or any(part.startswith("data") and part != "dataDir" for part in n.split("/")[1:-1])
        ]
        if leaks:
            print("包含不该有的条目: %s" % leaks, file=sys.stderr)
            return 1
    print("  自检通过：无 data / node_modules / 真实 config.json")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
