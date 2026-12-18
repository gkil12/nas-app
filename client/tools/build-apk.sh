#!/usr/bin/env bash
#
# 一键云打包 Android APK（HBuilderX 命令行）。
#
# 为什么要有这个脚本：云打包不是「按一下就好」——它需要先在命令行编译出 App 资源、
# 再让 HBuilderX 把资源传到云打包机。中间任何一步忘了跑，HBuilderX 都会拿上一次的
# 资源去打包，结果是「我明明改了代码，装上去还是老的」。脚本把顺序钉死。
#
# ── 三个必须知道的坑（都踩过） ──────────────────────────────────────
#
# 1. 图标/启动图的路径是**相对项目根**解析的，不是相对 src/。
#    这个工程是 uni-app cli 项目，manifest 在 src/ 下、静态资源在 src/static/ 下，
#    但 manifest 里必须写 `src/static/app-icons/icon-mdpi.png`。
#    写成 `static/app-icons/...`（HBuilderX 原生项目的写法）时，打包器会**一句话不说**
#    地报 4 次「文件不存在」然后退出 —— 不告诉你是哪个文件，非常难查。
#
# 2. 必须用**正在运行的那个 HBuilderX** 目录下的 cli。
#    本机可能装了不止一份 HBuilderX；用错那一份时 cli 只回一句
#    「当前运行的cli与正在运行的HBuilderX不匹配」，看起来像配置错误，其实是找错人了。
#    所以下面 detect_cli() 逐个试连，取第一个连得上的。
#
# 3. 云打包需要两个插件：`launcher`（云打包）与 `app-safe-pack`（安心打包，默认开启）。
#    标准版 HBuilderX 不带，脚本会自动补。
#
# 前提：
#   1. HBuilderX 已启动，且已登录 DCloud 账号（cli 复用同一个会话）
#   2. src/manifest.json 的 appid 已填
#   3. DCloud 账号已完成实名认证 + 手机号验证（否则云端会拒绝，错误在**云端**才返回）
#
# 用法：
#   bash tools/build-apk.sh               # 完整打包
#   bash tools/build-apk.sh --assets-only # 只编译 App 资源，不提交云打包
#   bash tools/build-apk.sh --precheck    # 只做本地体检，不编译也不打包
#
set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PACKAGE_NAME="${PACKAGE_NAME:-com.nassync.app}"
APP_PLATFORM="${APP_PLATFORM:-android}"

cd "$PROJECT_DIR"

# ── 找 HBuilderX ────────────────────────────────────────────────────

detect_cli() {
  local candidates=(
    "${HX_HOME:-}"
    "D:/HBuilderX.5.24.2026081301/HBuilderX"
    "D:/HBuilderX/HBuilderX"
    "C:/Program Files/HBuilderX"
    "D:/Program Files/HBuilderX"
  )
  local d name out
  for d in "${candidates[@]}"; do
    [ -n "$d" ] || continue
    [ -d "$d" ] || continue
    for name in cli.exe cli; do
      [ -x "$d/$name" ] || continue
      # cli 只有在「正在运行的 IDE 就是它自己那份」时才可用。
      # 用错那份时它会回一句「不匹配」，退出码却是 0，所以只能看输出。
      # cli.exe 的输出有两层包装，都不能直接拿去比字符串：
      #   1. 行尾是 CRLF，那个 \r 会让所有模式匹配落空；
      #   2. 版本号外面套了一层 ANSI 颜色码（ESC[1;32m … ESC[0m）。
      # 所以不比较整串，只在输出里找有没有「x.y.z」形式的版本号。
      out="$("$d/$name" version 2>&1 | tr -d '\r' || true)"
      case "$out" in
        *不匹配*) continue ;;
      esac
      if printf '%s' "$out" | grep -qE '[0-9]+\.[0-9]+\.[0-9]+'; then
        echo "$d/$name"
        return 0
      fi
    done
  done
  return 1
}

echo "── 0/5 找 HBuilderX ─────────────────────────────"

# `--no-open`：只诊断，不动 IDE
OPEN_IDE=1
for a in "$@"; do
  [ "$a" = "--no-open" ] && OPEN_IDE=0
done

CLI="$(detect_cli || true)"

