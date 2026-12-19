# 组件来源决策 · 别再手写库里已有的东西

**适用：** `client/`（uni-app 3 + Vue3 + TS，编译到 H5 与 App）与 `docs/ui-design/prototype.html`（设计稿）
**结论一句话：** 行为与无障碍交给 `@wot-ui/ui`（wot-ui v2），**外观只走令牌桥接**，只保留三件品牌自研件（玻璃导航、滑动胶囊、分块网格）。

---

## 0 一页速览

| 问题 | 结论 |
| --- | --- |
| 用什么 | `@wot-ui/ui@2.5.1`（Vue3 + TS 原生、80+ 组件、H5/App/小程序全端、CSS 变量主题）+ `sass@1.108.2`（库是 SCSS 写的） |
| 怎么引 | npm 安装 + `pages.json` 的 `easycom` 自动引入（`^wd-(.*)`）。**不手工 import**，否则 21 个页面要逐个改 |
| 长什么样 | 由 `client/src/styles/wot-bridge.css` 把 `tokens.css` 翻译成 `--wot-*` 语义变量。库的默认蓝、默认 4/10px 直角在这里被换成本产品的青绿与胶囊 |
| 谁还自研 | 玻璃底部导航、滑动胶囊、`ChunkGrid`/`PickGrid`、刊头。理由只有一条：**库没有，且它承担品牌识别** |
| 怎么验 | `npm run build:h5` 为绿 + `docs/ui-design/_shots/libbridge.py` 四条断言（组件渲染数、按钮底色、进度条非库蓝、文字色） |

**判据（以后每个控件先过这一条）：** 这个控件的行为（手势、焦点、滚动锁、动画、无障碍属性）超过 50 行吗？超过就先用库；没超过，再问它是不是品牌件。

---

## 1 三篇材料各取什么

### 1.1 《2026 年 5 款开源 AI 前端 UI Skills》→ 取「约束清单」，不取「新工具链」

文章讲的是 UI Skill：以 `SKILL.md` 形式注入编码 Agent 的设计评审清单（色彩对比度、间距节奏、动画只许 `transform/opacity`、反模式黑名单），并强调它**不是组件库**。

- 取：**「约束要写成可校验的判据」这个做法**。本项目已经等价实现了——`_shots/shot.py`（22 屏零溢出）、`verify.py`（交互全链 + console 0 报错）、`themed.py`（96 项对比度 ≥4.5）、`navcheck.py`（胶囊几何与三档材质）。这些比"读完记住要好看"可靠得多。
- 取：**反模式黑名单**。落到 `design-system.md §9`，新增三条（见 §6.4）。
- 不取：`ui-skills` / `npx ui-skills start` 这套 CLI。它解决的是"多套 Skill 互相冲突"，本项目只有一个设计系统，加一层调度器只会多一份要维护的配置。
- 不取：把 UI Skill 的理念当成"AI 会自己变好看"。原文自己也说清了——**Skill 只约束下限**。

### 1.2 掘金《最全的 UI 库集合》（2020）→ 取「按端分类」的方法，库名全部作废

这篇的库（Element / iView / layui / mint-ui / muse-ui / FrozenUI …）是按 2020 年的 Vue2 + PC 时代列的，对本项目**一个都用不了**。真正有价值的是它的分类法：**先定端，再定库**。这一条决定了本文件的写法——先去查 `client/package.json` 的编译目标，再去比库。

> 顺带一个反面教材：这篇把 Vant 列在"移动端常用"，但 Vant 只覆盖 H5。本项目要出 App，选它等于把补丁留到发版前。

### 1.3 知乎《让 AI 学会审美，2026 年 12 个热门开源 UI 组件库》→ 取「选型维度」，12 个库里 10 个直接淘汰

文章给的是选型矩阵（完全掌控 / 开箱即用 / 企业稳定 / 视觉冲击），逻辑是对的，但清单几乎全是 React：

