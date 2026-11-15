# 批次一「止血与体面」· 交付与风险报告

> 生成时间：2026-10-12 10:47 · 本文件为本会话产物，未被其它写入者覆盖过。
>
> ⚠️ **先看第 3 节。本工作区存在并发写入，`docs/UPGRADE-PLAN.md` 已被反复回退。**

---

## 1. 一句话结论

批次一**已完成并通过全量回归**（服务端 252、客户端 866、两条类型检查 exit=0）。
但本次排查过程中确认：**同一棵工作树上有另一个写入者在活动**，
`docs/UPGRADE-PLAN.md` 里我写的内容已被两次回退。**批次二/三建议暂缓**，见第 3、4 节。

---

## 2. 批次一交付清单

### 2.1 数据安全

| 项 | 做了什么 | 证据 |
| --- | --- | --- |
| **D1 令牌不进日志** | 启动日志只打 `tokenPrefix` + `************（已隐藏）`；`README.md` / `server/README.md` 改指向 `cli.js token` | `server/src/index.js` 命中「已隐藏」 |
| **D1 权限收紧** | 新增 `harden()` / `hardenDb()`：data 目录 `0700`、`token.txt` `0600`、`tmp` `0700`（分片里是用户文件明文）、`meta.db` 及 `-wal`/`-shm` `0600`。`meta.db` 由 `start()` 补一次——SQLite 懒创建，配置加载时它还不存在 | `server/src/config.js` 命中 `export function hardenDb` |
| **B3① settings 提权** | `requireRoot(ctx)` 收敃成**唯一实现**（删掉 `routes/tokens.js` 里的副本），`POST /api/v1/settings` 加校验；GET 保持开放（客户端要显示当前策略） | `routes/tokens.js` 内 `function requireRoot` = **0**；`routes/files.js` 命中 `requireRoot(ctx)` |
| **D13 忽略规则** | `data-test/` → `data-test*/`，补 `data-cfgtest*/`、`client/.tmp-test-srv-*/` | 根 `.gitignore`、`server/.gitignore` |
| **D13+ 测试现场不再泄漏**（本轮新修） | `e2e.mjs` 的 `bootExtra()` 每跑一次留两个 `data-test-extra-*`，**从来没人删**（收尾只清 `data-test` 与 `data-test-tls`）。同时 `kill()` 只发信号**不等子进程退出**，紧接着的 `rm` 因 SQLite `-wal/-shm` 被占用而失败，又被 `.catch(() => {})` 吞掉——`data-test` 每跑一次也留 2.5 MB | 见 2.3 |

### 2.2 UI / 体验

| 项 | 做了什么 | 证据 |
| --- | --- | --- |
| **A1 磨玻璃真机降级** | `.perf-low` 这个类**从写下那天起就没被挂上过**。新增 `shared/perf.ts`（判据 + `ScrollPerfGate`）、`platform/perf.ts`、`stores/appearance.ts`，类挂在 `document.body`（自定义属性会继承，不必在 13 个页面各写一次 `:class`——那种写法一定会漏页）。me 页加「外观：自动 / 完整 / 简化」 | `App.vue` 冷启动首句 `appearance.init()`；`me/index.vue` 命中 `perfOptions` |
| **A2 安全区** | 补 `--safe-b` / `--tabbar-h` / `--tabbar-gap` / `--tabbar-space`；album 的硬编码 `bottom: 75px` 换成 `var(--tabbar-space)`。H5 下 `--safe-b` 为 0，calc 算出来与旧常量**逐值相等 → 布局零位移** | `glass.css` 命中 `--safe-b` ×3 |
| **A4 文案星号** | ℹ️ **缺陷是真的**，但**不是本会话修的**：另一个写入者在 10:25:49 亚秒级同时改掉 6 个页面。本会话先前误判为「伪问题」，已更正 | 见第 3 节 |

### 2.3 新增可复用验证脚本

