# 一次跑齐全部 H5 验收

> 现在 `docs/ui-design/_shots/` 里有十一个 `*check.py`（2026-12-16 v4 同步），每个都自带静态服务器和夹具，
> 但谁也没把「全都还行吗」变成一条命令。这份文档和 `runall.py` 就是补上这一条。

## 一条命令

```powershell
$env:PYTHONUTF8 = '1'
python docs/ui-design/_shots/runall.py
```

跑完在 `.workbuddy/artifacts/ui-suite-<时间戳>.json` 留一份汇总，控制台给一张表。
任何一套失败 → 退出码 1，可以直接挂在提交前。

```powershell
python docs/ui-design/_shots/runall.py --list                 # 看有哪些套、哪些要外部 NAS
python docs/ui-design/_shots/runall.py --only rulecheck,bootcheck
python docs/ui-design/_shots/runall.py --skip minicheck,playercheck
```

浏览器可执行文件：`bootcheck` / `minicheck` / `playercheck` 支持 `--chromium <路径>`；其余脚本按
`NAS_CHECK_CHROMIUM` 环境变量 → 系统 Chrome → Edge → 旧 ms-playwright 路径依次查找（2026-12-16 补齐，
旧默认路径 `~/AppData/Local/ms-playwright/chromium-1228/chrome-win64/chrome.exe` 已失效）：

```powershell
$env:NAS_CHECK_CHROMIUM = 'C:\Program Files\Google\Chrome\Application\chrome.exe'
python docs/ui-design/_shots/runall.py --chromium $env:NAS_CHECK_CHROMIUM --skip savecheck,readycheck
```

## 为什么需要它

每套脚本都是独立的：自己 `ThreadingHTTPServer` 起 `dist/build/h5`、自己造 NAS（`context.route`
拦截或 `RealVideoNas` 真服务）、自己清理临时目录。好处是互不干扰，坏处是**没有人负责把它们全跑一遍**——
改一处公共组件（`AppHeader`、`connection` store、`tokens.css`），理论上十套都该重验，
实际上只重跑手上那两套，剩下的靠「我记得没动它」。

`runall.py` 不改任何脚本的行为，只做四件事：

1. 按固定顺序跑（先快的、后慢的），每套给一个超时（240–600s）
2. 把每套的 `--report` 指到 `.workbuddy/artifacts/runall/<name>.json`，跑完读回来
3. 两种报告形状都认：`rows[{pass}]`（boot/copy/onboard/rule）与 `checks[{passed}]`（mini/actions）
4. 汇总成一张表；失败的套件把最后 14 行输出打出来，省得再去翻日志

（2026-12-16 补充：`runall.py` 内置临时 NAS 的套件为 `gallerycheck`、`actionscheck`、`minicheck`、
`playercheck`；`NEEDS_PORT` 由 `StaticServer` 托管 `dist/build/h5` 并传随机端口。`savecheck` / `readycheck`
有自己的端口参数与共享 seed 前提，**不要经 runall 跑**，见下文「共享 seed 两个」。）

## 哪些要外部 NAS

| 脚本 | 数据来源 | 默认 |
| --- | --- | --- |
| `bootcheck` / `copycheck` / `onboardcheck` / `rulecheck` / `navcheck` | `context.route` 拦截，假接口 | 直接跑 |
| `gallerycheck` / `actionscheck` / `minicheck` / `playercheck` | 脚本内自建临时 NAS（随机端口 + 临时目录） | 直接跑 |
| `savecheck` / `readycheck` | 需要**共享** NAS 的 seed | **跳过**，除非给 `--nas/--token` |

共享 seed 那两个必须显式打开，因为它们会往共享实例里写东西（`savecheck` 会签发链接、
`readycheck` 会种配置文件），不能悄悄跑：

```powershell
python docs/ui-design/_shots/runall.py --nas http://127.0.0.1:59766 --token <令牌>
```

## 加一套新的

在 `runall.py` 的 `SUITES` 里加一行：

```python
("mycheck", "我这套验什么", [], False, 300),
#  ^名字       ^说明        ^位置参数 ^是否要外部 NAS  ^超时秒
```

约定：脚本要支持 `--report <路径>`，报告里每条断言带 `pass` 或 `passed`。
`runall.py` 不需要认识脚本内部，只数这两个字段。
如果新脚本**自己不起静态服务器**（要连别人给的端口），再把名字加进 `NEEDS_PORT` 集合。

