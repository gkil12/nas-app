<div align="center">

# NAS Sync

**手机资料归档，回到你自己的 NAS。**

[![GitHub Release](https://img.shields.io/github/v/release/gkil12/nas-app?style=flat-square&label=Android%20APK)](https://github.com/gkil12/nas-app/releases/latest)
[![License](https://img.shields.io/github/license/gkil12/nas-app?style=flat-square&color=blue)](LICENSE)
![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A522.5-3C873A?style=flat-square&logo=nodedotjs&logoColor=white)
![uni-app](https://img.shields.io/badge/uni--app-Vue%203-42B883?style=flat-square)

**自托管 · 零第三方依赖服务端 · 一个 Docker 容器就够**

</div>

> 不经过第三方云，不需要外网账户。一个 Docker 容器，一台 NAS，把手机里的照片、视频、文档和通讯录，安安静静地收进自己家里。

---

## 核心功能

### 01 · 真实断点续传

**4 MB 分片 + 服务端位图记账，切网、杀进程、手机重启后进度还在。**

文件按 4 MB 切片，每一片由服务端原子落盘（先写 `.tmp` 再 `rename`），随后在 SQLite 里记下一条位图记录。客户端重启后重新调用 `POST /api/v1/uploads/init`，服务端按 `sha256 + size + 落点路径` 找回同一个未完成任务并返回 `received: [0,1]`，客户端只补缺的那几片即可。切网、杀进程、手机重启都不影响；「传输详情」页的分片网格会把续传进度逐格点亮。

### 02 · 秒传去重

**同内容文件在 NAS 上只占一份空间。**

`uploads/init` 先比对 SHA-256：命中已有同内容文件时直接返回 `instant: true`，一个字节都不用再传。同卷用 `link()` 建硬链接，O(1)、不占额外空间、两份共享同一个 inode；跨卷退化为服务端本地复制。手机侧始终是零流量，响应里的 `reason` 会说明是 `same-path`、`dedup-link`、`dedup-copy` 还是 `skipped-by-policy`。

### 03 · 灵活落点

**任意子目录都能成为目标，也可按扩展名、年 / 月 / 相册自动归档。**

根目录 + 子目录规则拼出最终的 `remotePath`：文件可按扩展名分流（文档 / 音频 / 视频 / 压缩包 / 其他），也能按年 / 月 / 相册归档。目录选择器可以一层层下钻、顺手新建目录，每一项都带 `writable` 和卷剩余空间。**落点在入队时固定**——之后再改设置，也不会让已经排队的任务改道。

### 04 · 原生媒体枚举

**相册走 Android MediaStore / iOS PhotoKit，目录走 SAF / 文档选择器。**

照片不用先拷出来再选：系统相册资产经原生桥直接枚举（`media:<assetId>`），支持时间范围、相册、类型筛选和连拍折叠；Android SAF / iOS 文档选择器负责任意授权目录。所有来源都收敛成一个 `SourceAdapter`（只有 `readRange` / `stat`），所以分片、断点续传、秒传的传输内核一行都不用改。

### 05 · 可选端到端加密

**本地先 AES-256-GCM，再上传；主密钥不落盘，解锁 / 锁定随时可切。**

加密是一个包在 `SourceAdapter` 最外层的装饰器，不会漏掉任何一类文件。口令 + 盐现场做 PBKDF2（210k 迭代），解锁后主密钥只活在内存里，冷启动要重新输入。纯 JS 的 AES-256-GCM 解决 App WebView 在 `file://` 下没有 `crypto.subtle` 的问题；两套引擎的密文与 `node:crypto` 逐字节对照。

### 06 · 通讯录备份

**读成 vCard 3.0 落到 NAS，按日期留版本，不覆盖上一份。**

Android 走 ContactsContract，iOS 走 CNContactStore；导出前可预览确认，号码归一化、octet 折行都按 vCard 3.0 处理。每天一份带日期的备份，上一份不会被覆盖。

### 07 · 回收站

**删除先进回收站，默认保留 30 天，可逐个恢复。**

原位被占用时自动改名让路（`IMG_1 (1).HEIC`），不会覆盖新文件；批量恢复时单项失败不影响其余项；过期清理每小时跑一次，超过 24 小时没有动静的上传任务会被标记中止并释放分片空间。

### 08 · 设备令牌

**一台设备一张令牌：签发 / 改名 / 轮换 / 吊销 / 恢复 / 彻底删除。**

明文令牌只在 `POST` 与 `rotate` 的响应里出现一次，之后库里只存 SHA-256。管理凭据全部要求主令牌（root）；吊销是软操作，彻底删除要显式带 `?purge=1`——「知道有哪台设备曾经连过」本身就有价值。

### 09 · 家庭成员与数据隔离

**一个实例一个家庭，成员各有数据空间和分配好的存储目录。**

管理员为成员分配文件夹白名单（彼此不得包含），成员只能看到自己名下的文件、上传任务和回收站条目，越权一律返回 404。管理员可以在「家庭成员」里建成员、分配目录、生成邀请码。

### 10 · 照片浏览

**可选接入 PiGallery2，经 nas-sync 服务端代理并按成员目录授权。**

`ENGINE_MODE=member` 使用成员自己的引擎账号转发（引擎侧也会 403，双层隔离），`admin` 模式才是单层过滤。`GET /api/v1/photos/engine` 能探测「成员漏配引擎账号」这类不报错的断链。

### 11 · 访客收件

**`guest-inbox/` 提供访客邀请、上传与分享页（`/r/:slug`）。**

访客打开一条链接，不用注册、不用装客户端，就能把文件传进你指定的收件箱。邀请码、上传进度、分享页面一应俱全；文件仍走同一套落盘、续传与安全边界。页面长这样：

<p align="center">
  <a href="docs/screenshots/guest-inbox-desktop.png"><img src="docs/screenshots/guest-inbox-desktop.png" alt="访客收件页 · 桌面端" width="72%"></a>
  <a href="docs/screenshots/guest-inbox-mobile.png"><img src="docs/screenshots/guest-inbox-mobile.png" alt="访客收件页 · 手机端" width="19%"></a>
</p>

<p align="center"><sub>访客收件页（`/r/inbox-demo`）· 左：桌面端 · 右：手机端</sub></p>

### 12 · 统计与搜索

**文件数 / 总量 / 类型分布 / 入库趋势 / 文件名搜索。**

`GET /api/v1/stats` 给出文件数、总字节、按类型分布、Top 设备、配额和卷空间；`/api/v1/stats/trend?days=` 按天聚合（1–365 天，缺日补 0）；文件名搜索跨全部根目录，至少 2 个字符，`limit` 最多 500。

### 13 · 多路径链接层

**7 种接入方式在同一个池里并发探测，自动选最快并失败回退。**

同一份 `ConnectionProfile` 可以同时保存局域网、公网、IPv6、P2P、Tailscale、Cloudflare 和中转地址。链接层把每条地址规范化 → 同池并发探测 → 选最快可用 → 失败自动回退。服务端通过 `GET /api/v1/ping` 的 `access.routes` 下发端点，也支持用 `NAS_ACCESS_ROUTES` 在部署侧配置。

---

## 一张图看懂

```mermaid
flowchart LR
    A["📱 手机客户端<br/>uni-app · Vue 3 · TypeScript"] -->|"7 种接入方式 · 并发探测 · 自动回退"| B["nas-sync 服务端<br/>Node.js · 零第三方依赖"]
    B --> C["🗄️ 你的 NAS<br/>文件系统 + SQLite 元数据库"]
    B --> D["🖼️ PiGallery2<br/>可选照片浏览"]
    B --> E["💌 guest-inbox<br/>访客收件"]
```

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

---

## 下载 Android 客户端

最新安装包见 [GitHub Releases](https://github.com/gkil12/nas-app/releases/latest)（`NAS-1.0.45.apk`，约 18 MB）。

- 系统要求：Android 7.0 及以上（minSdk 23）
- 安装：把 APK 传到手机后，按系统提示允许「安装未知来源应用」
- 首次打开：按引导填写 NAS 地址，或扫描服务端生成的邀请二维码

---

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
├── guest-inbox/            访客收件模块（邀请 / 上传 / 分享页）
└── docs/screenshots/       界面截图
```

## 安全与隐私

- 仓库内不含令牌、密码、证书或真实地址；`.env.example`、`config.example.json` 均为占位示例。
- 运行数据（`server/data/`、`server/config.json`、`.env`）已被 `.gitignore` 排除。
- 请只在可信网络或合法授权范围内使用本工具。

## License

[MIT](LICENSE) © nas-app contributors