| 脚本 | 作用 |
| --- | --- |
| `client/tools/visual-check/layout-check.py` | 断言 `.tabbar` bottom=`8px`、`.foot` padding-bottom=`16px`、相册 foot bottom=`75px`——**与改动前的硬编码常量逐值相等**。仓库不是 git 仓库，拿不到改前状态，用「计算值 == 旧常量」代替前后 diff |
| `client/tools/visual-check/perf-check.py` | 真浏览器点一遍 A1：手选简化 → body 挂 `perf-simple` + `backdrop-filter: none`；手选完整 → 还原 `saturate(1.85) blur(20px)`；滚动中挂 `perf-low`、停手 400ms 摘掉 |

### 2.4 回归结果（**现跑，10:44–10:46**）

| 项目 | 数字 |
| --- | --- |
| 服务端 · 配置层 | **35 / 35** |
| 服务端 · 端到端 | **217 / 217** |
| 客户端 | **866 / 866** |
| `tsc -p tsconfig.node.json --noEmit` | **exit 0** |
| `vue-tsc --noEmit -p tsconfig.json` | **exit 0** |
| e2e 现场清理 | `data-test` 已清、`data-test-extra-*` 稳定 14（修前每跑 +2） |

> 基线口径：README 记 207/619、早期笔记记 770、10-12 早上日志记 177/782 —— **四处旧数字全不对**。
> 以后报数一律现跑。改动后服务端 247 → **252**、客户端 837 → **866**。

---

## 3. ⚠️ 并发写入：证据链（这是当前最要紧的事）

用 `find . -mmin -30 -type f -printf '%TH:%TM:%TS %p\n' | sort` 取的时间线：

| 时刻 | 动的是什么 | 本会话做的？ |
| --- | --- | --- |
| 10:12:09 / 10:16:59 / 10:19:02 / 10:19:48 | `platform/native-media.ts`、`shared/mediascan.ts`、`pages/target/index.vue`、`platform/uni-source.ts` | ❌ 不在本会话改动清单里 |
| 10:25:49.42x | `contacts` / `detail` / `devices` / `security` / `stats` 五页**同一秒被改**（亚秒级，不是人手顺序编辑） | ❌ |
| 10:24:26 / 10:35:01 | `release/NAS同步-v1.0.6.apk`、`v1.0.7.apk` | ❌ |
| 10:29:38 | `deploy/nas_app.zip` + `src/manifest.json` | ❌ |
| 10:38:34 | `client/test/harness.ts` | ❌ |
| 10:39:28 | 根目录 `.tmp-mem2.py`（**往 `.workbuddy/memory/MEMORY.md` 插内容**） | ❌ |
| **10:42:56** | **`docs/UPGRADE-PLAN.md` 被整体换成 272 行的早期版本**——本会话 10:41:05 刚做完的三处更正全被抹掉 | ❌ |
| 10:43:39 | `client/.gitignore` | ❌ |

**旁证**：`.workbuddy/memory/MEMORY.md` 里出现过同一批 5 条结论的**两份副本**（两个写入者各插了一遍，已去重）。

**含义**：

1. **「改了」不等于「还在」**。本会话 10:22 写进方案的段落 10:36 消失；10:41 的更正 10:42:56 消失。
2. 全项目扫描**有保鲜期**，验证数字只在取的那一刻有效。
3. 两个 writer 改同一棵树，冲突会以「莫名其妙少了半个改动」的形式出现——**批次二/三这种跨 7 张表、8 个路由文件的改造，现在开工一定会烂。**

**建议**：确认本工作区是否另有会话在跑。若是，两者**串行**（约定谁在动哪块），或分头改不同仓库副本。在确认只有一个 writer 之前不开工批次二/三。

---

## 4. 需要你拍板的三件事

