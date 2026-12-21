# NAS 同步（nas_app）

把手机里的照片、视频、文档归档到**自己的群晖 NAS** 的自用应用：`client/` 是 uni-app 手机客户端，
`server/` 是统一 NAS 后端，`guest-inbox/` 是其内部访客收件模块。一个 nas-sync 进程和地址提供家庭备份、访客邀请、上传与分享页。

访客收件管理复用 NAS 管理员会话，不再使用独立拾光密码或地址；访客自身的访问码和上传会话继续隔离。PiGallery2 的照片目录只读挂载，照片请求经 nas_app 的成员权限代理。

## 下载 Android 客户端

最新版 **1.0.49**：[NAS-1.0.49.apk](https://github.com/gkil12/nas-app/releases/download/v1.0.49/NAS-1.0.49.apk)
（18,172,270 字节，SHA-256 `26EDFF368F5331F708C0A73FD339828A59B905FF0D81E3B421E42562D9673460`）。
Android 7.0 及以上（minSdk 23）。版本说明见 [docs/RELEASE-v1.0.49.md](docs/RELEASE-v1.0.49.md)，
全部版本见 [GitHub Releases](https://github.com/gkil12/nas-app/releases)。

![家庭时间线（1.0.49 真机）](docs/screenshots/round21-timeline.png)

## 项目来源

- 开源仓库：<https://github.com/gkil12/nas-app>
- 自研项目，无上游代码；部署环境为群晖 DSM（Docker / Container Manager）。
- 详细文档：需求 [`docs/PRD.md`](docs/PRD.md)、可交互原型 [`docs/prototype.html`](docs/prototype.html)、
  服务端 [`server/README.md`](server/README.md)、客户端 [`client/README.md`](client/README.md)、
  群晖部署 [`deploy/DEPLOY-DSM.md`](deploy/DEPLOY-DSM.md)、访客收件 [`guest-inbox/README.md`](guest-inbox/README.md)。

## 统一部署

1. 复制仓库根目录的 `.env.example` 为 `.env`，按 NAS 实际位置填写存储根目录、访客收件/归档目录、原拾光数据卷名称及照片引擎凭据。
2. 将 NAS 照片根目录挂载给 PiGallery2 时保持只读；访客上传目录使用专用目录。
3. 在仓库根目录运行 `docker compose up -d --build`。
4. 手机管理员在「看板」查看概况，从「照片」浏览 NAS 媒体，从「收件」创建邀请；家庭成员仍按其目录权限浏览和备份。

访客分享页由同一 NAS 服务提供，路径为 `/r/:slug`。H5 分享链接使用当前网页地址；原生 App 根据 NAS 外网、最近可用和内网地址顺序自动生成。默认仅需开放 NAS 服务的 `8686` 端口（另有本机访问的 PiGallery2 管理端口）。

新安装请先按 [`deploy/DEPLOY-STACK.md`](deploy/DEPLOY-STACK.md) 完成 PiGallery2 的管理员初始化与目录权限配置；根目录 `.env` 中的引擎密码不会自动创建引擎账号。

## 主要功能

- **真断点续传** —— 4 MB 分片 + 服务端位图记账。切网、杀进程、手机重启，进度都还在。
- **秒传去重** —— 同内容的文件在 NAS 上只占一份空间（同卷硬链接，O(1)；跨卷自动退化为本地复制，手机仍零流量）。
- **落点自由** —— NAS 上任意子目录都能作为目标，在 App 里逐层选，也可以按扩展名分流。
- **原生枚举** —— 相册走 MediaStore / PhotoKit，任意目录走 SAF / 文档选择器，不靠「用户一个个挑」。
- **可选端到端加密** —— 本地先 AES-256-GCM 再上传，主密钥不落盘；解锁/锁定随时可切。
- **通讯录备份** —— 读成 vCard 3.0 落到 NAS，按日期留版本，不覆盖上一份。
- **删除可回收** —— 删掉的先进回收站（保留 30 天），可逐个恢复；原位被占用时自动改名让路，绝不覆盖现有文件。
- **设备令牌** —— 一台设备一张令牌，可签发 / 改名 / 轮换 / 吊销 / 恢复 / 彻底删除；明文只在签发那一刻出现一次。
- **家庭成员与数据隔离** —— 一个实例 = 一个家庭，成员各有自己的数据空间与被分配的存储目录；
  内置「家庭」成员承接升级前的全部数据（不可删、不可改名）。
- **NAS 照片浏览** —— PiGallery2 随统一 Compose 部署，手机端浏览经 nas_app 服务端代理并按成员目录授权。
- **统计与搜索** —— 文件数/总量/类型分布/Top 设备/配额/卷空间，按天入库趋势，跨根目录文件名搜索。
- **零第三方依赖** —— 服务端只用 Node 内置模块（`node:http` + `node:sqlite`），镜像里就几个 js 文件。

### 近期新增（1.0.48–1.0.49）

- **持久分享** —— 单路径分享支持访问码、有效期、最大次数与列目录/下载/上传权限；逐条访问日志可在分享详情查看，`GET /s/:token` 是可直接打开的浏览器分享页。
- **家庭相册** —— 家庭时间线（月份跳转、日期范围、成员/设备/相册筛选）、家庭记忆（那年今日、事件、月度精选、相似照片、照片地图、人物、多人协作相册）、文件搜索的标签/地点/日期筛选。
- **自动备份与运维** —— 自动备份配置与增量计划、运维看板、成员配额与空间看板、目录快照与批量改动告警、审计筛选、Prometheus `GET /metrics`。
- **文档与批量操作** —— 文本/Markdown/PDF 预览、批量移动、回收站恢复/清空、批量打标签、ZIP 打包下载。
- **体验与性能** —— 加密目录只读浏览、离线缓存（上限 200 条/200MB）；共享路由查表与 SQLite 配额复合索引等（本地微基准，见 [docs/PERFORMANCE-ROUND20.md](docs/PERFORMANCE-ROUND20.md)、[docs/PERFORMANCE-ROUND21.md](docs/PERFORMANCE-ROUND21.md)）。

完整接口与限制见 [docs/features.md](docs/features.md)，真机验收记录见 [docs/REAL-DEVICE.md](docs/REAL-DEVICE.md)。

## 技术栈

| 端 | 选型 |
| --- | --- |
| 服务端 | Node.js ≥ 22.5（用到 `node:sqlite`）· 零第三方依赖 · Docker 单容器 · 可选内置 TLS |
| 客户端 | uni-app 3（`@dcloudio/uni-app` 3.0.0-5020420260813003）· Vue 3.4 · TypeScript 5.4 · Pinia 2 · Vite 5.2 |
| 加密 | 自研纯 JS AES-256-GCM（`shared/aes.ts`）+ PBKDF2；`crypto.subtle` 不可用时走 js 引擎路径 |
| 存储 | NAS 文件系统 + SQLite 元数据库（`data/meta.db`）+ 分片暂存 + 回收站 |
| 测试 | 服务端：`node test/*.mjs`（真起服务、真写盘、真算 sha256）；客户端：`vue-tsc` 类型检查 + 自研 TS 测试运行器 |
| 部署 | Docker Compose（群晖 Container Manager）· 可选 DSM 反向代理 |

## 目录结构

```text
nas_app/
├── docker-compose.yml              一键部署 nas-sync、访客收件与 PiGallery2
├── .env.example                    统一部署环境变量模板（复制为根目录 .env）
├── guest-inbox/                    拾光访客收件服务、网页入口与测试
├── docs/
│   ├── PRD.md                      需求文档（模块 M1–M10、场景 S1–S6、非功能需求）
│   ├── prototype.html              可交互原型（可直接在浏览器里点）
│   ├── MODE-REFACTOR-PLAN.md       单根模型 / 家庭成员 / 副模式重构方案
│   ├── PHOTO-MANAGER-PLAN.md       相册与照片引擎方案
│   └── UPGRADE-*.md                分批升级的实施记录（BATCH1/2/5/6 等）
│
├── server/                         服务端 · Node 22 内置模块 · Docker 单容器
│   ├── src/
│   │   ├── index.js                入口：装配配置、路由、优雅退出
│   │   ├── config.js               配置与环境变量解析（含 TLS / 配额 / 引擎参数校验）
│   │   ├── db.js                   SQLite 元数据库、成员与令牌表、迁移
│   │   ├── auth.js                 主令牌 / 管理员会话 / 设备令牌鉴权
│   │   ├── paths.js                成员存储目录白名单（安全边界，最长匹配）
│   │   ├── safe-path.js            路径穿越与软链接防护
│   │   ├── selfcheck.js            启动自检（挂载点、权限、空间）
│   │   ├── engine.js               PiGallery2 照片引擎代理（建号/权限/对账）
│   │   ├── ratelimit.js            失败限速与封锁
│   │   ├── cli.js                  运维命令（init / check / mounts / roots / token / user / fsck / backup）
│   │   └── routes/                 family、files、photos、uploads、system、ops、snapshots、backup、family-extras 等
│   ├── test/                       config / paths / ratelimit / engine / e2e（+ phase1、phase5）
│   ├── config.example.json         配置模板（含大量「为什么这么配」的注释）
│   ├── docker-compose.yml          群晖部署入口（落点映射、TLS、照片引擎、healthcheck）
│   ├── Dockerfile
│   ├── package.json                `start` / `dev` / `test`
│   └── README.md                   服务端部署、API 与设计要点
│
├── client/                         App · uni-app + Vue3 + TypeScript + Pinia
│   ├── src/
│   │   ├── shared/                 纯逻辑，零平台依赖，能被 Node 直接单测（含 aes.ts、vcard、glob、统计切片）
│   │   ├── api/                    服务端契约与 HTTP 适配
│   │   ├── core/                   传输内核，不认识 uni 也不认识 Vue
│   │   ├── platform/               平台适配层 —— 只有这里知道 uni 的存在（MediaStore / SAF / 通讯录）
│   │   ├── stores/                 Pinia
│   │   ├── components/             磨玻璃 + 胶囊的公共组件
│   │   ├── pages/                  页面（含 pages.json 路由与 manifest.json 应用配置）
│   │   └── static/ styles/
│   ├── test/                       harness.ts / run.ts / register.mjs —— 自研 TS 测试运行器
│   ├── package.json                `dev:h5` / `build:h5` / `dev:app` / `type-check` / `test` / `verify`
│   └── README.md                   客户端开发与打包说明
│
└── deploy/
    ├── DEPLOY-DSM.md               群晖部署手册（含「照片引擎」一节）
    └── make-package.py             把 server 打包成可上传的 zip
```

## 运行与构建

### 服务端（群晖）

```bash
# 1. 传代码
ssh 你的用户名@NAS_IP
sudo mkdir -p /volume1/docker/nas_app && sudo chown -R 你的用户名:users /volume1/docker/nas_app
# 退出后
scp -r server/* 你的用户名@NAS_IP:/volume1/docker/nas_app/
```

```yaml
# 2. 改 docker-compose.yml —— 唯一必改的地方
    environment:
      NAS_ROOTS: "/nas-data:/volume2/nas-data"   # 按你的 NAS 实际路径调整
    volumes:
      - /volume2/nas-data:/volume2/nas-data      # 与上面的 disk 同名
```

```bash
# 3. 起
cd /volume1/docker/nas_app
sudo docker compose up -d --build && sudo docker compose logs -f
```

启动日志末尾会打印自检结果。**令牌只显示前缀**，完整值在 NAS 上执行
`sudo docker exec nas-sync node src/cli.js token` 获取，App 配对时要用。
完整说明（反向代理、运维命令、故障排查、API 清单）见 [`server/README.md`](server/README.md)。

运维命令（都在容器内执行，不依赖宿主机装 node）：

```bash
sudo docker exec nas-sync node src/cli.js check     # 自检：挂载、权限、空间
sudo docker exec nas-sync node src/cli.js mounts    # 生成该补的 volumes 片段
sudo docker exec nas-sync node src/cli.js roots     # 虚拟路径 → 磁盘路径对照
sudo docker exec nas-sync node src/cli.js token     # 打印设备令牌
sudo docker exec nas-sync node src/cli.js user list # 家庭成员
```

本机开发服务端（需要 Node ≥ 22.5）：

```bash
cd server
npm run dev      # node --watch src/index.js
npm start        # node src/index.js
```

### 客户端

```bash
cd client
npm install
npm run dev:h5        # 浏览器里跑，开发调试
npm run type-check    # tsc（含 .vue 模板）
```

用 HBuilderX 打开 `client/` 目录即可打包 Android / iOS（`npm run build:app` 为 uni-app 的 app 构建）。
完整说明见 [`client/README.md`](client/README.md)。

### 测试

```bash
cd server && npm test        # config → ratelimit → paths → engine → e2e，逐段串行
cd client && npm run verify  # 类型检查（含 .vue 模板）+ TS 全链路测试
```

两边都会**真起一个服务端**、真写磁盘、真算 sha256，并校验落点文件的哈希与源文件一致。
端口随机、数据写临时目录（`data-test-*`），跑完即毁，不碰你的真实 NAS。

最新一轮（2026-12-20）：`server npm test` → 50/50、15/15、59/59、90/90、295/295，node:test 43/43；
`client npm run verify` → 1341/1341、141/141、23/23。项数以每次 `npm test` 的实际输出为准。

## 数据与依赖说明

### 未入库内容

| 路径 | 说明 | 是否入库 |
| --- | --- | --- |
| `client/node_modules/` | 前端依赖，`npm install` 可重建 | 否 |
| `.workbuddy/` | 本地 AI 助手工作目录（记忆、探针脚本、草稿） | 否 |
| `server/data/` | 运行时元数据库、分片暂存、回收站、设备令牌（含真凭据） | 否 |
| `server/data-test*/`、`server/data-cfgtest*/` | 测试残渣，整族忽略（`meta.db` 与 `token.txt` 里是真凭据） | 否 |
| `server/config.json` | 落点映射配置，含本机真实路径（模板见 `config.example.json`） | 否 |
| `client/.tmp-test-srv-*/` | 客户端集成测试起的临时服务端数据（每个约 70 MB） | 否 |
| `deploy/*.zip`、`dist/`、`unpackage/`、`*.log` | 打包与构建产物、日志 | 否 |

还原配置：`cd server && node src/cli.js init`（从 `config.example.json` 生成 `config.json`）。

### 主要环境变量（服务端）

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `NAS_ROOTS` | — | 落点映射，`virtual:disk` 逗号分隔或 JSON 数组；与 `config.json` 二选一，环境变量优先 |
| `NAS_DATA_DIR` | `./data` | 元数据库与暂存目录（compose 里为 `/data`） |
| `NAS_DEFAULT_TARGET` | `/nas-data/手机备份` | App 默认落点 |
| `NAS_CHUNK_SIZE` | `4194304` | 分片大小（4 MB） |
| `NAS_QUOTA` | `0`（不限） | 归档总量上限，接受 `2TB` / `500GB` / 字节数 |
| `NAS_TLS_KEY` / `NAS_TLS_CERT` | — | 内置 TLS，必须成对出现（只给一个会拒绝启动） |
| `NAS_TLS_MIN` | `TLSv1.2` | 最低 TLS 版本（可提到 `TLSv1.3`） |
| `NAS_CORS_ORIGIN` | `*` | H5 跨域来源，可给逗号分隔白名单 |
| `NAS_TRUST_PROXY` | `false` | 是否信任反代头（`X-Forwarded-For` / `CF-Connecting-IP` / `X-Real-IP`，只有前面确有自己的反代时才开） |
| `NAS_HOST` | `0.0.0.0` | 监听地址；设 `::` 同时监听 IPv4+IPv6（双栈） |
| `NAS_ACCESS_ROUTES` | — | 接入端点目录 `kind=url` 逗号分隔（`ipv6`/`p2p`/`tailscale`/`cloudflare`/`relay`），由 `/api/v1/ping` 的 `access` 块下发给客户端 |
| `NAS_AUTH_FAIL_LIMIT` / `_WINDOW` / `_LOCK` | `20` / `300` / `60` | 失败限速：次数 / 窗口秒 / 封锁秒；只数 401，成功一次清零 |
| `ENGINE_URL` / `ENGINE_ADMIN_USER` / `ENGINE_ADMIN_PASSWORD` | — | 照片引擎（PiGallery2）地址与管理员凭据；`member` 模式下缺管理员凭据会拒绝启动 |
| `ENGINE_MODE` | `member` | `member` 双层隔离（引擎侧按成员建号建权限）/ `admin` 单层（服务端自己过滤路径） |
| `ENGINE_API_PATH` / `ENGINE_SESSION_TTL_MS` / `ENGINE_TIMEOUT_MS` | `/pgapi` / `21600000` / `15000` | 引擎 API 前缀、会话缓存、转发超时 |

服务端不含内置口令：主令牌由环境变量/文件管理，设备令牌在 NAS 上签发，引擎凭据只走环境变量。
仓库内已移除敏感配置。

## 备注

### 关键设计（踩过的坑，改代码前先读）

1. **`virtual` 与 `disk` 必须分开**：NAS 共享文件夹的虚拟名与容器内实际挂载路径可以不同。
   服务端维护显式映射：`virtual` 是 App 里显示的路径（对齐 DSM File Station），`disk` 是容器内实际路径。
2. **幽灵目录：宁可启动失败，也不静默写错位置**：compose 里的 `disk` 在宿主机上不存在时，Docker 会默默建一个空目录挂进去，
   文件落在 DSM 看不见的地方。服务端三层防线：启动时读 `/proc/self/mountinfo` 验证挂载点、根不存在时拒绝一切读写
   （`ROOT_NOT_MOUNTED`）、**刻意不自动创建**用户的 NAS 目录。配置路径被建成目录时同样拒绝启动。
3. **断点续传靠服务端记账，不靠客户端记忆**：分片原子落盘后在 SQLite 登记位图；客户端重启后再 `init`，
   服务端按 `sha256 + size + 落点` 找回同一任务并返回已收分片，客户端只补缺的。换设备、重装 App、清缓存都不影响续传。
4. **传输内核不认识 uni，也不认识 Vue**：`client/src/core` 与 `shared` 不 import 任何 uni API，平台能力通过
   `SourceAdapter` / `HttpAdapter` 注入 —— 这样内核能在 Node 里对着真实服务端跑完整验收；新增的相册/SAF 来源只实现
   `readRange` / `stat`，加密写成 `SourceAdapter` 装饰器包在最外层，分片/续传/秒传/并发全部原样复用。
5. **加密的核心不是算法，是钥匙放哪**：AES-256-GCM 是纯 JS 实现（App 的 WebView 在 `file://` 下没有 `crypto.subtle`），
   两条引擎路径逐字节对照 `node:crypto`；主密钥刻意不落盘，口令 + 盐现算 PBKDF2，冷启动要重输。
6. **单根 + 成员白名单**：成员只能写进**第一个根**下被分配的相对目录（`users.dirs`），多根部署时其余根只对主令牌/管理员开放；
   分配不得互相包含，改分配后要同步引擎侧路径权限并作废该成员的缓存会话。

### 已知边界（有意没做，不是遗漏）

| 边界 | 现状 | 为什么 |
| --- | --- | --- |
| 后台自动增量同步 | 前台条件下可按 WiFi / 充电 / 时间段评估并运行增量 runner；系统级后台调度未实现 | 真后台同步要 WorkManager / BGTaskScheduler 原生插件，各家省电策略都不同 |
| 双向同步 | 单向归档 | 「归档不是镜像」：手机删掉的**不**联动删 NAS |
| 原生桥真机验证 | 已在 Android 13 平板实测到 1.0.49（见 `docs/REAL-DEVICE.md`）；iOS 未验证 | iOS 仍需签名构建与真机；`plus.android` 在 Node 里跑不了 |
| 成员与邀请接口文档 | 服务端已实现（`routes/family.js`、`routes/tokens.js`） | `server/README.md` 的 API 表尚未覆盖全部成员/邀请端点，**待补充** |

### 补充说明

- 默认端口 `8686`（`server/config.example.json` 与 compose 一致），健康检查探针为 `GET /api/v1/ping`，
  且会自动跟随是否启用内置 TLS 切换 http/https。
- 跨卷允许挂载：`/volume1/docker/nas_app/data` 与 `/volume2/nas-data` 不同卷互不影响；秒传在同卷内走硬链接，
  跨卷退化为本地复制（手机端仍然零流量）。
- 群晖共享文件夹属主不是 root（compose 里的 `user:` 需按 `id <用户名>` 实测替换）；
  填错的表现是文件能写进去但 DSM 里属主异常且无法删除。
