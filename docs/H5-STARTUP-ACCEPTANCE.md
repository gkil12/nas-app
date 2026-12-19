# H5 冷启动 / 刷新恢复验收（2026-12-08）

状态：本次修复完成并通过 H5 验收。保留工作区此前的收件、媒体播放、保存到手机、UI 与服务端改动；未重置工作区或提交混合改动。

## 问题与修复

原症状：页面 `onShow` 早于 `App.onLaunch` 的异步恢复完成，直接把此刻的空 `session.authClient` 当成最终结论；稍后 NAS 已连接，页面却仍停在「请先连接 NAS」或跳过首次数据加载。直接刷新文件页，等待 4 秒仍为零行，是此前的稳定复现。

- 启动链按 `settings.load → session.restore → connection.restore → tryAutoConnect → session.refresh` 执行，最后在 `finally` 打开一次性 `startupGate`。闸门表示「启动流程已结束」，真实失败仍要按实际连接和 API 结果展示。没有提前用历史 URL 构造可用客户端。
- 主 Tab、家庭内容和七个二级入口在启动完成后再读取客户端、身份、根目录与家庭配置。初次 `App.onShow` 不再与 `onLaunch` 重复探测和刷新配置；家庭配置首轮同步最终远端草稿，已有未保存编辑仍保留。
- 等待 12 秒后显示「正在连接 NAS，请稍候…」，订阅晚到的启动完成事件自动补载。离页 / 卸载同时取消订阅、使旧请求序号失效；每次等待后先检查序号，避免隐藏页面晚发请求或重新订阅。
- 修复媒体页启动 watcher 令加载状态卡住的问题；收件和我的页明确显示启动等待，避免恢复会话前闪出登录或未连接结论。
- 连接探测按配置共享同一轮任务；断开、更换配置后的旧探测 / 旧 ping 不能写回、复活连接或清除新任务。只改名称仍共享探测并保留新名称。
- 启动闸门保持纯 TypeScript，无 uni 依赖；已开启闸门的通知使用 Promise 微任务，兼容没有 `queueMicrotask` 的旧 WebView。

关键实现：[启动闸门](../client/src/core/ready.ts)、[二级页启动适配](../client/src/platform/startup.ts)、[App 启动序列](../client/src/App.vue)、[连接 store](../client/src/stores/connection.ts)。

## 验收结果

| 验证 | 最终结果 | 记录 |
| --- | --- | --- |
| 既有 `npm run verify` | 纯 TS 检查通过；主回归 **1268/1268**；Node 测试 **24/24**（收件 5 + 启动 19） | [日志](../.workbuddy/artifacts/startup-client-verify.log) |
| `npm run build:h5` | `DONE Build complete` | [日志](../.workbuddy/artifacts/startup-build-h5.log) |
| 真实 Chromium + 临时真实 NAS | **596/596，0 失败** | [完整 JSON](../.workbuddy/artifacts/readycheck-final.json) |
| 原有保存到手机链路 | 全部通过；`项目合同.pdf` **524288 B**、`试听.wav` **480044 B**，中文名、attachment、dl=1、唯一主按钮均保留 | [日志](../.workbuddy/artifacts/startup-savecheck.log) |
| 原有播放链路 | 全部通过；WAV 真实解码、签名直链 / Range、跨 Tab 迷你条持续播放 | [日志](../.workbuddy/artifacts/startup-playercheck.log) |

Node 26 的既有 `module.register()` 弃用提示不影响结果。额外运行的全量 `vue-tsc --noEmit -p tsconfig.json` 仍有 **8 条存量诊断**：Wot UI 4 条、`MediaPlayer` 1 条、`MediaSeg` 2 条、`_libcheck` 1 条；本轮启动文件没有诊断。该检查不在项目既有 `type-check` 中，本轮未修改这些组件或依赖；[完整诊断](../.workbuddy/artifacts/startup-vue-tsc.log)。

## 浏览器覆盖与证据

使用最终生产 H5 产物和真实 API，按响应内容校验 DOM。通过首帧前安装的 `MutationObserver` 检测短暂误提示，并用真实失败作阳性对照；前置 API 请求不计入页面加载次数。

- 看板、媒体、文件、收件、我的：各自直接冷启动与真实刷新；启动 ping / dirs 只跑一次，业务请求与 DOM 对应，无误报「请先连接 NAS」或错误身份提示。
- 浏览筛选、家庭设置、统计、设备、成员、重复文件、目录授权七个二级入口：保留参数，直接冷启与刷新均可完成实际首次加载。
- 将真实 dirs 响应延迟 **13200ms**：等待超过 **12s** 后自动恢复；五个 Tab 离页取消、超时后切走以及关键二级入口晚到恢复均有记录。
- 无 profile、错误 token、真实离线：仍展示真实失败；恢复网络后刷新可恢复。观察器能捕获对照错误，避免「观察器没工作所以全绿」。
- 家庭设置与内容页使用另建临时磁盘 / 随机端口的真实 NAS，真实写入可区分的非默认家庭配置并签发只读家庭设备 token；内容页不种管理员 session，核验真实 guest 身份。此夹具由脚本清理，既有共享 seed NAS 仅被读取。

逐条时序、接口状态、请求次数、DOM / 观察器证据见完整 JSON。空照片引擎保持真实「照片库还未启用」，不伪造媒体返回。

## 复跑与断点

客户端（PowerShell，工作目录 `client`）：

```powershell
$env:NODE_OPTIONS = ''
npm run verify
npm run build:h5
```

浏览器（工作目录为仓库根，沿用已有静态 H5 5199 与共享临时 NAS 59766；端口只代表本次会话）：

```powershell
$env:NODE_OPTIONS = ''
$env:PYTHONUTF8 = '1'
$env:PYTHONIOENCODING = 'utf-8'
$py = 'python'
& $py docs/ui-design/_shots/readycheck.py 5199 http://127.0.0.1:59766 test-token-do-not-reuse --report .workbuddy/artifacts/readycheck-final.json
& $py docs/ui-design/_shots/savecheck.py 5199 http://127.0.0.1:59766 test-token-do-not-reuse
& $py docs/ui-design/_shots/playercheck.py 5199 http://127.0.0.1:59766 test-token-do-not-reuse
```

跨会话先确认现存服务与端口，不能把历史端口当成仍在线的保证；要提供当前测试用临时 NAS URL / token。不要把测试 seed 凭据用于部署。

本修复可关闭。真实 MP4 解码与分享 / 移动 / 回收站已在本轮补齐并验收，见 [文件动作与真实 MP4 播放验收](./FILE-ACTIONS-ACCEPTANCE.md)。后续仍按既有断点推进：相册集与预览翻页、迷你条 seek / 跨冷启续听，以及 App/iOS 真机与 HEAD / materialize 边界。本轮的 Chromium 验收不替代真机验收；离线后不刷新、仅前台重连的跨页自动刷新属于另一项工作。