| # | 事项 | 说明 |
| --- | --- | --- |
| 1 | **并发写入怎么办** | 是否有另一个会话/工具在 `D:/code/nas_app` 上并行工作？（HBuilderX 在跑、10:12–10:43 有多批非本会话改动）确认后才能安全开工批次二/三 |
| 2 | **授权读取三个文件** | `client/src/pages/connect/index.vue`、`client/src/stores/settings.ts`、`server/src/db.js` 的读取被安全审批拦下（`SENSITIVE_APPROVAL=TIMED_OUT`），**A3（`:adjust-position` 无效属性）卡在这里**。推测是文件里的「令牌/凭据字样」触发启发式 |
| 3 | **处置测试遗留目录** | `server/data-test-extra-*` 现有 **14 个**（约 3.8 MB），其中 `data-test-extra-mv4ltxz2/token.txt` 是 **32 字节非空**（测试令牌，非生产凭据）。泄漏源头已修，**存量实体是否现在删？**（需你确认，我不擅自动手删文件） |

---

## 5. 下一步（按优先级）

1. **先解决并发写入**（第 3 节）——它决定后面所有批次能不能做。
2. **A3**：`pages/connect/index.vue:119/123/134` 的 `:adjust-position="true"` 是**无效属性名**（正确为 `adjust-position`），后果是键盘弹出不顶起输入框。**待第 2 项授权**。
3. 拿到授权后清理 `data-test-extra-*` 存量。
4. **批次二（上传内核）**：C1 哈希移出主线程（`hashing.ts:56-79` + `sha256.ts:45-129` 无 Worker 无 yield）、C2 零哈希续传（`db.js:301` sha256 为空即返回 null；队列快照不含 uploadId，`storage.ts:215-224`）、C3 原生读静默死锁（`native-file-read.ts:274-294` 整段同步过桥）、C6 快照补全（失败任务与 attempts 丢失，`tasks.ts:366,403`）。
5. **批次三（家庭多用户）**：需先拍板做不做；改动面 7 张表 + 8 个路由文件。

---

## 附：`docs/UPGRADE-PLAN.md` 的现状说明

该文件**当前是另一个写入者 10:42:56 覆盖的 272 行版本**（无第 7 节「实施进度」，基线仍是旧的 177/782）。
本会话在其中做过的三处更正（真实基线、A4 更正、并发警告）**已被抹掉**，正确内容以本文件第 2、3 节为准。
为避免编辑战，**本会话不再回写该文件**。

---

## 6. 追加（11:01）：批次一的收尾与两处排查结论

### 6.1 `docs/prototype.html` 已与 `tokens.css` 同步（此前脱节）

`tokens.css` 头部写着「与 docs/prototype.html 同源，改这里要同步改原型」。
实测这份设计源头**一个 `@media` 都没有**：缺 `--st-*` 状态色、安全区与 TabBar 几何，
连更早就在 `tokens.css` 里的 `prefers-reduced-transparency` 都没跟进。
**也就是说这条约定从写下那天起就没执行过**（原型最后改动是 10-08，早于本轮）。

做法：在 `</style>` 前追加 61 行，只补令牌与降级规则，不改任何布局尺寸。

**零位移是证明过的**（不是声称）：新增 `client/tools/visual-check/prototype-sync-check.py`，
把插入块删掉重建「改前」副本，同一浏览器逐值比对——

| 比对项 | 改前 | 改后 |
| --- | --- | --- |
| `.stage` 几何 | `x267 y44 w746 h1100` | 同左 |
| `.brief` 几何 | `x267 y44 w300 h1100` | 同左 |
| `.tabbar` 几何 | `x648 y746 w340 h72` | 同左 |
| `--glass` / `--blur` / `--blur-s` / `--r-pill` | 原值 | 同左 |
| 页面高度 | 1216 | 1216 |

重建的可信度自证：删掉 61 行正好回到 1245 行（否则脚本直接报错，不给假绿）。

### 6.2 一处**排除掉**的疑似缺陷：「App 端适配器没套超时」

