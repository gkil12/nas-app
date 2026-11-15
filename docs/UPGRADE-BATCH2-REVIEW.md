# 批次二（上传内核）复核清单

> 起因：审计给了四项 —— C1 哈希移出主线程 / C2 零哈希续传 / C3 原生读静默死锁 / C6 快照补全。
> 上一批已复核出 **6 处假阳性**（见 `UPGRADE-BATCH1-STATUS.md`），所以本批**先逐项回源码验证，再决定动手**。
>
> **结论：四项里只有一项成立。** 本轮唯一代码改动是 C1。

---

## 复核方法

每一项都回答三个问题，缺一不算通过：

1. 审计主张的**症状**是什么？（用户能感知到什么。说不出来就说明还没看懂）
2. 触发它的**代码路径**在生产上是否**可达**？（不可达的缺陷等于不存在）
3. 是否已有**别处**统一处理？（本项目的既定做法是「一处生效、不在 N 处重复」，A4/超时围栏/原生读三处都栽在这里）

取真值只用机制可推导的形式（`count()` / `hex` / `base64` / `ascii()` 转义 / 退出码），
不用被读取渲染层改写过的字符串下结论（该现象见 `UPGRADE-BATCH1-STATUS.md` 第 2 节）。

---

## 逐项结论

### C1「哈希移出主线程」—— ✅ **成立（已修）**

| | |
| --- | --- |
| 审计主张 | `core/hashing.ts:56-79` + `shared/sha256.ts:45-129` 无 Worker、无 yield，大文件算哈希阻塞界面 |
| 复核结论 | **部分成立**：`shared/sha256.ts` 的同步计算属实；但「无 yield」不准确 —— 缺陷**只在 App 端**成立 |

**证据链**

- `shared/sha256.ts` 的 `Sha256.update()` 是纯 JS 增量实现，1 MB 要跑约 1.6 万次块压缩，**整段同步**，其间没有任何 await 点。这部分审计说得对。
- 但 `core/hashing.ts` 的 `computeFullHash` 循环里**本来就有** `await readExact(adapter, file, …)`（每片一次）。「无 yield」这个说法不准确 —— 所以要看**那个 await 到底让出了什么**。
- 关键的差别在 H5 与 App 的「读」是不是真异步：
  - **H5**：`platform/uni-source.ts:127` 走 `Blob.arrayBuffer()` → **真异步宏任务** → 每片之间天然让出，渲染照常。**H5 端没有这个问题。**
  - **App**：`platform/uni-source.ts:159` 优先走 `readRangeNative()`；`platform/native-file-read.ts:529` 的注释写明「**同步，不经过 FileReader**」，实现 `readAndroid`（471 行）全程是 `plus.android` 的**同步桥调用**。于是 `await` 一个同步返回的值，只让出**微任务** —— 而微任务之间 WebView **不渲染**。
- 两者叠加：**App 端给大文件算哈希期间，界面会完全冻结**（进度条不动、取消按钮点不动、连返回手势都迟滞），一直持续到算完为止（4 GB 视频按分钟计）。H5 端无此问题 —— 所以这是一个「只在 App、且只在大文件上出现」的缺陷，这正是它一直没被发现的原因。

**修法**

不在 core 里引 Worker：uni-app 逻辑层的 Worker 支持不可依赖，且 `core/` 与 `shared/` 按项目红线不得 import 任何 uni API。
改为**在分片之间主动让出一次宏任务**（浏览器保证在宏任务之间处理渲染）：

- 新增 `client/src/shared/yield.ts`：
  - `createYielder(intervalMs = YIELD_INTERVAL_MS)` → `{ maybeYield(now?) }`
  - 距上次让出 ≥ 间隔时 `await setTimeout(0)` 一次，返回 `true`；否则立刻返回 `false`
  - `now` 可注入 → 间隔判定这段纯逻辑能在 Node 里钉死，不必真的等
  - **永不抛、永不拒绝**（调用点在哈希热路径上，周围没有 try 接着）
- `core/hashing.ts`：循环末尾加 `await yielder.maybeYield();`
- **为什么不是「每片都让」**：`setTimeout` 有最小延迟（实测 1~4 ms），4 GB 按 1 MB 分片是 4096 片，每片付一次就是**十几秒的净开销** —— 比卡顿更不可接受。取 50 ms 阈值：小文件几乎不付代价，大文件每 1~2 片让一次，单片阻塞上限 ≈「读一片 + 算一片哈希」（几十毫秒），观感从「死住」变成「略掉帧」。

**测试**（`client/test/run.ts#testYield`，+4 项）

- 间隔判定：首次让、间隔内不让、刚好到间隔让（注入 `now`，不真等）
- **让出必须真的落到宏任务**：断言顺序为 `in,sync,after`。
  若实现退化成「返回一个已 resolve 的 Promise」（微任务），顺序会变成 `in,after,sync` —— 那等于白让，界面照样不刷新。这条断言是本次修复的核心保证。

---

### C2「零哈希续传」—— ❌ **假阳性（不可达，未改）**

