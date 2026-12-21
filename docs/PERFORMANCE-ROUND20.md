# Round 20 性能优化与复测

测量环境：同一台 Windows 本机（Intel i5-14600KF、Windows 10.0.26300、Node v26.0.0、npm 11.12.1）。
以下全部是本地微基准（microbenchmark），不是真机实测，也不能相加成「整机提升」。

## 路由匹配

- 场景：`createRouter().match(method, pathname)`，141 条路由，命中最后注册的动态路由（最坏情况）。
- 基线：`hitNs` 1955.41、`missNs` 2009.815（20000 次，预热 2000 次）。
- 复测：`hitNs` 1056.8、`missNs` 1085.92。
- 变化：命中耗时 −45.96%（1.85×），未命中 −45.97%（1.85×）。
- 位置：`server/src/http.js:85-139`。按 method 分桶，并为无参数路由建 `exact` Map（`method + '\0' + pattern`）；
  仍先检查该静态路由之前注册的动态路由，保持「先注册先赢」语义。`allowed()` 未改，仍是 O(路由数)。
- 限制：动态路由仍按同 method 桶顺序跑正则；没有 trie/缓存。这是单进程本地微基准。

## 配额聚合

- 场景：20,000 条 files、50 个 uploads、200 条 trash 的 SQLite 临时库，200 次测量、20 次预热。
- 基线（原三个 SELECT 相加）：全局 1,359,048.5ns/次（值 20,734,379）；成员 2,250,968.5ns/次（值 10,674,391）。
- 复测（新索引+`quotaUsage`）：全局 329,645ns/次（−75.7%，4.12×）；成员 277,167ns/次（−87.7%，8.12×）。
- 不加新函数、仅加索引的旧路径：全局 316,191ns、成员 275,172ns，说明主要收益来自 `server/src/db.js:63,67` 的
  `idx_files_owner_size ON files(owner_id, size)` 与 `idx_trash_owner_size ON trash(owner_id, size)`。
  新函数 `server/src/db.js:577-594` 把三次查询合成一次，结果与旧值一致；它本身不比加索引后的旧路径快
  （329,645 vs 316,191ns，约 +4%），不要把它当作缩放数。
- 调用点：`server/src/routes/uploads.js:69-97` 的 `quotaGap` / `memberQuotaGap`，共用 `quotaUsage(owner, excludeUploadId)`。
- 限制：只在 20k 行合成数据上，未在 NAS 真盘大规模数据上测；索引会占少量磁盘/写放大，未量化。

## 数据正确性修复（不是计时优化）

- `server/src/routes/files.js:235-247` 的 `parseTime`：10 位 Unix 秒此前被 `Number()` 直接当作毫秒，
  等于 1970 年；现固定 `×1000`，13 位毫秒保持不变。`server/test/e2e.mjs:910-920` 补了 3 条断言。
- `server/src/routes/family-extras.js:25-51,535-555`：`on-this-day` / `events` / `best` / `similar`
  四个全量 `photos.search` 扫描按 owner 缓存 15 秒（并合并 in-flight Promise），缓存最多晚 15 秒看到新照片。
  未单独计时，只按调用次数推算：四个端点连点从 4 次扫描变为 1 次 / 15 秒；这是代码推算，不是实测数值。

## 回归

- `server npm test`：基线 exit 0、25,727ms、e2e 292/292、node:test 43/43；复测 exit 0、25,977ms、
  e2e 295/295、node:test 43/43、其余套件 50/50、15/15、59/59、90/90。耗时 +1.0%，在噪声内，不能当作提升。
- `client npm run verify`：基线 exit 0、28,463ms、1341/1341、141/141、23/23；复测 exit 0、26,505ms，
  同样的 1341/1341、141/141、23/23。本轮无客户端代码改动，耗时差 −6.9% 属计时波动，不作提升宣称。
- 一次 `server npm test` 出现 `photos-timeline.test.js` 的 `database is locked`（node:test 并行打开同一默认 DB）；
  单独重跑相关两文件及整条 `npm test` 都通过，属于偶发测试并发，不是功能失败。仍有此偶发风险。

## 未改动项

- `engine.search` 分页 DTO：PiGallery2 快照（`.workbuddy/pigallery2-src`，71bc622）的
  `src/common/entities/SearchQueryDTO.ts` 没有 limit/offset 字段，`SearchResultDTO` 只有
  `resultOverflow`；`SearchManager.searchMedia` 在内部用 `Config.Search.maxMediaResult` 截断。改本仓库的
  DTO 不能改变引擎的分页行为，因此本轮没有改这里，也不宣称有该提升。