| 库里提到的 | 本项目 | 为什么 |
| --- | --- | --- |
| shadcn/ui、Radix UI、Headless UI、React Bits | 淘汰 | React + 需要真实 DOM，uni-app 的 App 端没有 |
| MUI、Mantine、Chakra、HeroUI、Fluent UI、React Bootstrap | 淘汰 | 同上，且都是桌面密度 |
| Ant Design（Vue 版）/ Element Plus | 淘汰 | 中后台桌面组件，触控密度与字号体系跟手机端相反 |
| daisyUI、Tailwind 生态 | 不引入 | 视觉已由 246 行令牌驱动；再叠一层 utility class 就是第二份真相，且与 easycom/条件编译叠加后调试成本不可控 |

它最有用的不是名单，是那句「**选错了，后期改起来会很痛苦**」——所以下面先把硬约束摆出来，再选。

---

## 2 硬约束（决定了可选项只有 4 个）

| 约束 | 事实 | 推论 |
| --- | --- | --- |
| 运行时 | `@dcloudio/uni-app 3.0.0`，编译目标 `dev:h5` / `dev:app` | 任何依赖 `document`、DOM 事件、CSS-in-JS 注入的库直接出局 |
| 类型 | `npm run type-check` 只查 `.ts`（`tsconfig.node.json` 的 include 不含 `.vue`） | 库必须自带 `.d.ts`，否则组件传参错到运行时才炸 |
| 引入方式 | 21 个页面，全部 `navigationStyle: custom`，无统一 layout 层 | 必须能 **easycom 自动引入**；逐页手工 import/注册等于给 21 个文件加样板 |
| 视觉 | `tokens.css` 246 行 + `glass.css` 994 行，四套色板 × 明暗 × 低动效 | 库必须能**只换皮不换行为**，否则等于把设计系统推倒 |
| 已有自研 | 9 个组件、994 行 | 换库是为了**删代码**，不是为了再包一层 |

---

## 3 候选与实测

| | `@wot-ui/ui` **2.5.1** | `wot-design-uni` 1.14 | `uni-ui` | `uview-plus` |
| --- | --- | --- | --- | --- |
| Vue3 + TS | 原生 TS，导出 `ConfigProviderThemeVars` 等类型 | 原生 TS | 基础声明 | 类型偏弱 |
| 多端 | H5 / App / 9 类小程序 | 同上 | 官方，最稳 | 微信/H5 成熟，个别组件需调 |
| 主题机制 | 三层 token（基础/语义/组件），全走 CSS 变量 | CSS 变量（`--wot-color-*`） | 几乎无，需自写 CSS | SCSS 变量为主 |
| 直接命中本项目的组件 | `popup` `image-preview` `video-preview` `upload` `segmented` `switch` `progress` `skeleton` `empty` `cell` `drop-menu` `calendar` `search` `form` `toast` `dialog` | 同（少 `segmented` 等同名实现版本差异） | 约 30 个基础件，无弹窗/徽标体系 | 组件最多，视觉偏厚重 |
| 结论 | **采用** | 备选（v1 稳定但主题变量是另一套，且 v2 已是官方主推） | 只在 wot 缺位时补 | 不采用 |

**为什么不"两个都上"：** 两套主题变量体系同时存在，就会出现"这个按钮为什么是 v1 的蓝"这种谁也答不上来的问题。配件只能用**无样式**的（图标、日期计算），不能再用另一套皮肤。

---

## 4 落地接线（四步，已提交）

| 步骤 | 文件 | 内容 |
| --- | --- | --- |
| ① 装 | `client/package.json` | `@wot-ui/ui@2.5.1`；devDeps 加 `sass@1.108.2`（库的 SCSS 要求 >1.78） |
| ② 自动引入 | `client/src/pages.json` | `easycom.custom: { "^wd-(.*)": "@wot-ui/ui/components/wd-$1/wd-$1.vue" }`；`autoscan` 保持 true |
| ③ 类型 | `client/tsconfig.json` | `types` 加 `"@wot-ui/ui/global"`（Volar 里 `<wd-button>` 有提示） |
| ④ 换皮 | `client/src/styles/wot-bridge.css` + `App.vue` 里 `@import` | 令牌 → `--wot-*` 映射、形状修正、简化档关动画 |
| ⑤ 静音 | `client/vite.config.ts` | `css.preprocessorOptions.scss.silenceDeprecations: ['legacy-js-api']`：构建从 12 条弃用警告降到 0，**只静音警告不改行为**（uni-app 自己还在用旧 API，切 `modern-compiler` 风险更大） |

