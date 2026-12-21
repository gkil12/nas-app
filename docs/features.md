# NAS 多功能 API 与平台限制

本文只记录已实现代码能够证明的接口行为。尚未落盘或没有真实模块签名的功能不列为已提供。

## 当前基础服务

服务端基于 Node.js 内置 HTTP/HTTPS 与 SQLite（Node.js ≥22.5.0）；配置见 `server/package.json`。路由集中注册于 `server/src/index.js`，API 根为 `/api/v1`。

| 能力 | 路由模块 | 当前说明 |
| --- | --- | --- |
| 健康检查、版本、连接探测 | `server/src/routes/system.js` | `/api/v1/health`、`/api/v1/ping` 等；health 不读业务数据 |
| 文件与目录、上传、文件操作 | `server/src/routes/fs.js`、`uploads.js`、`files.js` | Bearer 令牌鉴权，按令牌 scope 和成员目录约束 |
| 令牌和家庭成员 | `server/src/routes/tokens.js`、`family.js` | 邀请兑换是免鉴权入口，自带限速与一次性有效码 |
| 照片目录与媒体播放 | `server/src/routes/photos.js`、`media.js` | 播放直链使用签名查询参数，5 分钟过期并绑定路径及签发者；不是免凭据接口 |
| 访客收件/分享页面 | `server/src/guest-inbox.js` | 由请求分流处理；后台管理仍需管理员会话 |
| 访客收件增强 | `guest-inbox/lib/routes.mjs`, `guest-inbox/lib/security.mjs`, `guest-inbox/lib/store.mjs` | 邀请可设 `autoOrganize`（按扩展名归入 照片/视频/音频/文档/压缩包/其他，保留访客子目录）与 `retentionDays`（0 永久，完成后到期由 cleanup 先预览再删除）；只处理已完成且未归档收件 |
| 持久分享 | `server/src/features-shares.js`, `client/src/pages/share-admin/index.vue` | 管理员 CRUD；单路径、访问码、有效期、最大次数、列目录/下载/上传权限、访问计数、最后访问时间（`last_access_at`，只记成功通过访问校验的请求）与撤销；公开 JSON 入口为 `/api/v1/share/:token`，另有浏览器分享页 `GET /s/:token`（访问码表单、目录浏览、下载、可选上传）；逐条访问日志存 `share_visits`（成功与失败都记，每分享保留最近 200 条），详情接口返回 `visits` |
| 自动备份 | `server/src/backup-service.js`, `server/src/routes/backup.js`, `client/src/pages/auto-backup/index.vue` | 配置、增量检查计划、报告、历史与设备汇总；Wi-Fi/充电/时间段条件由客户端判断，服务端 scheduler 只维护生命周期，不替代 iOS/Android 后台调度 |
| 运维看板与快照 | `server/src/routes/ops.js`, `server/src/routes/snapshots.js`, `client/src/pages/ops-dashboard/index.vue` | root 管理员健康/空间/周报；成员配额与空间看板、磁盘/令牌/回收站/成员配额告警；快照保存每个文件的 sha256 哈希与大小，对比上次快照给出新增/删除/改动数量，snapshot 启动时立刻记一次基线，此后每 24h 自动记录（`NAS_SNAPSHOT_TICK_MS` 可覆盖，下限 1s），手动打开 `/api/v1/ops/snapshots` 也会触发；单次批量改动 ≥20 项或扫描错误时告警（`BULK_CHANGE` / `ROOT_SCAN_ERRORS`）。为避免几百 GB 的生产根目录在启动时被全盘读哈希，单次扫描受 `NAS_SNAPSHOT_MAX_FILES`（默认 2000）与 `NAS_SNAPSHOT_MAX_BYTES`（默认 256MB）预算约束，超出会告警 `SNAPSHOT_TRUNCATED`，只覆盖按遍历顺序的前一段；要完整快照请把它调到能覆盖关键目录的范围 |
| 家庭时间线 | `server/src/routes/photos-timeline.js`, `client/src/pages/family-timeline/index.vue` | 时间线、日期组、地点、成员/设备/相册筛选；自研照片层使用文件索引搜索，AI 语义搜索未接入 |
| 文档预览与批量文件操作 | `server/src/documents.js`, `server/src/files-batch.js`, `client/src/pages/doc-preview/index.vue`, `client/src/pages/nas-files/index.vue` | 文本/Markdown 小文件内联内容、媒体/PDF URL、批量移动/恢复/清空回收站/标签；预览仍受 Bearer 鉴权与路径白名单约束 |
| 管理入口 | `client/src/pages/me/index.vue` | 管理员可进入分享管理、运维看板、自动备份；普通成员不显示 |

免鉴权路径由 `server/src/index.js` 的 `PUBLIC` 集合显式列出：`GET /api/v1/ping`、`GET /api/v1/health`、`POST /api/v1/admin/login`、`POST /api/v1/family/invite/redeem`；持久分享的 `/api/v1/share/:token*` 与 `GET /s/:token` 也在 `PUBLIC` 与 `publicShare` 判定中放行，凭据是分享 token 本身（可选访问码）并由 features-shares.js 校验。新增入口需在实现并核对自身限速/数据范围后才纳入。CORS 可通过 `NAS_CORS_ORIGIN` 限定；默认 `*`，但业务认证仍是显式 Bearer 头，不依赖 Cookie。

