# 群晖部署 · NAS 同步服务端

这份文档说明如何把服务部署到群晖 NAS。示例路径以 `/volume1/docker/nas_app` 和 `/volume2/nas-data` 为例；
请按你的 DSM 共享文件夹实际位置修改 `.env` 中的挂载路径、属主 UID/GID 和端口。

| 项 | 示例值 |
| --- | --- |
| NAS 地址 | `NAS_IP`（DSM 面板端口通常为 5000/5001） |
| 部署目录 | `/volume1/docker/nas_app` |
| 归档落点 | `nas-data` 共享文件夹，物理路径 `/volume2/nas-data` |
| 服务端端口 | `8686` |
| 基础镜像 | `node:22-slim`（部署时本地构建，约 80 MB 要拉） |
| 依赖 | **零第三方依赖**，没有 `npm install`，没有 `node_modules` |

---

## 一、动手前先核实三个值

三个里只有第一个需要问系统，另外两个是「确认一下」。

### ① 容器该以哪个身份跑（唯一需要查的）

SSH 进 NAS：

```bash
id              # 看当前用户
# 或
id <用户名>     # uid=1000(用户名) gid=100(users) groups=100(users),...
```

拿到 `uid:gid`，填到 `docker-compose.yml` 的 `user:` 那一行。

> **为什么必须做这一步。** 容器默认以 root 运行，写进共享文件夹的文件属主会变成 root：
> DSM File Station 里属主显示异常，之后用普通账号在 DSM 里删除这些文件会删不掉。
> compose 里的 `user:` 仅为示例值，请依据你的 NAS 用户权限调整，
> **但仍以 `id` 的真实输出为准** —— 用户名和 uid 不是一回事。

### ② 落点确实存在

```bash
ls -ld /volume2/nas-data
```

必须存在。**不存在时 Docker 不会报错**，它会默默在宿主上建一个空目录挂进容器：
容器里读写一切正常，文件却落在 DSM 看不见的地方 —— 这是最难查的一类故障。

### ③ 8686 端口没被占用

```bash
sudo netstat -tlnp | grep 8686
```

DSM 自己用 5000 / 5001，不冲突。空输出就是没占用。

---

## 二、上传

把 `nas_app.zip` 用 **File Station** 传到 `/volume1/docker/`，右键 → 解压缩。

> 包里顶层的目录名就是 `nas_app`，所以**解压到 `/volume1/docker/` 之后正好是
> `/volume1/docker/nas_app/`**，不多不少一层。别解压到 `nas_app` 里面，那样会多套一层。

用 SSH 的等价做法：

```bash
scp nas_app.zip 你的用户名@NAS_IP:/volume1/docker/
ssh 你的用户名@NAS_IP
cd /volume1/docker && unzip -o nas_app.zip
```

解压后目录应该是这样（**17 个文件**）：

```
/volume1/docker/nas_app/
├── Dockerfile
├── docker-compose.yml
├── package.json
├── config.example.json
├── DEPLOY-DSM.md          ← 本文件
└── src/
    ├── index.js           入口：路由、鉴权、定时清理、启动自检
    ├── config.js          配置、虚拟路径 → 磁盘路径映射、内置 TLS
    ├── safe-path.js       路径白名单 / 穿越 / 符号链接防护
    ├── db.js              SQLite 元数据（Node 内置，零依赖）
    ├── selfcheck.js       启动自检：挂载点、权限、空间
    ├── auth.js            设备令牌：主令牌 / 设备令牌、轮换、吊销
    ├── http.js
    ├── cli.js             运维命令：check / mounts / roots / token
    └── routes/            system · fs · uploads · files · tokens
```

---

## 三、建数据目录（必须，且必须改属主）

```bash
sudo mkdir -p /volume1/docker/nas_app/data
sudo chown -R <UID>:<GID> /volume1/docker/nas_app/data   # 换成第 ① 步查到的 uid:gid
```

这里放元数据库、上传分片暂存、回收站，**不要**放在 `/volume2/nas-data` 里 ——
那是给你自己看的归档区，掺进运行数据会很难区分。