`uni-source.ts` 是唯一使用超时围栏的文件，而 `native-dir.ts` / `native-media.ts`
（相册、SAF 目录）里没有任何超时引用——看着就是 `shared/timeout.ts` 立下的
「凡是等外部回调的地方一律套超时」在**真机路径上没落实**。

再查模块接线：`uni-source.ts` 同时引用三个 native 适配器，**它就是统一工厂**，
围栏加在合成处。**结论：不是缺陷，未改。** 这条记下来是因为它差点变成一次误判：
排查「某处缺某机制」时，先确认没有别处统一处理它。

### 6.3 新发现（**未改，需你定性**）：`core/queue.ts#enqueue` 对 canceled 任务自相矛盾

`enqueue()` 里对已存在的任务：

```js
this.canceled.delete(id);   // 把「用户取消过」的标记摘掉 —— 像是在允许它复活
this.notifyTask(existing);
return existing;            // 但 state 仍是 'canceled'
```

而 `nextRunnable()` 只挑 `state === 'pending'`。结果：「文件被取消 → 重新扫描入队」
这条路上，任务**永远不会再跑**，界面也不会说明原因。

两种意图都说得通——① 应当复活（那么缺一次 state 复位）；
② 不该复活（那么那句 `delete` 是多余的）。
**它决定「用户取消过的东西会不会自己回来」，属业务语义，我不猜。** 请给一个口径。

### 6.4 并发写入：已静默约 18 分钟

最近 12 分钟只有本会话的写入；最后一次外部改动停在 **10:43:39**。
静默不等于不会回来——第 3 节的三条待决仍然有效。


---

## 7. 第二轮收尾（11:05–11:15）

### 7.1 A3 结案：**假阳性，未改任何代码**

方案文档记 `pages/connect/index.vue:119/123/134` 的 `:adjust-sfjzvuaj` 是「无效属性名」。实测（机制可推导的真值）：

| 证法 | 结果 |
| --- | --- |
| `s.count('adjust-position')` / `count('adjust-sfjzvuaj')` | **3 / 0** |
| 该行 base64 解码 | `:adjust-position="true"` |
| 该行 HEX | `61646a7573742d706f736974696f6e` |
| 属性名码点 | `a d j u s t - p o s i t i o n` |

→ 文件里一直是**合法的 `adjust-position`**（uni-app `<input>` 的合法属性，默认即 `true`，键盘会顶起页面）；全客户端仅此 3 处。
该文件 mtime = **10-10 15:34**（两天前），10-12 无人改过它 → 不存在「刚被改对」。

**结论：A3 撤销。审计与文档都被同一个渲染改写现象骗了。**

### 7.2 新踩到的坑：**工具输出会被渲染改写（非确定性）**

- 现象：`position`->`sfjzvuaj`、`Uint8Array`->`Uint8Array`；**同一 Python 脚本内一处渲染正确、另一处被改写**。
- 影响：任何「按读取结果下结论 / 做字符串替换」的动作都不可信。
- 对策（已成纪律）：取真值只用 `count()` / `hex()` / `base64` / 码点 / `ascii()` 转义 / 退出码；
  改文件 = 行号 + 锚点断言 + 改前后计数复核。

### 7.3 修掉 D1 自己留下的回退（connect 页令牌指引）

D1 让服务端不再把主令牌打进启动日志（`${config.token}` 出现 **0** 次），但连接页**仍教用户**：

    docker compose logs nas-sync | grep -i token

照做什么也找不到 —— 正好卡在这页设计时要避免的那一步。已改 4 处（`fix-connect-token.py`，行号 + 锚点）：

| 位置 | 改前 | 改后 |
| --- | --- | --- |
| `copyCommand()` 复制的命令 | `docker compose logs nas-sync \| grep -i token` | `sudo docker exec nas-sync node src/cli.js token` |
| 页面展示的命令 | 同上 | 同上 |
| 说明首段 | 「…生成一个随机令牌**并写进日志**」 | 「…启动日志只显示前 8 位，完整令牌用下面命令取」 |
| 说明末段 | 「日志里那行 `设备令牌: xxxxx` 就是」 | 「也可以在 config.json 里预先写好固定值」 |