# cli 必须依附**正在运行的** HBuilderX。IDE 没在跑时它回一句
# 「未检测到已打开的HBuilderX，请先执行cli open启动HBuilderX后再重试」——
# 而**退出码是 0**，所以 detect_cli 只能看输出，于是把「IDE 没开」误报成
# 「找不到 CLI / 安装目录不对」。本机恰好有两份 HBuilderX，最容易被带偏到这里。
# `cli open` 就是它自己给的启动方式，非交互可用，约 10 秒。
if [ -z "$CLI" ] && [ "$OPEN_IDE" = "1" ]; then
  for d in \
    "${HX_HOME:-}" \
    "D:/HBuilderX.5.24.2026081301/HBuilderX" \
    "D:/HBuilderX/HBuilderX" \
    "C:/Program Files/HBuilderX" \
    "D:/Program Files/HBuilderX"; do
    [ -n "$d" ] || continue
    [ -x "$d/cli.exe" ] || continue
    echo "HBuilderX 不在运行，用 cli open 启动它…"
    "$d/cli.exe" open >/dev/null 2>&1 || true
    for _ in $(seq 1 20); do
      sleep 5
      CLI="$(detect_cli || true)"
      [ -n "$CLI" ] && break
    done
    break
  done
fi

if [ -z "$CLI" ]; then
  echo "没找到能连上的 HBuilderX CLI。" >&2
  echo "先手动启动 HBuilderX（或执行 <HBuilderX目录>/cli.exe open），" >&2
  echo "再用 HX_HOME=<HBuilderX 目录> 指定；只想看诊断可加 --no-open。" >&2
  exit 1
fi
echo "CLI = $CLI"

# ── 补插件 ─────────────────────────────────────────────────────────

PLUGIN_DIR="$(dirname "$CLI")/plugins"
for p in launcher app-safe-pack; do
  if [ ! -d "$PLUGIN_DIR/$p" ]; then
    echo "安装插件 $p …"
    "$CLI" installPlugin --name "$p" >/dev/null 2>&1 || true
  fi
done
[ -d "$PLUGIN_DIR/launcher" ] || { echo "云打包插件 launcher 装不上，请手动在 HBuilderX 里安装。" >&2; exit 1; }

# ── 1. 体检 ────────────────────────────────────────────────────────

echo "── 1/5 体检 ────────────────────────────────────"

APPID="$("${NODE_BIN:-node}" -e "console.log(require('./src/manifest.json').appid||'')")"
if [ -z "$APPID" ]; then
  echo "src/manifest.json 的 appid 是空的。" >&2
  echo "云打包必须有 appid：HBuilderX 里打开 src/manifest.json → 基础配置 → appid 点「重新获取」。" >&2
  exit 1
fi
echo "appid = $APPID"

# 图标/启动图必须能在**项目根**下解析到（见开头坑 1）
MISSING="$("${NODE_BIN:-node}" -e "
const m = require('./src/manifest.json');
const d = (m['app-plus'] || {}).distribute || {};
const out = [];
const walk = (o) => {
  if (!o || typeof o !== 'object') return;
  for (const k of Object.keys(o)) {
    const v = o[k];
    if (typeof v === 'string' && /\.(png|jpg|jpeg|webp)\$/i.test(v)) out.push(v);
    else if (v && typeof v === 'object') walk(v);
  }
};
walk(d.icons); walk(d.splashscreen);
const fs = require('fs');
process.stdout.write(out.filter((p) => !fs.existsSync(p)).join('\n'));
")"
if [ -n "$MISSING" ]; then
  echo "这些图标/启动图在项目根下找不到：" >&2
  echo "$MISSING" | sed 's/^/  - /' >&2
  echo "注意：manifest 里的路径是相对项目根的，cli 项目要写 src/static/... 而不是 static/..." >&2
  exit 1
fi
echo "图标 / 启动图路径 OK（相对项目根解析）"

if [ "${1:-}" = "--precheck" ]; then
  echo "体检通过，按 --precheck 要求到此为止。"
  exit 0
fi

# ── 2. 编译 App 资源 ───────────────────────────────────────────────

echo "── 2/5 编译 App 资源 ───────────────────────────"
NODE_OPTIONS="" "${NODE_BIN:-node}" node_modules/@dcloudio/vite-plugin-uni/bin/uni.js build -p app

# ── 3. 确认 HBuilderX 在线 ─────────────────────────────────────────

echo "── 3/5 确认 HBuilderX 在线 ─────────────────────"
"$CLI" version >/dev/null

# ── 4. 确保工程已导入 ──────────────────────────────────────────────