---

## 5 令牌桥接：一张翻译表，三条坑

### 5.1 映射表（`tokens.css` → `--wot-*`）

| 库语义变量 | 本项目令牌 | 用在哪 |
| --- | --- | --- |
| `--wot-primary-1` | `--primary-soft` | plain / soft 按钮底、选中行底 |
| `--wot-primary-2 … -5` | 主色往白里调 18/32/50/72% | 浅底、描边、禁用 |
| `--wot-primary-6` | `--primary` | 实心按钮、选中态 |
| `--wot-primary-7` | 主色压暗 84% | 按下态 |
| `--wot-primary-8 … -10` | 主色压暗 70/55/40% | 深面强调 |
| `--wot-danger-main` / `-surface` | `--danger` / `--danger-soft` | 删除、撤销授权 |
| `--wot-warning-main` | `--warn` | 待备份、额度将满 |
| `--wot-success-main` | `--primary` | 已连接 / 已完成（§2.1 的语义分工） |
| `--wot-text-main` / `-secondary` / `-auxiliary` | `--text` / `--sub` / `--muted` | 三级文字 |
| `--wot-border-main` / `-light` / `--wot-divider-main` | `--glass-brd` / `--hair` / `--hair` | 细线 |
| `--wot-radius-small/main/large/extra-large/full` | `--r-sm/-md/-xl/20px/--r-pill` | 点元素 999、面元素 16/13/10 |
| `--wot-typography-body-font-family` | `--font` | 系统字体栈 |

### 5.2 四条实测坑（每条都真的踩到了）

1. **只覆盖 `--wot-primary-6` 不够，必须给满 10 级色阶。**
   库内部 `$primary-6: var(--wot-primary-6, $blue-6)`，但 plain/soft 用的是 `$primary-1`。只换 `-6`，结果是"实心按钮变青绿、浅底按钮还是蓝"——最难查的那种半生效。
2. **uni-app 会把组件样式编译成 `.wd-x[data-v-****]`（特异性 0,2,0）。**
   `App.vue` 里的全局样式只有 (0,1,0)，**写在前面写在后面都输**，表现是"这个文件改了但页面毫无变化"。桥接里形状修正必须叠到 (0,3,1)：`page .wd-segmented.wd-segmented`。不用 `!important`，因为会把组件内部层级一起拍平。
3. **`color-mix()` 前面必须写一条等价 hex 兜底。**
   老 Android WebView 不认 `color-mix`，后一条声明整条失效，会退回**库默认蓝**而不是退回上一条。桥接里每个 `color-mix` 都是 hex 在前、mix 在后。
4. **深色下 `--primary-dark` 是"文字色"，不能当 `-7`（按下态）。**
   它在深色底上会变浅（`#7fe0cf`），拿去做按下态会发白发亮。深色档里 `-7` 直接等于 `--primary`。

### 5.3 形状修正（只改形状与底槽，判据写死在注释里）

实测库默认 vs 本产品：分段控件 **364×36 / radius 10px / 底槽 `#F2F3F5`** → 在纸面卡片上就是一个"灰底方格"，跟胶囊导航不是一家人。桥接后：`radius 999px` / 底槽 `--track`（`rgba(148,163,184,.26)`）。标签同理，36×24 圆角从 10px 改到 999。

> 这一段只允许出现 `border-radius` / `background` / `box-shadow`。一旦要写 `padding`、`flex`、`display`，就说明该用组件变量，或者该自研了。

**唯一的例外（2026-12-08 落地时追加）**：`.mseg` 那一段允许写高度、内边距与排列。
库的 `wd-segmented` 形状写死在 `index.scss`（药丸底槽 + 项内边距），没有任何变量能表达
「32px 高的 8px 凹槽 + 7px 选中块」。选择只有两个：在 `.mseg` 覆盖四条声明，或自研一个 80 行控件。
前者维护面更小，所以破例——但破例只准发生在**带命名空间前缀的类**上（`.mseg`），
不许写成 `page .wd-segmented { height: 32px }` 这种全局改写。