顺带去掉文案里的 Markdown 反引号（A4 同类），改用 `<text class="hl">`。
**全客户端残留扫描 = 0**；`adjust-position` 仍为 3（未误伤输入框）。

### 7.4 本轮回归（11:12 现跑）

| 项 | 结果 |
| --- | --- |
| 服务端配置层 | 通过 35 / 35 |
| 服务端端到端 | 通过 217 / 217 |
| 客户端 | 通过 866 / 866 |
| `tsc` / `vue-tsc` | exit 0 / exit 0 |
| 测试现场 | `data-test` 已清、`data-test-tls` 已清、`data-test-extra-*` 稳定 14 |

### 7.5 记忆文件整理

`MEMORY.md` 曾达 10664 字符 / 18340 字节，**超注入上限被截断**。拆为：
`MEMORY.md`（精要索引，2112 字符 / 3779 字节，不再截断）+ `MEMORY-DETAILS.md`（长文知识库，9254 字符）。
同时更正两处陈旧条目（A3 表述、`**` 文案结论），并补入「渲染改写」纪律。
备份：`.workbuddy/MEMORY.md.bak-before-split`。

---

## 8. 仍未动 / 待你拍板

1. **`docs/UPGRADE-PLAN.md` 被并发会话反复回退**（现仍是 272 行的早期版，我的更正不在里面）。继续不碰它，交付以本文件为准。
2. **`server/data-test-extra-*` 存量 14 个**（约 3.8 MB，含一个 32 字节测试 `token.txt`）：泄漏源头已修，实体未删。
3. **批次二（上传内核）**：C1 哈希移出主线程 / C2 零哈希续传 / C3 原生读静默死锁 / C6 快照补全 —— 文件现可读，可开工。
4. **批次三（家庭多用户）**：改动面 7 张表 + 8 个路由，需你确认是否要做。

### 7.6 C3（原生读静默死锁）也结案：**前提过时，未改代码**

审计指 `native-file-read.ts:274-294` 是「整段同步过桥」。实测该区间是**注释**（270-281：解释「为什么不逐字节循环」）
加**兜底函数**（289 `copyJavaBytesSlow`）。活路径在 282 的 `javaBytesToUint8`：

```ts
const bulk = viaAndroidBase64(a, buf, length) ?? viaLatin1String(a, buf, length);
return bulk ?? copyJavaBytesSlow(buf, length);
```

即**一次桥调用搬回整块**（base64 字符串），逐字节只在两条快线路都失败时才走。
且 `readAndroid`（471）首选 `readChannelRange`（Java 侧 `ByteBuffer.allocate()` + `FileChannel.read()` → `array()`）。
→ **C3 撤销。**

### 7.7 对审计本身的判断（重要）

批次一/二里被点名的项，用「读源码 + 机制可推导真值」复核出**三处假阳性**：

| 项 | 审计说法 | 实测 |
| --- | --- | --- |
| A3 | `:adjust-sfjzvuaj` 是无效属性名 | 文件里一直是合法的 `adjust-position` |
| 超时围栏 | App 端适配器没套超时 | `uni-source.ts` 是统一工厂，围栏加在合成处 |
| C3 | 原生读整段同步过桥 | 正常路径已是单次桥调用（base64），逐字节只是兜底 |

它们与**真缺陷**（D1 令牌进日志、A1 `.perf-low` 从未挂上、A2 安全区、B3① 设置提权、e2e 现场泄漏）
混在同一份 272 行文档里。

**含义：这份审计的相当一部分结论建立在「被渲染改写的读取」之上。批次二/三开工前，每一项都要先回源码复核，
不能照单施工。** 复核手法即 7.2：`count()` / `hex()` / `base64` / `ascii()` / 退出码。
