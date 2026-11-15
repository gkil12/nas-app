# 批次五「安全收口」· 复核与落实（第一批）

> 本文档是本会话独占文件名，**刻意不写进 `docs/UPGRADE-PLAN.md`** ——
> 该文件在 10:42 被另一个并发写入者整体覆写回早期版本（我的更正被抹掉），已不再碰它。
>
> 承前：批次一（止血与体面）见 `docs/UPGRADE-BATCH1-STATUS.md`；
> 批次二（上传内核）复核见 `docs/UPGRADE-BATCH2-REVIEW.md`。
> 文档里所有行号以**改前**的源码为准。

---

## 0. 为什么要先复核

批次二的复核结果是**原定四项、只有一项成立**（C1 成立，C2/C3/C6 是假阳性），
批次一再往前还有 A3 也是假阳性。累计已在审计里复核出 **7 处假阳性**。

结论很直接：**这份审计不能当施工图用**，每一条都要回源码验证
（症状是什么 / 触发路径是否可达 / 是否已有别处统一处理）。
本批次沿用同一做法：先核验，再只做确认成立的。

---

## 1. 逐条核验

| 项 | 审计主张 | 核验结论 | 证据（改前） |
| --- | --- | --- | --- |
| D6 | 恢复不做完整性校验，被篡改的回收站文件会静默进归档 | ✅ **成立** | `routes/files.js:38-84` `restoreOne`：`stat` → `rename` → `files.insert({ sha256: rec.sha256 \|\| (await sha256File(abs)) })`。**只在校验值缺失时才算哈希，从不用它比对** |
| D7 | TLS 未加固：无 `minVersion`、无 `ciphers`、无 HSTS | ✅ **成立** | `index.js:80-82` `https.createServer({key,cert,ca})`；全库无 `minVersion`/`ciphers`/`strict-transport-security` |
| D8 | CORS 全通配 `allow-origin: *` 且允许 `authorization` 头 | ✅ **成立**（但风险中等，见下） | `index.js:28-34` `setCors()` 无条件写 `*` |
| D4 | 无鉴权限速 / 防爆破；`clientIp` 盲目信任可伪造的 XFF | ✅ **成立** | `auth.js` 全库无 `rate`/`limit`/`count`；`clientIp` 无条件 `xff.split(',')[0]` |
| D12① | `uploads.js:110 toTrash` 是从未被调用的死代码 | ✅ **成立** | `grep -rn toTrash server/src/` 只命中定义处（活的那份是 `files.js` 的 `trashOne`） |
| D12② | `uploads/init` 不校验 sha256 格式 | ✅ **成立** | `uploads.js:149` 只做 `toLowerCase()`；对照 `files.js:128,377` 有 `/^[0-9a-f]{64}$/` |
| D12③ | `auth.js requireRoot` 导出后无人引用、`tokens.js` 自造副本 | ⛔ **批次一已修** | 见 `docs/UPGRADE-BATCH1-STATUS.md` |

### D8 的风险定级（刻意不夸大）

`allow-origin: *` 在这里**不构成「打开一个网页就被盗数据」**：鉴权走
`Authorization: Bearer`，不是 Cookie，浏览器不会自动附加凭据，跨站页面拿不到令牌。
真实价值在于**可配置**（想收紧时能收紧），而不是「默认值是个漏洞」。
所以改法选的是「加配置项、默认不动」，而不是「默认改死」。

### D4 必须连带的那个前提

「按 IP 限速」这套做法的有效性**完全取决于 IP 从哪来**。而 `clientIp` 读的是
`X-Forwarded-For` —— 一个**客户端能自己写的请求头**。默认信任它，等于让任何直连
客户端每次换个假 IP，限速从第一秒起就是摆设。

所以 D4 不是一个「加个计数器」的活，它**必然是两件**：
限速计数 + 把 XFF 信任改成显式开关（默认关）。只做前一件，等于交付了一个
看起来很安全、实际一绕就过的机制 —— 比不做更糟，因为它会让人以为已经安全了。

---

## 2. 本轮落实（5 项，全部通过全量回归）