| | |
| --- | --- |
| 审计主张 | `server/src/db.js:301` sha256 为空即返回 null → 零哈希续传失效 |
| 复核结论 | 代码属实，但触发条件在生产路径上**不可达**；这是**防御性退化**，不是缺陷 |

**证据链**

- `server/src/db.js:300-308`：`findResumable: (sha256, size, virtualPath) => sha256 ? get(…) : null`。代码确实是这么写的。
- 但它在这份代码里是**对的**：唯一调用方是 `server/src/routes/uploads.js:232`，传的是请求体里的 `b.sha256`。
- 客户端 `core/uploader.ts:265-282`：走向 `initUpload` 之前，`sha256` **必然非空** —— 要么是账本命中的 `decision.sha256`，要么是 `computeFullHash` 现算出来的。不存在「不传哈希就上传」的路径。
- 所以 `sha256 ? … : null` 的语义是：**拿不到哈希时宁可从头传，也不做一次注定匹配不上的全表查询**。这是正确的防御，不是缺陷。

**判定**：假阳性（理论缺陷、实际不可达）。**不改。**

---

### C3「原生读静默死锁」—— ❌ **已撤销（上一轮复核）**

审计指 `platform/native-file-read.ts:274-294`「整段同步过桥」。那段其实是**注释**（解释「为什么不逐字节循环」）+ **兜底函数** `copyJavaBytesSlow`。
活路径是 `javaBytesToUint8`（282 行）：`viaAndroidBase64(a, buf, length) ?? viaLatin1String(…)` → **一次桥调用把整块搬回来**（base64 字符串），逐字节循环只是两条快线路都失败后的最后兜底。**撤销。**

---

### C6「快照补全」—— ❌ **假阳性（不需要该字段，未改）**

| | |
| --- | --- |
| 审计主张 | `platform/storage.ts:215-224` 队列快照不含 uploadId → 冷启动恢复后续传/取消失效 |
| 复核结论 | 字段确实没持久化，但 `uploadId` **本就不需要持久化** —— 恢复后重新 init 就会拿回同一个 |

**证据链**

- `platform/storage.ts:243-252` 的 `PersistedTask` 只有 8 个字段（sourceId/key/name/size/mtime/albumName/takenAt/remotePath），确实没有 uploadId；`stores/tasks.ts:397-415` 的 `persistPending()` 也只写这 8 个。
- 但续传**根本不靠 uploadId**。设计就是这样（`core/queue.ts` 头部注释②）：重试与冷启动恢复都**重新走一次 `uploadFile` → `initUpload`**，由服务端按 `sha256 + size + virtual_path + status='open'` 找回同一条记录，并返回**同一个** uploadId（`server/src/routes/uploads.js:232-245`：`resumed: true, uploadId: existing.id`）。
- `uploadId` 的真实用途只有两处：`core/queue.ts:351-355` 的「取消时通知服务端回收分片暂存」，以及详情页展示。恢复后的任务一旦 start，就会通过 onProgress 重新拿到它（`core/queue.ts:536`）。
- 唯一的真实影响：恢复后**还没 start 就被取消**时，`attemptAbortRemote` 无 id 可发 → NAS 上那堆分片要等服务端的过期清理周期。这是个窄场景，且服务端本就有过期兜底。
- 反过来说，**持久化 uploadId 是有害的**：进程重启后服务端那条记录可能已被标记完成或清理，拿一个过期 id 去 abort，只会多一类「为什么取消没生效」的困惑。

**判定**：假阳性（不属于「必须持久化」的字段）。**不改。** 若将来要把「取消即回收」做成严格保证，那是一个新需求，应另立条目。

---

## 回归（本轮改动后现跑）

| 项 | 结果 |
| --- | --- |
| `tsc -p tsconfig.node.json --noEmit` | exit **0** |
| `vue-tsc --noEmit -p tsconfig.json` | exit **0** |
| `client/test/run.ts` | **870 / 870**（866 → 870，+4 为 `testYield`） |
| `server/test/config.mjs` + `e2e.mjs` | 服务端本轮**未改**，数字见日志 |

改动存活核验（用 `count` 取真值）：
`shared/yield.ts` 新建 66 行；`core/hashing.ts` 中 `createYielder` 出现 2 次、`yielder.maybeYield()` 出现 1 次。

---

## 结论与待决

- **批次二原定四项，实际只有 C1 需要做，且已完成。** C2 / C3 / C6 三项为假阳性或不可达。
- 累计：审计条目里已复核出 **7 处假阳性**（A3、App 端无超时、C3、C2、C6 + 上一批两处）。
  含义很清楚：**这份审计不能当施工图用**，每一条都得先回源码验证。这也让「批次二/三」的工作量大幅缩水。
- 仍待拍板（与本清单无关，属上一批遗留）：
  1. `server/data-test-extra-*` 存量 14 个（含一个 32 字节测试 `token.txt`）是否现在清理 —— 泄漏源头已修，实体未动。
  2. 批次三（家庭多用户，约 7 张表 + 8 个路由）是否要做 —— 产品定位级决定。
