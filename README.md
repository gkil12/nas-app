# NAS Sync · 手机资料归档到你自己的 NAS

一个自托管的家庭 NAS 同步套件：**uni-app 手机客户端 + 零第三方依赖的 Node 服务端**。
把手机里的照片、视频、文档归档到自己的群晖 NAS——不走第三方云，数据只在自己的设备上。

## 下载 Android 客户端

最新安装包见 [GitHub Releases](https://github.com/gkil12/nas-app/releases/latest)（`NAS-1.0.45.apk`，约 18 MB）。

- 系统要求：Android 7.0 及以上（minSdk 23）
- 安装：把 APK 传到手机后，按系统提示允许「安装未知来源应用」
- 首次打开：按引导填写 NAS 地址，或扫描服务端生成的邀请二维码

## 主要功能

- **真实断点续传**：4 MB 分片 + 服务端位图记账，切网、杀进程、手机重启后进度还在。
- **秒传去重**：同内容文件在 NAS 上只占一份空间（同卷硬链接；跨卷退化为本地复制）。
- **灵活落点**：任意子目录都能作为目标，可按扩展名分流，也可按年 / 月 / 相册归档。
- **原生媒体枚举**：相册走 Android MediaStore / iOS PhotoKit，目录走 SAF / 文档选择器。
- **可选端到端加密**：本地先 AES-256-GCM 再上传，主密钥不落盘，解锁 / 锁定随时可切。
- **通讯录备份**：读成 vCard 3.0 落到 NAS，按日期留版本，不覆盖上一份。
- **回收站**：删除进回收站（默认保留 30 天），可逐个恢复；原位被占用自动改名让路。
- **设备令牌**：一台设备一张令牌，签发 / 改名 / 轮换 / 吊销 / 恢复 / 彻底删除；明文只出现一次。
- **家庭成员与数据隔离**：一个实例一个家庭，成员各有数据空间和分配的存储目录。
- **照片浏览**：可选接入 PiGallery2，经 nas-sync 服务端代理并按成员目录授权。
- **访客收件**：`guest-inbox/` 提供访客邀请、上传与分享页（`/r/:slug`）。
- **统计与搜索**：文件数 / 总量 / 类型分布 / 入库趋势 / 文件名搜索。
- **多路径链接层**：7 种接入方式在同一个池里并发探测，自动选最快并失败回退。

## 链接层：7 种接入方式

| 方式 | kind | 场景 |
| --- | --- | --- |
| 局域网 | `lan` | 在家直连 NAS |
| 公网地址 | `wan` | 公网 IP / 域名 / 反代 |
| IPv6 | `ipv6` | 双栈直连 |
| P2P | `p2p` | 自建 UDP rendezvous 打洞 |
| Tailscale | `tailscale` | Tailnet 内网地址 |
| Cloudflare | `cloudflare` | Cloudflare Tunnel 地址 |
| 中转 | `relay` | 内置 WebSocket 中转（`NAS_RELAY_*`） |

`client/src/core/linkLayer.ts` 对地址做规范化、并发探测和最快可用选择，失败自动回退；
服务端通过 `GET /api/v1/ping` 的 `access.routes` 下发接入端点，也可由 `NAS_ACCESS_ROUTES`
（`kind=url` 逗号分隔）在部署侧配置。具体开关见 [server/README.md](server/README.md)。

## 技术栈

| 端 | 选型 |
| --- | --- |
| 服务端 | Node.js ≥ 22.5（`node:sqlite`）· 零第三方依赖 · Docker 单容器 · 可选内置 TLS |
| 客户端 | uni-app 3 · Vue 3.4 · TypeScript 5.4 · Pinia 2 · Vite 5.2 |
| 加密 | 纯 JS AES-256-GCM + PBKDF2（`client/src/shared/aes.ts`） |
| 存储 | NAS 文件系统 + SQLite 元数据库（`data/meta.db`）+ 分片暂存 + 回收站 |
| 测试 | 服务端 `node --test test/*.mjs`；客户端 `vue-tsc` 类型检查 + 自研 TS 测试运行器 |
| 部署 | Docker Compose（群晖 Container Manager）· 可选 DSM 反向代理 |

## 快速开始

### 1. 服务端（推荐 Docker Compose）

```bash
cp .env.example .env
# 按 .env 注释修改 NAS_SHARE_PATH / NAS_ROOTS / NAS_DATA_PATH 等真实路径
docker compose up -d --build
```

启动后 `GET http://<NAS-IP>:8686/api/v1/ping` 应返回 200。完整部署、反代、内置 TLS、
PiGallery2 接入与故障排查见 [server/README.md](server/README.md)。

本地开发（Node ≥ 22.5，无需 `npm install`）：

```bash
cd server
npm run dev    # node --watch src/index.js
npm start
```

### 2. 客户端

```bash
cd client
npm install
npm run dev:h5        # 浏览器里跑，开发调试
npm run type-check    # tsc（含 .vue 模板）
npm run build:h5      # 构建静态产物
```

打包 Android / iOS：用 HBuilderX 打开 `client/` 目录。更多见 [client/README.md](client/README.md)。

## 验证

```bash
cd server && npm test       # 服务端单元 + e2e
cd client && npm run verify # 类型检查 + 全链路测试
```

测试会真起一个服务端、真写磁盘、真算 sha256；端口随机、数据写临时目录，跑完即毁。
服务端只有 Node 内置模块；客户端依赖在 `client/package.json`。

## 目录结构

```text
nas_app/
├── docker-compose.yml      一键部署 nas-sync + PiGallery2
├── .env.example            部署环境变量模板
├── server/                 Node 服务端 · 零第三方依赖 · Docker 单容器
│   ├── src/                入口 config · auth · db · safe-path · routes/ ...
│   ├── test/               config / paths / e2e ...
│   ├── config.example.json 配置样例
│   └── README.md           服务端部署与 API 文档
├── client/                 uni-app + Vue 3 + TypeScript 客户端
│   ├── src/{api,core,platform,shared,stores,components,pages}/
│   ├── test/               自研 TS 测试运行器
│   └── README.md           客户端开发与打包说明
└── guest-inbox/            访客收件模块（邀请 / 上传 / 分享页）
```

## 安全与隐私

- 仓库内不含令牌、密码、证书或真实地址；`.env.example`、`config.example.json` 均为占位示例。
- 运行数据（`server/data/`、`server/config.json`、`.env`）已被 `.gitignore` 排除。
- 请只在可信网络或合法授权范围内使用本工具。

## License

[MIT](LICENSE) © nas-app contributors
