# 应用图标与启动动画

图标是用户给的那张（戴铃铛、叼烟的表情版哆啦），启动动画按项目自己的「暖纸 + 衬线标题」
语言设计：原生启动图切进 H5 幕布时**是同一画面开始动**，不是换了个画面。

## 图标：一张原图，二十个文件

原图入库在 [`client/tools/app-icon/source.jpg`](<../client/tools/app-icon/source.jpg>)（640×640），
由 [`client/tools/gen-app-assets.py`](<../client/tools/gen-app-assets.py>) 一次生成全部尺寸：

```powershell
& python `
  -B client/tools/gen-app-assets.py
```

| 产物 | 尺寸 | 用在哪 |
| --- | --- | --- |
| `icon-{m,h,xh,xxh,xxxh}dpi.png` | 48 / 72 / 96 / 144 / 192 | Android 桌面、`manifest.json` |
| `icon-ios-*.png` | 20 至 1024 共 13 张 | iOS（`manifest.json` 的 `ios` 段）；全部 RGB 无 alpha，App Store 会拒带 alpha 的图 |
| `splash-*.png` | 480×762 至 1440×2510 共 4 张 | App 原生启动图 |
| `favicon-16/32.png`、`apple-touch-icon.png` | 16 / 32 / 180 | H5 标签页、添加到主屏 |

两个处理细节值得记住：

- **原图上下顶边**。直接塞进圆角会切掉额头和领口，所以缩放后四周留 4%（`ART_INSET=0.92`）。
- **白纸底转暖纸底**。原图椭圆外是 249 的"白纸"，直接放在 `#f1f4ea` 上会有一圈白边。
  生成器把 ≥243 的通道压成 `(253,252,248)`：白纸变成纸色，脸（最低通道约 215）不受影响。
  这条只影响接近纯白的像素，所以是安全的。

`splash-*.png` 的构图与下面的 H5 幕布逐项对齐：同一个纸色底、同一个 22.5% 圆角图标卡、
同一套「衬线标题 + 短横线 + 一行小字」。高度取「屏高 − 状态栏」，避免启动图在状态栏位置
出现接缝。

## 启动动画：`client/src/platform/bootSplash.ts` + `styles/boot-splash.css`

真 DOM，不是图片：图标卡、标题、短横线、小字分四拍进场，卡片背后一圈极淡的呼吸光。

时序（`MIN_VISIBLE_MS=850` / `MAX_VISIBLE_MS=2800` / `LEAVE_MS=300`）：

1. 挂载即淡入（180ms），图标卡 `scale(.94)→1` 落位，随后 2.6s 一次的呼吸；
2. 标题、短横线、小字依次上浮到位（约 1s 内做完）；
3. `startupGate.onOpen` —— 连接门一开就淡出。门开得早也**至少留 850ms**，不留就会"闪一下"，更像卡了；
4. 门迟迟不开（探测超时、启动链抛错）时按 `min(2800, READY_TIMEOUT_MS)` 兜底交棒，绝不长期盖着；
5. 用户先动手：任意 `pointerdown`/`touchstart` 立刻交棒，不再等那 850ms 的剩余部分。

**幕布不吞事件。** `.boot-splash` 是 `pointer-events: none`，点击直接穿到下面的页面
（此时页面已经渲染好了，只是被盖着）。监听也因此挂在 `document` 上，而不是幕布上 ——
挂在幕布上永远收不到。这条同时救了自动化：CDP 的 `Input.dispatchTouchEvent` 按坐标派发、
不做命中检测，幕布若吃事件，脚本的第一次触摸就丢了。

配色全部走 `--boot-*` 局部变量、默认值取令牌兜底值，因为启动动画跑在 Pinia 初始化之前，
那时 `html[data-th]` 还没写上去。`prefers-reduced-motion: reduce` 下不播任何位移与脉冲，
只留淡入淡出；`html[data-mat='simple']`（性能档）去掉投影与脉冲。

`?nosplash=1` 直接进最终界面，截图和自动化要用。

## 验收

```powershell
npm --prefix client run build:h5
$env:PYTHONUTF8='1'; $env:PYTHONIOENCODING='utf-8'
& python `
  -B docs/ui-design/_shots/bootcheck.py --report .workbuddy/artifacts/boot-current.json
```

[`docs/ui-design/_shots/bootcheck.py`](<ui-design/_shots/bootcheck.py>) 自建随机端口静态服务 → 真 Chromium：
**32/32 通过**。它读的是活的 DOM 与算出来的样式，不看截图猜：

- ① 幕布出现、几何盖满视口、`animationName` 不是 `none`（静态图不算动画）、图标真画上去、水平居中偏差 <2px
- ② 标题与说明是同一套文案；点一下就交棒（实测 967ms，自然路径 1298ms）
- ③ 门开后 1298ms 内摘除；连不上的 NAS 慢启动时 3186ms 交棒，不超 2.8s 上限
- ④ 摘除后 DOM 里不残留全屏层（残留会吃掉 App 端触摸），且幕布底下不是白板
- ⑤ 冷启动无脚本异常；`?nosplash=1` 直接是最终界面
- ⑥ 减弱动态效果下不播动画仍会摘除
- ⑦ 图标尺寸/无 alpha/启动图尺寸与底色、构建产物里 favicon 200、`index.html` 声明 favicon 与 theme-color

成片：[`boot-splash.png`](<ui-design/_shots/boot-splash.png>)（390×844@2x，成帧时刻截取）。

## 边界

- 只验了 H5 Chromium。App 端图标与原生启动图要**重新打包**才生效（`npm run build:app` 之后），
  本轮没有真机验证。
- iOS 图标要求"不留透明、不能用圆角"—— 生成器给的是方图无 alpha，圆角由系统裁。
- 原图是用户提供的第三方素材（表情包形象），仅作个人项目的应用图标使用；要商用需自行确认授权。