---

## 6 组件来源清单（22 屏逐项定归属）

### 6.1 直接用库（含映射）

| 界面里的东西 | 现在 | 换成 | 省掉的手写量 |
| --- | --- | --- | --- |
| 邀请码弹层外壳（遮罩/上滑/滚动锁/安全区/Esc） | `InviteSheet.vue` 自绘 `.mask` + `.sheet` | `wd-popup`（`position="bottom"`，`root-portal`） | 465 行里约 120 行是外壳 |
| 照片查看器（双指缩放、滑动翻页、双击归位） | 尚未实现 | `wd-image-preview` / `useImagePreview` | 自研≈几百行手势代码 |
| 视频播放层 | 尚未实现 | `wd-video-preview` | 播放器控制条 |
| 选片进度 / 队列重试提示 | `uni.showToast` 与自写文案混杂 | `wd-toast` / `useToast` | 统一口吻与位置 |
| 破坏性确认（作废邀请、撤销设备） | 自写按钮行 | `wd-dialog` / `useMessage` | 焦点与遮罩 |
| 照片/视频/音乐分段 | **已接入**：`components/MediaSeg.vue` = `wd-segmented` + `#label` 插槽（图示与数量走 `option.payload`），形状修正在 `wot-bridge.css` 的 `.mseg` 段 | `wd-segmented` | 每处 30+ 行 |
| 设置开关 | `PillSwitch.vue` 自绘 | `wd-switch`（50.8×30，接近现有 48×28） | 34 行 |
| 进度条 | `ProgressBar.vue` + `.prog` 15 行 CSS | `wd-progress`（`stroke-width=8`） | 15 行 CSS + 3 处调用 |
| 「我的」设置列表 | `.rows` 手写 | `wd-cell` / `wd-cell-group`（高 44） | 每行 8–10 行 |
| 诊断折叠区 | `<view>` + 展开状态 | `wd-collapse` | 折叠动画与 aria |
| 按日期筛选照片 | 尚未实现 | `wd-calendar` | 日历网格 |
| 连接 NAS 的地址/端口输入 | 自写 `input` | `wd-input` + `wd-form`（校验） | 校验与错误态 |
| 状态徽标 / 类型标签 | `.tag` 手写 | `wd-badge` / `wd-tag` | — |
| 加载中 | `Skeleton.vue` | 评估后**保留**（见 6.3） | — |

### 6.2 定制库（换变量/换形状，不换结构）

分段控件底槽与圆角（全局药丸档 + `.mseg` 的 32px 凹槽档）、标签与徽标圆角、开关尺寸与关闭态底色、进度条的两态色（`--info` 进行中 / `--primary` 完成——**库默认只有 primary，必须显式传 `color`**，否则"进行中"会被画成青绿，与 §2.1 的语义分工冲突）。

### 6.3 自研（三条，理由是"库没有且承担品牌识别"）

| 件 | 为什么不自研不行 |
| --- | --- |
| 底部玻璃导航 + 滑动胶囊 | iOS 26 那套液态玻璃（22px 模糊 + 顶缘高光 + 三帧 `scaleX` 拉伸）不是任何库的组件；`wd-tabbar` 只能给"选中项换色"，给不了胶囊位移 |
| `ChunkGrid` 分块网格 | 把"断点续传"画成 20×N 个格子，是产品特有的表达，库无对应物 |
| `PickGrid` 选片网格 + 刊头 | 与相册手势、长按多选、宋体刊头绑定，属品牌件 |

**播放链路又添两件（2026-12-08，同样是自研）：**

| 件 | 为什么不交给库 |
| --- | --- |
| `components/MediaPlayer.vue` | 全屏视频层 + 贴底音频卡，是两套形态共用一个 store。库的播放器是"一个走马灯式视频组件"，给不了"收起成迷你条、切标签页不断播" |
| `components/MiniPlayer.vue` | 与导航**同宽同圆角、间距 8px** 是几何约束，`wd-*` 里没有悬浮迷你条这种东西 |

