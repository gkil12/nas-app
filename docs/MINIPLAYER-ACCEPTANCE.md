# 迷你条拖动 / 断点续听 / HEAD 验收

覆盖第十轮挂账的第 4、5、8 条：迷你条上的进度能不能拖、跨冷启动能不能续听、`media/open` 认不认 HEAD。
只动前端与一个路由注册，**没有新增接口**，也没碰既有的下载 / 签名 / 家庭配置逻辑。

## 做了什么

### 1. 迷你条的进度可以拖

- [MiniPlayer.vue](../client/src/components/MiniPlayer.vue)：进度条下方加一条 **24px 高的热区** `.mini-scrub`（`left/right: 0; bottom: 0; z-index: 2`）。
  2px 的条子按不准，24px 是指尖的最小可信尺寸。它在 `.mini-body` 之后声明，同层级下后者的点击被它接管 ——
  这就是「拖进度不会顺手把播放器展开」的实现方式，不靠 `@tap.stop` 猜。
- 拖动中**不边拖边 seek**，只显示预览时间（`.mini-tip` 盖住整条，`pointer-events: none`）。
  每帧 seek 会让音频上下文反复重新缓冲、听感是一串爆音；松手才 `player.seek()`，手指与数字仍然跟手。
- 命中与换算拆成纯函数 [scrub.ts](../client/src/shared/scrub.ts)：`trackOf(width)` 把可视轨道换算成
  `{left: 36, width: w - 72}`（14px 卡片内缩 + 22px 轨道内缩，两边各 36），`ratioFromX` 夹到 0–1，
  `secondsFromRatio` 再换成秒。这样单测可以只测算术，不测 DOM。

### 2. 跨冷启动续听

- [resume.ts](../client/src/shared/resume.ts)：一条续听点 = `{path, name, kind, position, duration, updatedAt}`。
  三个门槛写死在常量里：**短于 5 秒**不续、**离结尾不足 10 秒**不续（那是「听完了」）、**超过 30 天**不续。
  时钟回拨（`updatedAt` 在未来）也不认 —— 不然一次系统时间错乱会让记录永久有效。
- [player.ts](../client/src/stores/player.ts)：`persistResume(force)` 每 5 秒写一次，`pause` / `ended` / `seek`
  立刻强制写。为什么不是「只在暂停时写」：手机上最常见的退出方式是把 App 划掉，那时根本来不及暂停。
- 恢复（`restore()`）**只恢复成一条暂停的迷你条，绝不自动播** —— 冷启动突然放声音是这个产品最不能被原谅的失败方式。
  它还会先探一次 `mediaTicket`：`404` 说明文件被删了，把迷你条和续听点一起清掉（留一条点了没反应的条子，用户只会以为播放器坏了）；
  网络错误则保留，离线不等于文件没了。

### 3. `media/open` 支持 HEAD

三处必须同时改，少一处就还是 405：

| 位置 | 改动 |
| --- | --- |
| [media.js](../server/src/routes/media.js) `sendFile` | 200 / 206 分支在 `writeHead` 之后 `if (headOnly) return res.end()` —— **不建读流**，否则 HEAD 也会把整个文件读一遍 |
| 同上 路由注册 | `router.add('GET' \| 'HEAD', '/api/v1/media/open', openHandler)` 各注册一次（`router.match` 精确比对 method） |
| [index.js](../server/src/index.js) | 签名例外从 `=== 'GET'` 改成 `GET \|\| HEAD`，不然 HEAD 进不了签名分支，直接 403 |

## 踩到的坑

1. **`ensureAudio()` 可能是「没有音源的播放器」。** 冷启动续听的顺序是「先有 src 与位置，用户按播放才建上下文」，
   而赋值只写在 `sign()` 里 —— 于是 `play()` 静默无效：界面显示播放中、时间永远不动。
   现在 `ensureAudio()` 建好后补 `setSrc(src)` + `seek(position)`。
2. **验收不要用 `currentTime` 判断播放是否开始。** 恢复出来的迷你条带着 src，`seek(18)` 会让 `currentTime`
   立刻变成 18，`wait_for_function(currentTime > 17)` 在 `play()` 之前就满足了，于是「播放中」的断言假红。
   要等**文案**翻成「播放中」。