> 跳过这一步的症状：容器起来几秒后退出，日志里是 SQLite 的 `SQLITE_CANTOPEN`。

---

## 四、改那一行

`docker-compose.yml`：

```yaml
    user: "<UID>:<GID>"      # ← 换成第 ① 步查到的 uid:gid
```

落点映射已经在文件里配好了，不用动：

```yaml
      NAS_ROOTS: "/nas-data:/volume2/nas-data"
      NAS_DEFAULT_TARGET: /nas-data/手机备份
```

含义：`/nas-data` 是 **App 里显示**的路径（可按需命名），
`/volume2/nas-data` 是**容器内**的真实路径。两者分开是故意的 —— 群晖共享文件夹名和
它所在的卷可能不同，分开配置后 App 里看到的路径可以与 DSM 共享文件夹名一致，
不用做心算。

---

## 五、启动

**图形界面（推荐）**

Container Manager → 左侧「项目」→ 新增 → 路径选 `/volume1/docker/nas_app`
→ 它会自动读到目录里的 `docker-compose.yml` → 下一步 → 启动。

**命令行**

```bash
cd /volume1/docker/nas_app
sudo docker compose up -d --build
```

首次会拉 `node:22-slim`（约 80 MB）。构建阶段**不装任何依赖**，所以很快。

---

## 六、验证（五条命令）

```bash
cd /volume1/docker/nas_app

# 1. 容器状态：state 是 running、health 是 healthy
sudo docker compose ps

# 2. 启动日志：看自检结果
sudo docker compose logs --tail 40

# 3. 根目录映射自检
sudo docker exec nas-sync node src/cli.js check

# 4. 打印 App 配对要用的主令牌
sudo docker exec nas-sync node src/cli.js token

# 5. 服务本身活着
curl -s http://127.0.0.1:8686/api/v1/ping
```

### ⚠️ 容器起来了，不等于落点配对了

**这是最容易骗过人的一点。** 如果把根映射指向一个**根本不存在**的路径，
服务端**照常启动、照常监听、`ping` 照常返回 200** —— 它只在日志里打一行 `✗`。

所以别用「容器在跑」当验收标准，**必须看第 2、3 条里那段自检的每行开头**：

配对了的样子（示例路径请按实际 NAS 配置替换）：

```
根目录映射自检
  ✓ /nas-data        → /volume2/nas-data · 剩余 <可用空间>
  ✓ /photo           → /volume1/photo · 剩余 <可用空间>

全部就绪。
```

没配对的样子：

```
根目录映射自检
  ✗ /ghost           → /volume2/volume_not_mounted
      容器内看不到这个路径，需要在 compose 里补挂载

需要补的挂载（加到 docker-compose.yml 的 volumes 下，宿主路径与容器路径保持同名）：
  - /volume2/volume_not_mounted:/volume2/volume_not_mounted
```

服务端会直接把**该补的那行 volumes** 算出来给你，粘过去再 `up -d` 就行。
`cli.js check` 在这种情况下退出码是 1（可用在脚本里做判断）。

在 Linux 上还有第三种形态 —— 路径存在、但**不是挂载点**，也就是 Docker 悄悄建出来的空目录：

```
⚠ /volume2/media
    并非挂载点，很可能是 Docker 自动创建的空目录 —— 文件写进去了但不会出现在 DSM 里
```

`✓` / `✗` / `⚠` 三种里，只有 `✓` 算过。

### 日志里这两行是正常的，别当成错误

```
(node:18) ExperimentalWarning: SQLite is an experimental feature and might change at any time
(Use `node --trace-warnings ...` to show where the warning was created)
```

`node:sqlite` 在 Node 22 上是实验特性，启动必然打这条。Dockerfile 里已经带了
`--experimental-sqlite`，不需要你处理，**也不影响数据安全**。

判断有没有真出问题，看的是后面那段自检，不是这条 warning。

---

## 七、手机配对

1. 手机连**和 NAS 同一个 Wi-Fi**
2. 打开 App → 连接向导
3. 地址填 `http://NAS_IP:8686`（将 `NAS_IP` 替换为 NAS 的局域网地址）
4. 令牌粘第 6 步命令 4 打印出来的那串（**只有这一串是主令牌**，App 里之后可以自己签发设备令牌）