配套 `stores/player.ts` 与 `platform/audio.ts`。后者不是"多一层抽象"：
`uni.createInnerAudioContext()` 在本项目的 H5 产物里**不存在**（bundle 里搜不到这个符号），
调用它是运行时 TypeError，而 App 端没有 DOM。两端能力互补，只能运行时探测。

**另两个评估后保留、但改成"借变量不借结构"：**
- `EmptyState`：`wd-empty` 只给"插图 + 一句描述"，没有"标题 + 说明 + 唯一 CTA"的三段结构（§1.3 要求每张卡只突出一个主动作）。保留自研壳，可选借 `wd-empty` 的线稿插图。
- `Skeleton`：库的是"满宽两行 bar"，本产品要"头像块 + 标题 + 62% 副行"，行数还要跟真实内容对齐（避免加载完成时页面跳一下）。保留自研，颜色对齐令牌。

### 6.4 反模式黑名单（新增三条，进 `design-system.md §9`）

1. **不要为了"库长不一样"重写组件。** 先查组件级变量，再查语义变量，最后才考虑 `border-radius` 这类形状修正；三步都走不通，才允许自研。
2. **不要在一个控件里混两套皮肤。** 用了 `wd-*` 的控件，它的颜色必须来自 `--wot-*`（即令牌），不许在页面里写死 hex。
3. **不要用第二套原子类体系（Tailwind/daisyUI）。** 令牌已经是唯一真相，第二套会让"为什么这个 12px 那个 14px"重新变得无法回答。

### 6.5 现有 9 个自研组件逐个判：哪些能换

代码量按 `.vue`（script/template/style 三段）**加** `glass.css` 里为它服务的类块统计——只数 `.vue` 会低估：
`TabBar.vue` 只有 62 行，但 `.tabbar`/`.tab` 在 `glass.css` 里还占 52 行。

| # | 组件 | 代码量 | 它自己实现的到底是什么 | 库对应物 | 判定 | 代价 / 会丢什么 | 风险 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | `ProgressBar` | 15 + 21 = **36** | 8px 胶囊轨 + 两态色（`--info` 进行中 / `--primary` 完成）+ 10px 弥散光晕 | `wd-progress`（`stroke-width` / `color` / `track-color`） | ✅ **换** | 光晕（`box-shadow`）库没有，要么在桥接里补一条，要么放弃；**必须显式传 `color`**，否则"进行中"被画成青绿 | 低 |
| 2 | `PillSwitch` | 34 + 33 = **67** | 48×28 胶囊轨 + 24px 旋钮 + 按压 `scale` + `aria-checked` | `wd-switch`（`size` 是 em 数值，可调；`--wot-switch-color-*` 可换色） | ✅ **换** | 几何从 48×28 变 50.8×30（默认），要么接受，要么用 `size` 微调；关闭态轨道色要覆盖 `--wot-switch-color-inactive-bg` | 低 |
| 3 | `AppHeader` | 64 + 53 = **117** | 自绘页头：状态栏高度占位、返回胶囊（无上一页时兜底 `reLaunch` 回概览）、右侧 emoji 动作、副标题 | `wd-navbar`（`title` / `leftArrow` / `rightText` / `safeAreaInsetTop` / `fixed` + 插槽） | 🟡 **可换**（单独一轮） | 副标题要进 slot；emoji 动作改走 `rightText` 或插槽；`getCurrentPages()` 那个兜底必须搬进 `@left-click`，不能丢（冷启动直达二级页时它是唯一出路）；宋体刊头若落在页头里要另包一层 | 中 |
| 4 | `InviteSheet` | 465（其中 shell 约 **45**：`.mask`+`.sheet` 样式，居中卡片） | 业务状态机 229 行（码生成 / 倒计时 / 成员加载 / 作废 / 复制 / busy-made-error 三态）+ 居中卡片外壳 | `wd-popup position="center"`（+ `wd-qr-code` 可替掉 `qrcode-generator`） | 🟡 **换外壳** | 拿到滚动锁 / 进出场动画 / 层级 / 安全区；居中卡片的圆角与底色要用 `custom-style` 对齐；**229 行业务一行不动** | 中（主流程） |
| 5 | `Skeleton` | 42 + 60 = **102** | 头像块 + 标题 + 62% 副行，行数由调用方按真实内容给（防加载完成时跳动），1.4s 呼吸 | `wd-skeleton`（满宽 N 行 bar） | ❌ **不换** | 换＝丢掉"与真实内容同构"这件事，加载完页面会跳一下 | — |
| 6 | `EmptyState` | 57 + 33 = **90** | 插图 + 标题 + 说明 + **唯一 CTA**，5 种语义各给不同下一步 | `wd-empty`（插图 + 一句描述，无 CTA） | ❌ **不换壳** | 库缺三段结构与动作按钮（§1.3）；最多借它的线稿插图 | — |
| 7 | `TabBar` | 62 + 52 = **114** | 22px 模糊玻璃 + 顶缘高光 + 落地影、选中项**滑动胶囊**（WAAPI 三帧拉伸）、按模式 3/4 项 | `wd-tabbar`（切页 + 选中换色） | ❌ **不换** | 库给不了玻璃与胶囊位移；这是品牌识别件 | — |
| 8 | `ChunkGrid` | 91 + 34 = **125** | 分片状态可视化：超上限按比例抽样、保守判"未完成"、图例与"片/块"文案 | 无（`wd-progress` 只能画一条） | ❌ **不换** | 换＝丢掉抽样算法（61 行 script）与"断点续传看得见"这个产品表达 | — |
| 9 | `PickGrid` | **164** | 九宫格选片：长按预览、右上圆形勾选、视频时长角标、负 margin + `padding-top:100%` 的老 WebView 兼容写法 | 无（`wd-upload` 是上传列表，不是选片网格） | ❌ **不换** | 选择动作可改走 `uni.chooseMedia`/`wd-upload`（**行为层借用**），但网格本身保留 | — |