echo "── 4/5 确保工程已导入 ──────────────────────────"
if ! "$CLI" project list 2>/dev/null | grep -q "$(basename "$PROJECT_DIR")"; then
  "$CLI" project open --path "$(cygpath -w "$PROJECT_DIR" 2>/dev/null || echo "$PROJECT_DIR")" >/dev/null
  echo "已导入 $PROJECT_DIR"
else
  echo "已导入"
fi

if [ "${1:-}" = "--assets-only" ]; then
  echo "只编译资源，跳过云打包。产物：dist/build/app"
  exit 0
fi

# ── 5. 提交云打包 ──────────────────────────────────────────────────

echo "── 5/5 提交云打包 ──────────────────────────────"
# androidpacktype 3 = DCloud 云端证书：不用自己生成 keystore，也不用把密码写进脚本。
# 代价是签名 key 在 DCloud 手里，换平台重打包会因为签名不同而无法覆盖安装。
#
# 为什么要自己接管输出：`cli pack` 会**静默卡死**，真机上见过两次 ——
#   a) 上一次打包被中途杀掉，DCloud 服务端那条任务没释放，于是这次提交一上去
#      就被 `checkstatusandcancelpack` 判掉、直接 cancel，而 cli 会一直等下去；
#   b) HBuilderX 内部状态机坏了，cli 一个字节都不再输出。
# 两种表现一模一样：没有输出、没有退出。而把 stdout 交给 `tail` 时，
# **连「没有输出」这件事本身都看不见** —— 于是表现为「脚本挂了半小时」。
# 所以这里自己接管：边跑边看输出有没有增长，长时间不增长就明说，并给处理办法。
PACK_LOG="$(mktemp 2>/dev/null || echo /tmp/nasapk-pack.log)"
STALL_LIMIT="${PACK_STALL_SECONDS:-360}"

"$CLI" pack \
  --project "$(cygpath -w "$PROJECT_DIR" 2>/dev/null || echo "$PROJECT_DIR")" \
  --platform "$APP_PLATFORM" \
  --android.packagename "$PACKAGE_NAME" \
  --android.androidpacktype 3 >"$PACK_LOG" 2>&1 &
PACK_PID=$!

LAST_SIZE=-1
STALLED=0
WARNED=0
while kill -0 "$PACK_PID" 2>/dev/null; do
  sleep 15
  SIZE="$(wc -c < "$PACK_LOG" 2>/dev/null || echo 0)"
  SIZE="${SIZE// /}"
  if [ "$SIZE" != "$LAST_SIZE" ]; then
    LAST_SIZE="$SIZE"
    STALLED=0
    WARNED=0
  else
    STALLED=$((STALLED + 15))
    if [ "$STALLED" -ge "$STALL_LIMIT" ] && [ "$WARNED" = "0" ]; then
      WARNED=1
      {
        echo ""
        echo "⚠ 打包已 $((STALLED / 60)) 分钟没有任何输出，多半是卡住了。"
        echo "  已知的两种原因（表现完全一样）："
        echo "    a) 上一次打包被中途杀掉，DCloud 服务端那条任务没释放，这次提交被判冲突后 cancel；"
        echo "    b) HBuilderX 内部状态机坏了（痕迹在 \$APPDATA/HBuilder X/.log）。"
        echo "  两种的处理都是：结束 cli.exe **与** HBuilderX，重新 cli open，再跑一次。"
        echo "  **不要只杀 cli.exe 就重提** —— 服务端那条任务还在，会毒掉下一次。"
        echo "  当前输出（$PACK_LOG）："
        tail -6 "$PACK_LOG" | sed 's/^/    | /'
      } >&2
    fi
  fi
done

PACK_EXIT=0
wait "$PACK_PID" || PACK_EXIT=$?
cat "$PACK_LOG"

if grep -q "已被取消" "$PACK_LOG"; then
  echo "" >&2
  echo "这次云打包被取消了（与代码无关）。若重跑仍被取消，" >&2
  echo "先彻底退出 HBuilderX 再 cli open —— 让服务端那条残留任务先释放。" >&2
  exit 1
fi

echo
# CLI 在云端拒绝时也可能退出 0；必须收到本次日志中的下载链接才能报成功。
"${NODE_BIN:-node}" tools/check-pack-result.mjs "$PACK_LOG" "$PACK_EXIT"
echo "云打包已完成，请使用上面的 APK 下载链接。完整日志：$PACK_LOG"