## 自动备份的职责边界

备份产品分客户端和服务端两部分。服务端需要按设备保存备份配置/清单状态，并复用现有分片上传接口；客户端才负责扫描本地媒体、依据 Wi-Fi/充电/时间条件决定何时运行、处理系统后台调度。单有服务端 API 不代表 iOS/Android 后台任务已在真机可持续执行。

- iOS 后台传输需在真实 iPhone/iPad、签名构建和系统允许的后台传输条件下验证；前台 Web/H5 页面不能承诺被挂起后继续扫描或上传。
- Android WorkManager 属于原生 Android 调度能力；Web/H5 不能替代它。需在真实 Android 设备检查约束、重启恢复、网络切换、任务取消与系统省电策略。
- 上传可使用现有 `/api/v1/uploads/*` 分片/续传接口；端到端恢复行为以实际客户端、服务端联测为准。

## 分享、安全目录与图库集成

分享令牌和持久分享 API、加密目录只读分享、PiGallery 标签搜索等能力，只有在对应服务端/客户端路由及验证已落盘后才应在本节登记。加密目录分享必须明确解密发生位置、只读约束覆盖的每个写入口、密钥是否到达服务端及过期撤销行为；不能仅凭 UI 文案认定为只读或端到端加密。PiGallery 标签查询需注明引擎/版本要求和索引刷新条件。

## 加密目录只读浏览（当前范围）

当前只落盘了 `client/src/core/encryptedReadonly.ts` 与 `client/src/pages/encrypted-readonly/index.vue`，范围仅是列表 + 分享策略 + 客户端侧 helper：`isEncryptedPath` / `displayNameForEncrypted` 识别并显示 `.nsn` 密文文件名，`readonlySharePolicy()` 固定 `{ allowList: true, allowDownload: false, allowUpload: false }`，`readonlyPolicySummary()` 校验该策略，`EncryptedReadonlyIndex` 是内存索引，`decryptForPreview()` 只在客户端内存里调用 `decryptBytes` 且不落盘。页面通过 `listFiles(undefined, { limit: 200 })` 过滤 `.nsn` 文件、标注「密文」，并提供「复制只读分享参数」按钮；不输入口令、不调用解密。服务端只有密文，不存口令；只读=禁写禁上传，下载只能拿密文，解密只在客户端内存里做且不落盘。没有新增服务端路由。

未实现真正把密文分享给没有口令者的可解密预览，未在真机验证。

## 家庭相册补充能力（本轮）

- `server/src/routes/family-extras.js`：`GET /api/v1/photos/on-this-day`（按 Asia/Shanghai 月日聚合）、`/events`（同日且间隔 ≤2 小时）、`/best`（按文件大小+每天至多一张的本地启发式，不是 AI）、`/similar`（同扩展名且大小差 ≤1% 的候选组，只报告不删除）、`GET/POST /photos/meta`、`/photos/map`、`/photos/people`、`/photos/tags`；`/api/v1/collab/albums` 的创建、加图、评论、点赞。`people` 与 `map` 全部来自家人手工写的 `place/lat/lon/people/favorite` 标签，**没有视觉模型或人脸识别**；相似照片只是启发式候选。
- `client/src/api/familyExtras.ts` + `client/src/pages/family-extras/index.vue`：从「我的 → 家庭记忆」进入，展示上述列表并可创建协作相册/加图/评论。
- `server/src/zip-export.js` + `server/src/routes/extras-infra.js`：`GET/POST /api/v1/files/pack-download(/status)` 纯 Node ZIP 打包下载（≤200 个路径、≤2000 条目、≤200MB）、`/api/v1/dlna/*` 描述/播放列表/Range 媒体（需显式 `NAS_DLNA_ENABLED`，UDP SSDP 不自动启动）、`/api/v1/notifications*` 站内通知与推送订阅（webhook 投递，不代表 APNs/FCM 已接）。`POST /files/pack-download` 是纯读取的 POST，已允许 read scope 设备使用。
- `server/src/backup-window.js` + `server/src/routes/backup-window.js` + `client/src/core/autoBackupGuard.ts`：`GET /api/v1/backup/eligible` 的 WiFi/充电/星期/时段（含跨午夜）条件评估与 `createAutoBackupRunner` 仅新增增量 runner；自动备份页显示「自动触发状态」并 15s 复评。CLI 仍没有真实系统相册扫描器，未在真机验证后台执行。
- `client/src/core/offlineCache.ts` + `client/src/pages/offline-cache/index.vue`：LRU（最近访问优先）离线缓存索引、上限 200 条/200MB、单条清除与上限设置；纯内存/localStorage，未接真实解压或下载队列。
- `client/src/pages/family-timeline/index.vue` 增加月份跳转条（`facets.months` → from/to）；`client/src/pages/browse/index.vue` 的 `/api/v1/search` 现在支持 `tag`、`place`、`from`、`to` 全字段筛选（tag 来自 file-tags，place 来自 photo-meta，均为手工标签）。

