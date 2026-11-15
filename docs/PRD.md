# NAS 同步 · 产品需求文档

> 一句话定位：把手机里的照片、视频和文件，**无感地**落到自己的 NAS 上。
> 客户端 uni-app (Vue3) · NAS 侧自建服务端 API (Docker) · 自动+手动混合触发

---

## 1. 为什么要做

| 现状痛点 | 本产品的解法 |
| --- | --- |
| 手机相册爆满，云盘要按月付费、还会压缩画质 | 家里已有 NAS，容量是自己的，原图无损 |
| 网盘封号/清数据/隐私条款变更，资料不安全 | 数据不出内网，公网只走自己的 DDNS |
| 手动拷贝要插线、开电脑、拖文件夹 | 连上 WiFi 自动增量备份，无感 |
| 大视频传到一半切后台就断，得从头来 | 分片上传 + 断点续传，杀进程也能续 |

**目标用户**：拥有 NAS（群晖/威联通/绿联/自建）的个人用户，核心是自己用，次要支持家庭成员独立账号。

---

## 2. 核心场景

**S1 · 回家自动备份（主路径）**
进家门连上 WiFi → 后台唤起 → 扫描相册新增 → 比对指纹 → 上传 → 通知"已备份 32 张"。
用户全程不打开 App。

**S2 · 旅行回来倒素材**
一次 3000+ 张照片 / 20 段 4K 视频。耗时几十分钟，中途可能接电话、切后台、出门切 4G。
→ 要求：分片续传、网络切换不中断、进度可恢复。

**S3 · 在外手动传文件**
4G 环境下想把一份 PPT 传回 NAS 存档。
→ 手动单文件上传，可临时允许蜂窝网络，带流量提示。

**S4 · 首次整机迁移**
换手机时把旧机的照片、通讯录、文档一次性归档。

**S5 · 查有没有传成功**
偶尔打开 App 确认"最后同步时间"和失败任务，一键重试。

**S6 · 不同内容分开放，不要全塞一个目录**
相机照片想进 `/photo/2026`，微信收到的图想进 `/photo/wechat`，工作文档想进 `/documents`，
而不是全部倒进一个 `phone-backup` 目录里。
→ 每个同步源单独指定 NAS 落点 + 子目录规则。

---

## 3. 功能清单与优先级

### M1 · 连接管理 `P0`
- 首次配置向导：NAS 地址（内网 IP / DDNS 域名）+ 端口 + 账号密码
- **双地址冗余**：内网地址优先 → 探测失败自动切外网地址
- 连接自检：延迟、吞吐、剩余空间一次探测出来
- 自签 HTTPS 证书的指纹确认（避免明文裸奔，也不硬拦）

### M2 · 相册备份 `P0`
- 自动备份总开关
- **按相册粒度**选择：相机 / 截图 / 微信 / 下载 / 其他，各自独立开关
- 备份触发条件：`仅 WiFi`｜`仅充电`｜`同时满足`（可配）
- 增量三重过滤：`文件名+尺寸` 粗筛 → `mtime` → `内容指纹` 精确去重
- 特殊格式处理：HEIC 原图保留、Live Photo 的 `.mov` 伴生、ProRAW、连拍
- 状态呈现：`已备份 12,480 · 待备份 32`，带进度环
- 时间轴视图标注哪些已落盘
- **每个来源可单独指定 NAS 落点**：如 `相机胶卷 → /photo/2026`、`微信 → /photo/wechat`；见 M4

### M3 · 文件同步 `P0`
- 浏览手机目录（Android 走 MediaStore / SAF，iOS 走 Files Provider）
- 勾选文件夹作为同步源，支持多目录
- 扩展名白/黑名单（如只同步 `pdf/docx/xlsx`）
- **本地目录 → NAS 目录映射**：每个勾选的源都显示目标路径，可逐个修改；见 M4
- **外部分享入口**：从微信/浏览器"分享到 NAS 同步"直接单文件上传

### M4 · NAS 目标目录选择与映射 `P0`