**清单之外的三个轮子**（不在 9 个组件里，但在 `glass.css`，同样该算清）：

| 类块 | 行数 | 库对应物 | 判定 |
| --- | --- | --- | --- |
| `.seg` / `.seg .item` / `.on` | 34 | `wd-segmented`（已桥接） | ✅ 换（3 处调用，改完删这 34 行） |
| `.btn` / `.ghost` / `.sm` / `.btnrow` | 62 | `wd-button`（已桥接） | 🟡 **部分换**：次要按钮用库；主 CTA 的"14px 下沉投影 + 内高光"是纸面体系的一部分，留自研壳 |
| `.mask` / `.sheet` | 0（在 `InviteSheet` 内） | `wd-popup` | 跟随第 4 项一起换 |

**量化结论：** 自研总量 ≈ **994（9 个 `.vue`）+ 320（`glass.css` 配套）≈ 1314 行**；
可换可删 ≈ **36 + 67 + 117 + 45 + 34 ≈ 299 行，约 23%**；其余 **77% 是业务可视化与品牌件**，换库即失真。
这就是"不是所有轮子都值得换"的答案——换的目的从来不是"消灭自研代码"，是**只把行为交给库、把品牌留给自己**。

**建议顺序（按"风险 ÷ 收益"排）：**

1. **立刻**：`ProgressBar` → `wd-progress`、`PillSwitch` → `wd-switch`、`.seg` → `wd-segmented`。三件都只动样式与一处调用，改完跑 `libbridge.py` + 单测即可回滚。
2. **单独一轮**：`AppHeader` → `wd-navbar`。必须先真机对一遍 App 端状态栏高度与冷启动返回兜底——这两件在 H5 上看不出来。
3. **跟随弹层重构**：`InviteSheet` 外壳 → `wd-popup`（顺手评估 `wd-qr-code` 替掉 `qrcode-generator` 依赖）。
4. **写明不换**：`TabBar` / `ChunkGrid` / `PickGrid` / `Skeleton` / `EmptyState`——理由已在上表，改设计时别再有人提议"统一换库"。

---

## 7 分阶段替换（不搞全量重写）

**顺序以 §6.5 的建议为准**（按"风险 ÷ 收益"排：先三件低风险样式件，再单独一轮页头，弹层跟随重构）。