## 可观测性与安全运维（本轮）

- `server/src/metrics.js` + `server/src/routes/system.js`：新增只读 `GET /metrics`（别名 `GET /api/v1/metrics`），Prometheus 文本 exposition v0.0.4。输出进程 uptime、按 method/status 的 `nas_http_requests_total`、请求耗时 histogram、文件数/字节、开放上传数、回收站/审计条数、数据库与磁盘容量、常驻内存。**仅 root  principal 可读**（无 Authorization 401，设备令牌 403）；method 非标准值归 `OTHER`，标签无自由文本，避免高基数。抓取需带 `Authorization: Bearer <root token>`，未做无鉴权白名单。
- `GET /api/v1/audit` 支持 `action`/`actor` 精确筛选、`from`/`to`（毫秒时间戳或 ISO 时间）、`limit`/`offset`，并回 `total`（筛选后总数）；响应字段 `{count,total,items}`。非法时间 400 `BAD_TIME`。审计仍是只追加、不提供删除。
- 既有 `server/src/cli.js fsck`（哈希抽样巡检）与 `backup`（`VACUUM INTO` 冷备份）在 HEAD 已有，本轮不重复实现；`server/test/e2e.mjs` 增加 metrics/审计筛选断言，`server/test/metrics.test.js` 增加计数/转义/Prometheus 文本格式单测。

## 分享访问日志与公开网页（本轮）

- `server/src/features-shares.js`：`shares.db` 新增 `share_visits` 表（id/at/ip/action/path/ok/code）。每条分享最多保留最近 200 条，`GET /api/v1/shares/:id` 的 `share.visits` 返回最近 50 条（`{id,at,ip,action,path,ok,code,result}`），成功失败都记，失败 code 包括 `BAD_ACCESS_CODE`/`EXPIRED`/`MAX_ACCESS`/`DENIED`/`NOT_FILE` 等；action 为 `view`/`list`/`download`/`upload`。删除分享会一并清理日志，撤销不清。
- `GET /s/:token`：服务端直接渲染的 HTML 分享页（无 Authorization）。带访问码的分享先显示访问码表单（错误 401 并提示）；通过后列目录（`allow_list`）、文件行给出下载链接（`allow_download`）、可上传时页内可 PUT 上传（`allow_upload`）；标题/文件名都做 HTML 转义，且不引用外部资源。该入口在 `server/src/index.js` 的 `publicShare` 判定中放行。
- `client/src/api/shares.ts` 的 `buildShareUrl` 现在返回 `/s/:token`；分享管理详情按时间倒序显示访问记录（时间/动作/IP/路径/结果），不再提示“服务端不记录逐条访问日志”。
- 测试：`server/test/share-access.test.mjs` 起真实 HTTP 服务验证 HTML 页、访问码、权限、访问日志与计数；`server/test/features-shares.mjs` 补 `share_visits` 单测。

## 验证路径与记录要求

1. 服务端：在 `server/` 运行 `npm test`；对路由集成改动先运行 `node --check src/index.js`，并至少用临时数据目录做 HTTP 鉴权和路由 smoke test。
2. 客户端：在 `client/` 运行 `npm run verify`；平台原生能力还需分别构建 iOS/Android 包。
3. 真机：记录设备型号、OS 版本、客户端构建号、NAS/Node 版本、网络条件、步骤、预期与实际结果。H5/WebView 验收不能作为 iOS 后台传输或 Android WorkManager 的证据。
4. 性能：性能优化前后使用同设备、数据集、网络和操作路径测基线与复测；注明本地基准/代码推算/真机实测，不把不同指标百分比相加作为整体提升。

## Round 20 性能优化（本轮）

详见 `docs/PERFORMANCE-ROUND20.md`。`server/src/http.js:85-139` 的路由 match 按 method 分桶并对无参数静态路由建 exact 查找表（141 条路由微基准 hit 1955.41→1056.8ns，1.85×）；`server/src/db.js:63,67` 增加配额用复合索引并由 `quotaUsage`（:577-594）合并聚合（20k 行合成数据 1,359,048→329,645ns，4.12×；成员 2,250,968→277,167ns，8.12×）。`server/src/routes/files.js:235-247` 修复 10 位秒 `parseTime`；`server/src/routes/family-extras.js:25-51` 四个扫描端点按 owner 缓存 15 秒。以上为本地微基准/代码推算，非真机实测。

## Round 21 性能优化（续 round19 审计）

详见 `docs/PERFORMANCE-ROUND21.md`。`server/src/routes/tokens.js:187-193` 复用一次 `tokens.list()`；`server/src/features-shares.js:34-43` 给分享 SQL 增加 `StatementSync` 缓存（20k 查询微基准 13.675→2.458µs/次，5.56×）；`server/src/routes/family-extras.js:274-283,423-434` 把 `buildSimilarGroups` / `buildPeople` 的 O(n²) 路径改为 size 窗口剪枝与 Set 去重（9000 项 43.25→2.75ms，1000×20 人 14.74→2.85ms）。本地微基准，非真机实测。