内网用明文 HTTP 就够。要从外网访问再走 DSM 反向代理加 HTTPS（控制面板 → 登录门户 → 高级 →
反向代理），不要在路由器上直接暴露 8686。

---

## 八、故障对照表

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| 容器反复重启 | `data` 目录属主不是 `user:` 那个人 | 第三节的 `chown` |
| **容器在跑、`ping` 也通，但落点没生效** | 服务端**不阻断启动**，只在日志里打 `✗` | 看第六节自检段落的行首是 ✓ 还是 ✗ |
| 日志第一条是 SQLite 的 ExperimentalWarning | 正常，Node 22 的实验特性提示 | 不用管 |
| 日志报 `ROOT_NOT_MOUNTED` | 宿主路径不存在，或 volumes 少了那行 | 核对 `ls -ld /volume2/nas-data` |
| 日志说「配置路径是目录」 | `config.json` 被 Docker 建成了空目录 | `rmdir` 它，改用环境变量方式（当前就是） |
| 传上去的文件在 DSM 里找不到 | 幽灵目录：宿主路径不存在被 Docker 悄悄建出来 | 跑 `cli.js check` 定位 |
| `curl` 本机通、手机连不上 | 手机不在同一 Wi-Fi，或 DSM 防火墙挡了 8686 | 控制面板 → 安全性 → 防火墙，放行 8686 |
| `docker compose` 命令不存在 | DSM 版本偏旧 | 用 `sudo docker-compose up -d --build`，或走 Container Manager 图形界面 |

---

## 九、以后怎么改配置

| 想改什么 | 改哪里 | 要不要重启 |
| --- | --- | --- |
| 追加一个共享文件夹作为可选落点 | compose 的 `NAS_ROOTS` + `volumes` 各加一条 | 要（`up -d`） |
| 归档总量上限 | `NAS_QUOTA: "2TB"` | 要 |
| 收紧 TLS（默认已是 1.2 起步） | `NAS_TLS_MIN: TLSv1.3`（仅在用内置 TLS 时有效） | 要 |
| 只允许特定网页跨域访问 | `NAS_CORS_ORIGIN: "https://a.example,https://b.example"` | 要 |
| 前面挂了反代，要让日志/限速看到真实 IP | `NAS_TRUST_PROXY: "true"` | 要 |
| 开 IPv6 直连（双栈） | `NAS_HOST: "::"`，并在路由器/防火墙放行 8686 | 要 |
| 让 `/api/v1/ping` 的 `access` 块带接入端点 | `NAS_ACCESS_ROUTES: "ipv6=http://[2408::1]:8686,cloudflare=https://nas.example.com,tailscale=http://100.78.12.3:8686"` | 要 |
| 收紧认证失败限速（默认 20 次 / 5 分钟 → 封 60 秒） | `NAS_AUTH_FAIL_LIMIT` / `NAS_AUTH_FAIL_WINDOW` / `NAS_AUTH_LOCK` | 要 |
| 启用照片引擎（相册 / 时间线 / 搜索） | 加 `ENGINE_URL` + `ENGINE_ADMIN_USER` + `ENGINE_ADMIN_PASSWORD` | 要（见第十一节） |
| App 里能选到哪些子目录 | 不用改 —— 在 App 的目录选择器里逐层选就行 | 不用 |
| 某个同步源的默认落点 | 不用改 —— 在 App 里改 | 不用 |

改完复核一句：`sudo docker exec nas-sync node src/cli.js check`。

> 落点只决定「白名单能下钻到哪」，不决定文件落到哪。文件最终去哪由你在 App 里选，
> 所以**加一个新落点通常是不需要动服务端的**。

---

## 十、关于备份

`/volume1/docker/nas_app/data` 里有两个东西值得单独备份：

- `nas.db` —— 元数据库，记着「哪个文件在哪、哈希对不对、回收站里有什么」
- 设备令牌表也在里面

丢了不会丢归档的文件本身，但会丢掉去重索引与回收站记录 —— 服务端重启后会把它们当成新文件。