**端口由谁起，分两类。** `bootcheck` / `copycheck` / `onboardcheck` / `rulecheck` / `minicheck`
自己起静态服务器；而 `gallerycheck` / `actionscheck` / `playercheck` / `savecheck` 不起 ——
它们把命令行收到的端口当**已经有人在服务**，直接 `goto http://127.0.0.1:<port>/`。
所以 `runall.py` 用 `StaticServer`（`ThreadingHTTPServer(("127.0.0.1", 0))` + `no-store`）
统一托管一份 `client/dist/build/h5`，只把这四套指过去。第一版给它们传 `0` 时，
地址拼成了 `http://127.0.0.1:0/`，Chromium 直接 `ERR_UNSAFE_PORT`；改传默认 `5199`
又变成 `ERR_CONNECTION_REFUSED`（没人在 5199 上服务）—— 两次都记在这里，免得下次再猜。

## 一次跑完的结果（2026-12-16 v4 同步）

```
runall --skip savecheck,readycheck（9 套，跳过 2 套）：断言 266 通过 / 0 失败
  bootcheck      PASS  33/33      onboardcheck   PASS  28/28
  copycheck      PASS  20/20      rulecheck      PASS  17/17
  navcheck       PASS  按输出判定   gallerycheck   PASS  46/46
  actionscheck   PASS  47/47      minicheck      PASS  35/35
  playercheck    PASS  40/40
```

汇总 JSON：`.workbuddy/artifacts/ui-suite-20261216-202355.json`（最终一轮；此前 v4 修复轮为 `20261216-184707`）。

另外两套（独立运行，不经 runall）：

| 套件 | 怎么跑 | 2026-12-16 结果 |
| --- | --- | --- |
| `savecheck` | 先起临时 seed NAS 与 H5 静态服务（5199），再 `python savecheck.py 5199 <nas_url> <token>` | 通过（exit 0，日志 `.workbuddy/v4-final2-savecheck.log`） |
| `readycheck` | 同上，`python readycheck.py 5199 <nas_url> <token> --chromium <Chrome> --report ...` | 596/596 通过（`.workbuddy/artifacts/readycheck-v4-r4.json`） |

2026-12-16 同步的旧断言（v4 视觉改版后的当前实现，非放宽）：

- `gallerycheck`：相册页头由 `.bc` 面包屑改为 `.hdr.album-hdr` 返回/标题/刷新；第二组首张按当前 `albumOrder` 为
  `IMG_0001`（6/12）；`album-more` 按 60 张分页；图片解码只数 `.aimg img`（排除占位图标）。
- `minicheck` / `playercheck`：dock 标签「媒体」→「相册」；GEOM 取 `.dock-nav`，宽差 < 4px、垂直居中相邻而非同宽同圆角。
- `copycheck`：两条地址常显、单个 `.tokhelp`；当前文案「存储地址 任填一条即可」「地址和密钥自动填好」等。
- `rulecheck`：在线状态等待 `.online-label`（成员/管理首页不再有「已连接」字样）。
- `readycheck`：媒体引擎默认 native（不再假设 photo engine disabled）；「备份偏好」是 `.entry` 展开；
  `family-config` 来源行是 `.main.expand-target`；成员 content 页已改为 H5 来源列表 + 「网页版没有这个能力」提示；
  回收站为 `.entry` 展开；启动期若记录到网络估计变化，启动门开后只在启动未连上时补一次重判（`App.vue`）。

旧记录（2026-12-09）：9 套 263 通过，`.workbuddy/artifacts/ui-suite-20261209-222136.json`。

## 顺手修的一件事

`navcheck.py` 以前无论结果如何都 `exit 0`（它只 `print`「全通 / 失败」）。挂进这个汇总器
就意味着永远显示通过。现在结尾补了 `raise SystemExit(1 if fail else 0)`；
`runall.py` 对没有 JSON 的脚本也有兜底：**输出里出现 `失败` / `✗` 就判失败，绝不因为「没解析到」报 PASS**。

## 边界

- 只跑桌面 Chromium（各脚本自己的 `scope` 字段也这么写）。真机项——手势、iOS `If-Range`、App 音频续听——
  一条都没覆盖，`runall.py` 全绿**不等于**真机通过。
- 汇总器不构建：它假设 `client/dist/build/h5` 是最新的。改完前端先 `npm run build:h5` 再跑，
  否则验的是上一版产物（脚本都带 `no-store`，不会命中缓存，但也救不了没重建）。
- 各套脚本仍会自己清理端口与临时目录；`runall.py` 中途被强杀时，子进程的 Chromium 可能残留，
  下次跑前用 `Get-Process chrome | Where-Object { $_.Path -like '*playwright*' }` 看一眼。