**为什么必须有**：NAS 上通常已经有自己整理好的目录体系（`photo/`、`documents/`、`media/`）。
如果 App 只往一个写死的 `phone-backup/` 里倒，用户就没法把资料并进既有结构，等于在 NAS 上又多开了一个混乱的孤岛。

- **远程目录浏览器**：下钻 NAS 目录树，支持返回上级与面包屑跳转
- **按源指定落点**：每个同步源（相册分组 / 本地目录）单独指定目标根目录；不指定则继承全局默认
- **子目录规则**四选一：
  - `按日期` → `{yyyy}/{MM}/`（默认）
  - `按相册名` → 保留原始分组结构，如 `相机胶卷/`
  - `平铺` → 全部丢进所选目录，不建子目录
  - `自定义模板` → 支持 `{yyyy} {MM} {dd} {deviceName} {albumName}` 变量
- **预检**：选择目录时即时校验可写权限、符号链接、目标卷剩余空间，不通过就拦住不让提交
- **新建文件夹**：可在 NAS 上直接建目录，不用切回 NAS 后台
- **路径预览**：底部实时显示最终落点，如 `/photo/2026/{yyyy}/{MM}/IMG_2049.HEIC`
- **常用位置**：最近使用的目录 + 照片归档 / 文档等快捷入口
- 冲突提醒：两个同步源指向同一目录时提示（允许，但用户要知情）

**服务端约束（安全）**

- `GET /api/v1/fs/list?path=` 只允许在配置的**根白名单**内下钻，拒绝 `../` 路径穿越与符号链接逃逸
- `POST /api/v1/fs/mkdir` 同样受白名单约束
- 只读目录在列表里返回 `writable: false`，客户端置灰不可选

**边界**：这个选择器只服务于"挑选同步落点"，不是完整的 NAS 文件管理器 —— 不做重命名、移动、删除、预览、播放。

### M5 · 传输队列 `P0`
- 三态分组：进行中 / 已暂停 / 失败
- 单任务：文件名、大小、进度、实时速度、剩余时间
- 全局：总进度、并发数（默认 3）、上行限速
- 失败分类与重试：网络中断 / 空间不足 / 权限丢失 / 服务端拒绝，指数退避
- 传输完成系统通知（可关）

### M6 · NAS 服务端 `P0`
- 传输接口：`GET /api/v1/ping`、`POST /api/v1/uploads/init`、`PUT /api/v1/uploads/{id}/chunks/{n}`、`POST /api/v1/uploads/{id}/complete`、`GET /api/v1/uploads/{id}`、`DELETE /api/v1/uploads/{id}`、`GET /api/v1/files/hash/{sha256}`
- 目录接口：`GET /api/v1/fs/list?path=`、`POST /api/v1/fs/mkdir`、`GET /api/v1/fs/stat?path=`（返回可写性与卷剩余空间）、`GET /api/v1/fs/recent`
- **秒传**：init 带 sha256，服务端已有则直接命中原件、零流量。同卷走**硬链接**（O(1)，不额外占空间），跨卷退化为本地复制（手机仍零流量）
- **分片续传**：默认 4 MB；服务端按 `sha256 + size + 落点路径` 定位未完成任务，返回已收分片位图，客户端只补缺片。杀进程 / 切网 / 重启手机都能原地恢复
- **路径映射 `roots`**：`[{ virtual, disk }]` —— `virtual` 是 App 里显示的路径（**与 DSM 共享文件夹同名**），`disk` 是容器内实际路径。两者刻意分离：群晖的 `/photo` 物理上在 `/photo`，跨存储空间时更是完全不同路径
- **启动自检**：读 `/proc/self/mountinfo` 校验每个根是否真被挂载，拦下「Docker 自动创建幽灵目录、文件写进去却不在 DSM 里」这类极难排查的故障；不可写 / 空间不足也在启动时就报出来
- **零依赖实现**：仅用 Node 内置 `http` 与 `node:sqlite`，无 `node_modules`，单容器部署
- 元数据表：`files` / `uploads` / `chunks` / `trash` / `devices` / `recent_targets` / `settings`
- 回收站：删除进回收站，保留 30 天；每小时清理过期项与超过 24 小时无活动的中止任务