### D6 · 恢复前回算完整性 —— `server/src/routes/files.js`

`restoreOne` 在 `stat` 之后、`rename` **之前**插入校验：`rec.sha256` 存在就回算
`sha256File(rec.disk_path)`，不一致抛 `409 TRASH_CORRUPTED`。

三个刻意的选择：

- **校验在 rename 之前**：被篡改的文件不能先被搬进归档再报错。
- **不 `purgeOne`**：记录留在回收站，用户还能去看一眼那个文件到底怎么了；
  静默清掉等于把证据也删了。
- **`sha256` 为空时跳过**：文件是手工拷进 NAS 的、没走过上传接口 —— 无从校验，按原样恢复。
  这也是为了让既有用例与旧部署不因这次改动失败。
- 批量恢复本来就「单项失败不影响其余」（`files.js:272-278` 逐个 try/catch），
  所以 `TRASH_CORRUPTED` 会以 `failed[].code` 的形式回到客户端。

### D7 · TLS 加固 —— `server/src/config.js` + `server/src/index.js`

- 新增纯函数 `secureTlsOptions(minVersion)`：`minVersion`（默认 `TLSv1.2`）+
  8 个前向保密的 AEAD 套件（无 CBC、无 RSA 密钥交换）+ `honorCipherOrder`。
  非法版本直接抛错，**不静默回落**。
- 新增 `NAS_TLS_MIN`（默认 `TLSv1.2`，可提 `TLSv1.3`）。
- `https.createServer` 展开 `config.tls.options`。
- HTTPS 下下发 `Strict-Transport-Security: max-age=15552000; includeSubDomains`。
  只在真跑 HTTPS 时下发 —— 明文端口上给这个头没有意义。

### D8 · CORS 可配置 —— `server/src/config.js` + `server/src/index.js`

- 新增 `NAS_CORS_ORIGIN`（逗号分隔白名单），默认 `['*']` **保持既有行为**。
- `setCors(req, res)`：命中白名单才回显该 Origin 并加 `Vary: Origin`；
  不在白名单就**不下发** `allow-origin`（浏览器侧拒绝），而不是给一个错的头。

### D4 · 失败限速 + 反代信任开关 —— 新增 `server/src/ratelimit.js` 等

- **新模块 `ratelimit.js`**：纯逻辑、时间由调用方传入，所以能在 Node 里对真时间轴全测。
  取向都是刻意的：只数失败不数成功；成功即清零；**滑动窗口**（不是每窗口清零，
  避免边界误伤）；封锁期内重复失败不续期（否则持续攻击把封锁无限延长）；
  来源 key 有上限，超了整体清空（伪造 XFF / 海量源 IP 打不爆一个 Map）。
- `auth.js`：拆出 `authenticate()`（纯校验），`requireAuth()` 在其外套
  限速（`blockedFor` → 429；只有 **401** 计失败，403 不计；成功即 `succeed`）。
  限速挂在**全项目唯一的凭据校验点**上 —— 散在别处必漏。
- `clientIp(req, trustProxy = config.trustProxy)`：默认**不信任** XFF，用 socket 真实地址。
  新增 `NAS_TRUST_PROXY`（默认 `false`）。
- `index.js`：429 带 `Retry-After` 头（不给这个头，客户端只能盲猜或死循环重试）。
- 阈值可配：`NAS_AUTH_FAIL_LIMIT`（默认 20）/ `_WINDOW`（300s）/ `_LOCK`（60s）；
  非法值回落到默认（一个手滑的 `=abc` 不该把限速关掉）。

### D12 · 死代码与格式校验

- 删除 `uploads.js` 的 `toTrash`（连同因此变为未使用的 `now` 导入）。
- `uploads/init` 增加 sha256 格式校验（`400 BAD_HASH`），并把**归一化后**的 `sha`
  用于 `findResumable` / `uploads.create` —— 原先用未归一化的 `b.sha256`，
  上传方若发大写，续传会静默漏掉（这是我核验时顺手发现、审计没提的一处不一致）。

---

## 3. 验证

新增测试（`server/package.json` 的 `test` 已串上 `ratelimit.mjs`）：