3. **`formatClock` 是 `m:ss` 不是 `mm:ss`。** 预览时间显示 `0:18`，脚本按 `00:18` 断言会红。
4. **哈希路由的 `page.goto` 是 no-op。** 上一轮停在「媒体」标签页时，`page.goto('#/pages/nas-files/index')` 不会换页，
   等 `.flr` 就超时。要换页得先回 `about:blank`（或直接 `page.goto(base + '#/...')` 从空白页进）。
5. **`clamp01` 别把 `Infinity` 当无效值。** 首版写 `!Number.isFinite(value) → 0`，于是「拖到屏幕外」会跳回开头。
   现在只拦 `NaN`，`±Infinity` 交给 `<=0` / `>=1` 夹住。

## 验收

`35/35` 通过（真实 Chromium + 脚本自建临时 NAS，只发 GET）：

- **拖动**：热区高 24px、宽 402 = 整条；`elementFromPoint` 命中的就是 `.mini-scrub`；
  拖动中出现 `0:18` 预览且播放头不动；松手后跳到 `18.0s`、进度条 `61.6%`、不误展开；位置立刻落盘。
- **续听**：刷新后迷你条回来、`音频 · 已暂停`、**没有 `<audio>` 元素**（证明没自动播）、进度 60%；
  按播放从 `18.02s` 继续（不是从头），文案转「播放中」，1.5 秒后到 `19.5s`。
- **切页**：再拖到 20%（`6.57s`）后切到「媒体」，迷你条仍在、播放从 `6.57 → 7.8` 继续。
- **HEAD**：`200` + 长度 `480044` + `audio/wav` + `accept-ranges: bytes`、正文 0 字节；
  `Range: bytes=10-19` → `206` + `content-range: bytes 10-19/480044`；越界 `416`；不带签名 `403`。
- **删除与关闭**：磁盘文件删掉后刷新，迷你条自行消失且续听点被清；点 × 关闭后再刷新也不复活。
- 浏览器只发 GET、无页面脚本异常、夹具（自建 NAS + 临时目录）自清理。

单元与接口层面：

- `client` `npm test`：node **52/52**（新增 `test/miniplayer.mjs` 8 条：坏记录拒绝、`name` 兜底、
  三个时间门槛的边界、`trackOf(375) = {left: 36, width: 303}`、`ratioFromX` 中点、`width: 0` / `NaN` / `Infinity`、越界秒数）。
- `server` `node test/media.mjs`：**48/48**（新增「③b HEAD」六条 + `HEAD + dl=1` 仍带 attachment）。

## 复跑

```powershell
# 先重建 H5（脚本自己起静态服务，不需要另外开 5199）
cd client; npm run build:h5

cd ..
$env:PYTHONUTF8 = '1'; $env:PYTHONIOENCODING = 'utf-8'
& python -B `
  docs/ui-design/_shots/minicheck.py --report .workbuddy/artifacts/mini-current.json
```

报告：`.workbuddy/artifacts/mini-current.json`（含每个检查项的 evidence、全部请求方法、拖动机制 `cdp`）。

## 边界（没验过的，不当验过）

- **只跑了桌面 H5 Chromium**。真机手指拖动的手感、iOS 上「从底部上滑」与拖动条的手势冲突都没验。
- **iOS 原生播放器会不会先发 HEAD**：服务端已经能答，但没有真机可验它到底发不发。
- **App 端续听**：`uni.createInnerAudioContext` 那条分支（`platform/audio.ts` 的 `fromUni`）在 H5 产物里根本不存在，
  冷启动续听只验了 DOM 那条路径；App 端 `seek()` 的时序（先 seek 后 play）没有真机证据。
- **续听只支持音频面板与视频组件共用的那一个 store**；多端同时播放、后台被系统回收后的恢复不在本轮范围。
- 续听点的 `path` 是虚拟路径，**改名/移动文件后旧记录会失效**（探测到 404 就清掉），不会自动跟随。