### M7 · 安全 `P1`
- 全链路 TLS；可选应用层加密（AES-256，密钥只在手机端）
- **设备令牌**：每台设备独立 token，可在 NAS 后台单独吊销
- 排除目录：`Android/data`、聊天 App 缓存等默认不备份
- 目录白名单：服务端限制 M4 目录接口只能在自己配置的根目录内活动，防越权读写

### M8 · 存储与统计 `P1`
- NAS 剩余空间、已用配额
- 累计传输量趋势、类型分布（照片/视频/文档）
- 单设备占用排行

### M9 · 冲突处理 `P1`
- 同名同内容 → 静默跳过
- 同名不同内容 → `保留两份`（默认） / `覆盖` / `跳过`
- 删除策略：手机删了要不要连 NAS 一起删（默认**不删**，NAS 是归档）

### M10 · 扩展模块 `P2`
- 通讯录备份（vCard）· 短信备份 · 微信接收文件抓取
- NAS 侧相册 AI 分类 / 人脸聚类 / 重复图检测

---

## 4. 非功能需求

**后台保活**
- Android：WorkManager 周期任务 + 前台服务常驻通知（"正在同步 32 个文件"），配合 `ignoreBatteryOptimizations` 引导
- iOS：`BGTaskScheduler` 做唤醒，长传走 `background URLSession`（系统托管，杀 App 也能传完）

**断点续传**
- App 启动时读本地队列 → 向服务端查已收分片 → 只补缺失分片
- 杀进程、重启、切网三种情况都必须能原地恢复

**性能**
- 十万张照片的扫描不阻塞 UI（虚拟列表 + 分批 yield）
- 缩略图本地 LRU 缓存，50 MB 上限
- 上传并发默认 3，可按机型调整

**视觉与渲染（磨玻璃 + 胶囊）**

设计语言两条主线，后续新增页面必须遵守：

- **磨玻璃管层级**：卡片 = `白 58% + backdrop-filter: saturate(185%) blur(20px) + 1px 白描边 + inset 上缘高光`。
  底层必须有**可被模糊的内容**（页面光斑），否则磨玻璃退化成一片浅灰，不成立。
- **胶囊管状态**：点元素（按钮 / 标签 / 开关 / 输入 / 面包屑 / 进度条 / toast）一律 `border-radius:999px`；
  面元素（卡片 / 列表组 / 指标块）保持 `24px` 大圆角。**选中态统一为实心主色胶囊**，描边胶囊只表示未选中。

**磨玻璃的真机降级（必须实现，否则中低端机滚不动）**

| 场景 | 触发条件 | 行为 |
| --- | --- | --- |
| 长列表滚动 | 滚动容器 `scroll` 事件 | 临时移除 `backdrop-filter` 换不透明底，停止 120 ms 后恢复 |
| 系统省电 / 无障碍 | `prefers-reduced-transparency: reduce` | 全程不使用半透明层，回退纯色卡片 |
| 低端设备 | RAM < 4 GB 或 Android < 10 | 首次启动写入「简化视觉效果 = 开」 |
| 用户手选 | 设置 → 外观 | `完整 / 简化` 开关，优先级高于自动判定 |

- iOS 必须加 `-webkit-backdrop-filter` 前缀；Android WebView 上大面积模糊开销显著
- 同屏 `backdrop-filter` 元素不超过 12 个，超出的列表项改用纯色底

**功耗**
- 传输中允许熄屏；空闲时不持有 wakelock、不注册定位
- 后台扫描间隔最短 15 分钟，避免被系统判定为耗电应用

**兼容**
- Android 10+ 分区存储：优先 MediaStore，整盘同步才申请 `MANAGE_EXTERNAL_STORAGE`
- iOS 14+ `PHPhotoLibrary` 有限相册授权也能工作