| 文件 | 项数 | 覆盖 |
| --- | --- | --- |
| `test/ratelimit.mjs` | **15**（新） | 阈值/窗口滑动/成功清零/封锁不续期/来源隔离/内存上限/默认阈值宽松 |
| `test/config.mjs` | **50**（35 → 50，+15） | TLS 版本下限与套件表、`NAS_TLS_MIN` 合法/非法、CORS 解析、`NAS_TRUST_PROXY`、限速配置与非法回落 |
| `test/e2e.mjs` | **230**（217 → 230，+13） | CORS 头、`init` 拒绝非法 sha256、接受大写哈希、**篡改回收站 → 409 `TRASH_CORRUPTED` 且不放回**、限速 429 + `Retry-After`、免鉴权接口不受限、HTTPS 下发 HSTS |

回归结果（11:30–11:32 现跑）：

| 项 | 结果 |
| --- | --- |
| 服务端合计 | **50 + 15 + 230 = 295**（原 35 + 217 = 252） |
| 客户端 | **870 / 870**、`tsc` exit=0、`vue-tsc` exit=0（本轮未动客户端，零回归） |
| 测试现场 | `data-test`/`data-test-tls` 已清、`data-test-extra-*` 稳定 14（不再增长） |
| HSTS 断言 | **真跑了**（本机有 OpenSSL 3.5.7），非跳过 |

用于钉住「被篡改的回收站项不放回」的用例，是往回收站实体写入
`tampered-by-someone-else` 后再恢复 —— 这是**唯一**能把 D6 从「看起来修了」变成
「真的拦住了」的验法。

---

## 4. 批次五剩余项（本轮**未做**，逐条给理由）

| 项 | 为什么这轮没做 |
| --- | --- |
| D3 端到端加密「名实不符」 | 一半是**界面文案**（如实说挡住什么、挡不住什么），一半是**文件名加密选项**（改协议、改客户端账本）。前者属批次五的 A-P2 一起做更省事；后者改动面大且有兼容风险，建议单独一批并配迁移 |
| D9 `fsck` 抽样回算 | 是**新命令**（`cli.js fsck`），不是修 bug；且要做「秒传恒信任库内 sha256」的破例——需要设计抽样策略，值得单列 |
| D10 审计表 / `/metrics` / `cli backup` | 三项都属**新增能力**（新表 + 新接口 + 新命令），其中审计表在批次三的 B5 里已规划，应并到那里一起做，避免同一张表改两次 |
| D11 保留文件名与 TOCTOU | 触及 `safe-path.js` 的核心解析 + 所有写路径，**回归面最大**；且要连带补「符号链接逃逸从未被测试触发」这类测试缺口。适合单独一批、慢慢来 |
| C4 / C5 / C7 / C8 / C9 | 都在客户端/服务端传输链路上，改动要真机配合（批次二已确认「只在真机出现」的项必须真机验）。C8（`HASH_MISMATCH` 有界自动重试）最便宜，但归在传输线里一并做更整齐 |

**一句话**：批次五不是一个「几天做完」的批次，审计把它列成一批本身就偏乐观。
本轮把其中**风险最低、收益明确、且确认成立**的 5 项落地了。

---

## 5. 仍未解决 / 待你拍板

1. **批次三（家庭多用户）** —— 7 张表 + 8 个路由文件 + 迁移脚本，属产品定位级决定。
   不开工则 B1 的最小版（`uploads/:id` 校验 `device_id` 归属，**不需改 schema**）
   可以单独先做，那是「设备令牌无资源隔离」的真风险。
2. `server/data-test-extra-*` 存量 14 个（含一个 32 字节测试 `token.txt`）——
   泄漏源头已在批次一修好，实体我没动，等你确认。
3. 本工作区**另一个会话在 10:12–10:43 并行改过同一棵工作树**（含把 `UPGRADE-PLAN.md`
   整体回退）。截至 11:33 已静默约 50 分钟。在确认只有一个 writer 之前，跨文件改造
   （批次三/批次五的 D11）都可能以「莫名其妙少了半个改动」的形式出问题。