`Hyper Backup` 里把 `/volume1/docker/nas_app/data` 加进去即可，几十 MB 的量级。

---

## 十一、照片引擎（可选，PiGallery2）

新部署统一使用 [统一部署指南](DEPLOY-STACK.md)。PiGallery2 仍以独立只读照片引擎运行，但由同一个根目录 Compose 管理；不要再照旧示例创建第二套服务栈。

**不装这一节里任何东西，App 的备份功能完全正常** —— 只是没有「相册 / 时间线 / 搜索」。
装它是因为服务端零第三方依赖 = 没有图像解码能力，缩略图与索引需要有人来做。

架构一句话：**引擎只做索引与检索，我们做隔离与写操作。App 永远不直连引擎**，
而是走我们的服务端代理（`/api/v1/photos/*` 内部转发引擎 API）。引擎凭据一旦落到手机里，
成员隔离的闸门就交出去了 —— 所以这条链路刻意绕了一道。

### 11.1 引擎目录与权限

根目录 Compose 已提供固定 PiGallery2 版本、只读照片根和本机管理端口。按统一部署指南设置 `PIGALLERY2_DATA_PATH`、`PIGALLERY2_UID` 与 `PIGALLERY2_GID`。照片目录身份必须有读权限，否则索引可能为空而容器仍显示正常。

- **只读挂载是刻意的，不是权限没给够。** 引擎不改你的原文件；删除/改名/移动仍走我们的 App
  （进我们的回收站、可恢复）。这正好对上本项目既定的「NAS 是归档不是镜像」。
- **`user:` 那个人必须对照片目录有读权限**。群晖上用户组的组权限**不够**，
  要显式给这个 uid 读权限，否则引擎索引出来是空的（而容器日志一片正常）。
- **`tmp` 目录会一直长**（缩略图与转码产物），要纳入容量监控。

### 11.2 必须加进引擎排除清单的两个目录 ★

引擎的 `Indexing-excludeFolderList` 默认只有 `[".Trash-1000", ".dtrash", "$RECYCLE.BIN"]`。
**下面两个必须手工加上**（在引擎的 Settings → Indexing 里改）：

| 目录 | 不加会怎样 |
| --- | --- |
| 我们的**回收站**目录 | 删除走的是「移到回收站」，文件还在盘上 → 引擎把它当正常照片索引，**画廊里删不掉** |
| **加密**目录 | `.nsn` 是密文，引擎会尝试解析、失败、白烧 CPU，还可能产生错误项 |

### 11.3 验证服务端已连接引擎

在仓库根目录 `.env` 设置 `ENGINE_ADMIN_USER` 和 `ENGINE_ADMIN_PASSWORD`。统一 Compose 会通过内部服务名连接 PiGallery2，不要填写宿主机桥接地址或 `localhost`。启动后检查日志：

```
  ✓ 照片引擎  已接入（mode=member, http://engine-host:9842/pgapi）
```

若不是 ✓，先确认 Compose 两个容器已启动，凭据正确，配置文件中的 `ENGINE_URL` 未覆盖 Compose 内部地址。

### 11.4 验收（缺一不可）

| 查什么 | 怎么查 | 期望 |
| --- | --- | --- |
| 索引有没有内容 | App 副模式进「内容」→ 看归档 | 能看到照片缩略图 |
| **成员隔离真的生效** | 用家人手机看画廊 | 只看得到自己被分配的目录 |
| 管理员对账 | `GET /api/v1/photos/engine`（主令牌） | `missing` 为空、`orphans` 为空 |
| 删除后画廊同步消失 | App 里删一张 → 回画廊 | 那张不再出现（回收站已被排除） |
| 引擎是只读的 | 在引擎 Web 界面尝试改内容 | 改不动（这是设计，删除走我们的 App） |

> **注意**：引擎的 API 没有官方文档，我们的代理层按源码写了一份适配器，
> 全部集中在 `server/src/engine.js` 顶部。真机第一次接上时若某个接口对不上，
> **只需要改那一个文件的那一节**（App、隔离模型、上传链路都不用动）。