**部署与运维**
- **单容器、零第三方依赖**：只用 Node 内置 `http` 与 `node:sqlite`，没有 `node_modules`，镜像可离线构建
- **启动自检**：校验每个落点根是否真被挂载（读 `/proc/self/mountinfo`）、是否可写、卷剩余空间；异常时直接打印需要补的 `volumes` 配置
- **数据可搬**：元数据库、分片暂存、回收站集中在同一挂载目录下，备份 = 整目录拷贝
- **定时清理**：每小时一次，过期回收站物理删除、超过 24 小时无活动的中止任务释放分片空间
- **HTTPS 交给 NAS 反向代理**，本服务只监听内网 HTTP，不做证书管理

---

## 5. 成功指标

| 指标 | 目标 |
| --- | --- |
| 首次备份完成率 | ≥ 95% |
| 后台被杀后任务恢复率 | 100% |
| 重复文件率 | < 0.5% |
| 千兆内网 1 GB 视频耗时 | ≤ 15 s（并发 3） |
| 每 GB 流量对应的电量消耗 | 优于同类网盘 App |
| 目标目录预检拦截率 | 100%（不可写目录不允许提交） |
| 落点选择后首次写入失败率 | < 0.5%（预检有效性的直接体现） |
| 落点配置错误（挂载缺失）的发现时机 | 100% 在服务启动时暴露，而非首次上传才发现 |
| 端到端验收覆盖 | 66 项全通过（含越权、断点、秒传、冲突四类场景） |

---

## 6. 数据模型

```ts
ServerProfile  { id, name, lanUrl, wanUrl, token, tlsFingerprint, activeUrl, lastLatency, defaultTarget }

// 同步落点：根目录 + 子目录生成规则
SyncTarget     { remoteRoot, subLayout: 'date'|'albumName'|'flat'|'custom', pattern?, label? }

AlbumRule      { albumId, displayName, enabled, count, sizeBytes, target?: SyncTarget }
FolderRule     { id, uri, displayName, enabled, includeExt[], excludeDir[], wifiOnly, chargingOnly, target?: SyncTarget }

SyncTask       { id, fileUri, name, size, sha256?, remotePath, state, uploadedBytes, chunkBitmap, retryCount, errorCode }

// —— 服务端 ——
RootConfig     { virtual, disk, label }        // 路径映射：App 视角 ↔ 容器内视角
FileRecord     { id, sha256, path, size, mtime, deviceId, uploadedAt }
Upload         { id, sha256, size, chunkSize, totalChunks, virtualPath, name, deviceId, status, createdAt, updatedAt }
ChunkRecord    { uploadId, idx, size, at }     // 分片位图，断点续传的依据
TrashItem      { id, virtual, diskPath, size, sha256, deletedAt, purgeAt }
Device         { id, name, platform, lastSeenAt }
Setting        { k, v }                        // conflictPolicy 等
```

**路径映射（服务端 `roots`）** —— 群晖上「想存的地方」和「容器能看到的地方」通常不是同一个路径：

```json
{ "virtual": "/photo", "disk": "/volume1/photo" }
```

| | 含义 | 谁使用 |
| --- | --- | --- |
| `virtual` | App 里显示的路径，与 DSM File Station 中的共享文件夹同名 | 客户端 |
| `disk` | 容器内真实位置，由 `docker-compose` 的 `volumes` 挂载进来 | 服务端 |

**落点解析顺序**：`AlbumRule.target` / `FolderRule.target` → 全局 `ServerProfile.defaultTarget`。
解析结果写入 `SyncTask.remotePath`，因此**任务一旦入队，落点就固定了**——中途改设置不会让已排队任务跑到别处去。

新增一个落点需要两处同时改：服务端 `config.json` 的 `roots`，以及 `docker-compose.yml` 的 `volumes`。
少改一处就会撞上「文件写进去但 DSM 里看不到」，服务端启动自检会把这个情况标出来。

---

## 7. 明确的边界（本期不做）

- 不做双向同步（NAS → 手机），本期只做单向归档
- **不做完整的 NAS 文件管理器**：M4 的目录选择器只用于挑选同步落点，不含重命名、移动、删除、预览、播放
- 不做多用户社交分享
- 不做 iOS 之外的端：桌面端、Web 端不在范围内
