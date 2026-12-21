# Round 21 性能优化（续 round19 审计）

日期：2026-12-20
环境：Windows 10.0.26300 / Intel i5-14600KF / Node v26.0.0 / npm 11.12.1。以下全部是本地基准，不是真机实测。
范围：round19 只读审计里尚未处理的低风险项——`tokens.list()` 重复查询、`features-shares` SQL 预编译缓存、`family-extras` 的 `buildPeople` / `buildSimilarGroups` O(n²) 路径。

## 改动

| 位置 | 改动 |
| --- | --- |
| `server/src/routes/tokens.js:187-193` | `GET /api/v1/tokens` 原来调用两次 `tokens.list()`；改为 `const all = tokens.list()` 后复用于 `count` 与 `tokens.map(shape)`。 |
| `server/src/features-shares.js:34-43` | 给 `q/all/run` 三个包装器加模块内 `stmtCache` 与 `stmt(sql)`：每条 SQL 文本只 `db.prepare` 一次，后续复用同一条 `StatementSync`。分享页会发 10+ 查询，原来每次都重新 prepare。 |
| `server/src/routes/family-extras.js:274-283` | `buildSimilarGroups` 的候选已按 ext → size 排序（:265）；候选内层循环原先对每个 seed 扫到该 ext 末尾（最坏 O(n²)）。加 `maxSize = seed.size * 1.01` 并在超出 ext/size 窗口时 `break`，只扫 ≤1% 大小带内的候选。结果与旧算法 `deepStrictEqual` 一致。 |
| `server/src/routes/family-extras.js:423-434` | `buildPeople` 把 `g.items.some(it => it.path === p)`（每 name 每 photo 线性查）换成按 name 的 `seenBy: Map<name, Set<path>>`，重复添加判断 O(1)。结果一致。 |

## 本地微基准（同进程、同数据、同一台机器）

脚本：`.workbuddy/bench-round21.mjs`、`.workbuddy/bench-round21-db.mjs`。旧实现是复制审计前的同算法代码；每个数值为 7 次计时中位数，先跑 2 次预热，且 `deepStrictEqual` 确认新旧输出相同。

| 场景 | 改前 | 改后 | 变化 |
| --- | ---: | ---: | ---: |
| `buildSimilarGroups`：9000 条同 ext 项、382 组 | 43.25 ms | 2.75 ms | 15.7× 快，−93.6% |
| `buildPeople`：1000 张照片 × 20 人 | 14.74 ms | 2.85 ms | 5.17× 快，−80.7% |
| `StatementSync` 缓存：20000 次 `SELECT shares WHERE id=?` | 273.49 ms（13.675 µs/次） | 49.15 ms（2.458 µs/次） | 5.56× 快，−82.0% |

注意：这是算法等价重放 / `DatabaseSync` 微基准，不是 HTTP 端到端实测；真实数据量与时延会更小或不同（round19 的 family-extras 已有 15 秒扫描缓存，这项只覆盖缓存未命中后的分组）。`tokens.list()` 一次调用的重复消除没有独立计时，不宣称数字收益。

## 回归

| 命令 | 改前（round21-baseline-*.log） | 改后（round21-after-*.log） | 结果 |
| --- | --- | --- | --- |
| `server npm test` | exit 0, 26355 ms | exit 0, 25475 ms | 全绿：50/50、15/15、59/59、90/90、295/295，node:test 43/43，features-shares/share-access/documents-batch-routes 均 ok |
| `client npm run verify` | exit 0, 30186 ms | exit 0, 26765 ms | 全绿：1341/1341、141/141、23/23；本轮未改客户端代码 |

全量测试墙钟时间的前后差是单次测量噪声（且客户端未改），不能当作优化收益；仅说明没有回归。
定向回归：`node --test test/family-extras.test.js` 12/12，`node test/features-shares.mjs` ok，`node test/share-access.test.mjs` 27 checks ok。

## 限制

- 两个 family-extras 微基准用合成数据与算法副本；没有路由层端到端 profiler 数字。
- `buildSimilarGroups` 仅提前剪枝，分组边界（<= seed.size × 1%）语义不变；仍为 heuristic，不是相似度哈希。
- `stmtCache` 增加每 `createSharesFeature` 实例的一个 `Map`；SQL 文本是代码内常量（无用户输入拼 SQL），未给缓存设上限但条目数固定。
- 全量 `npm test` 依赖 node:test 并行与临时 DB；此前 round20 曾见过一次 `database is locked` 偶发，本轮两次都 exit 0。