| 阶段 | 范围 | 验收 |
| --- | --- | --- |
| **P0** | `ProgressBar` → `wd-progress`、`PillSwitch` → `wd-switch`、`.seg` → `wd-segmented` | `libbridge.py` + 单测 1247 全绿；三页截图无肉眼差 |
| **P1** | `InviteSheet` 外壳换 `wd-popup`（业务逻辑一行不动：码生成、倒计时、作废、复制） | 邀请链路 `verify.py` 全通；弹层开关无跳动 |
| **P2** | `AppHeader` → `wd-navbar`（真机验 App 端状态栏与冷启动返回兜底） | 三端页头高度一致；无上一页时仍能回概览 |
| **P3** | 照片查看器接 `wd-image-preview`（真机验双指缩放与滑动冲突） | 缩放手势不与页面滚动打架 |

**不做：** 不重写 21 个页面、不大改 `glass.css`（它承载纸面体系）、不追 uni-app x 版本。

---

## 8 验收怎么跑

```bash
# ① 构建（这是唯一能证明 easycom + sass + 桥接都通了的一步）
cd client && node node_modules/@dcloudio/vite-plugin-uni/bin/uni.js build   # DONE Build complete，0 条 DEPRECATION

# ② 类型与单测
node node_modules/typescript/bin/tsc -p tsconfig.node.json --noEmit        # 0
node test/run.ts                                                           # 1247 / 1247

# ③ 桥接与皮肤（需要先起静态服务指向 dist/build/h5）
cd dist/build/h5 && python -m http.server 5199
cd docs/ui-design/_shots && python libbridge.py 5199
# OK  组件库桥接生效，截图：_shots/lib-bridge.png

# ④ 导航 / 文件库 / 三段控件（喂真数据，空态验不了一行六字段排得对不对）
cd client && node --import ./test/register.mjs ../docs/ui-design/_shots/seed-nas.ts   # 打印 SEED {...}
cd docs/ui-design/_shots && python navfiles.py 5199 <seed baseUrl> <token>

# ⑤ 播放链路：服务端（安全）与客户端（真解码）各一支
cd server && node test/media.mjs        # 42/42：签名篡改 / 越权 / 穿越 / 过期 / 收回目录即时失效 / 下载头
cd docs/ui-design/_shots && python playercheck.py 5199 <seed baseUrl> <token>
# 全部通过：音频 currentTime 在走、直链 206、迷你条切页不断播

# ⑥ 保存到手机：浏览器下载器真的接到文件，文件名与字节数都对
cd docs/ui-design/_shots && python savecheck.py 5199 <seed baseUrl> <token>
# 全部通过：项目合同.pdf 524288 字节、试听.wav 480044 字节，主按钮层级正确
```

**四支脚本各自能证什么、不能证什么**（别让绿勾骗自己）：

| 脚本 | 证得了 | 证不了 |
| --- | --- | --- |
| `server/test/media.mjs` | 签名、过期、越权、路径穿越、Range 语义、下载头（`attachment` / `filename*` / 头注入） | 解码、播放器 UI |
| `navfiles.py` | 导航几何、三段控件几何、真实目录行 | 播放、滚动性能 |
| `playercheck.py` | 音频真解码、视频直链与 206、迷你条跨页存活 | **真视频解码**（本机无 ffmpeg，样本是填充字节） |
| `savecheck.py` | H5 浏览器下载真的落盘（文件名、字节数）、`dl=1` 与 `attachment`、主按钮只有一颗 | **App 端的相册写入**（`saveImageToPhotosAlbum` 需要真机权限弹窗） |

`libbridge.py` 断言四件事（都是"看不出来但会错"的）：
组件渲染数量非 0（auto-import 失败时是 0 而不是报错）、实心按钮底色 `rgb(14,156,138)`、进度条不是库默认蓝 `rgb(28,100,253)`、标题色等于 `--text`。

**对照页** `client/src/pages/_libcheck/index.vue`（临时验收页，随合并下线）：一屏把 10 个候选组件的"换皮后"形态摊开，用来判断"库组件放在纸面卡片里像不像一家人"。

---

## 9 一句话交接

> 库里有的，别写；库里没样子的，**改变量**；变量改不了的，先问它是不是品牌件；是品牌件，才允许自研——并且要在 `design-system.md` 里写下理由。
