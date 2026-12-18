# NAS 同步 · 服务端

手机资料归档到群晖的后端。**零第三方依赖** —— 只用 Node 内置模块（`http` + `node:sqlite`），
不需要 `npm install`，没有 `node_modules`，镜像里就几个 js 文件。

```
server/
├── src/
│   ├── index.js        入口：路由、鉴权、定时清理、启动自检
│   ├── config.js       配置与「虚拟路径 → 磁盘路径」映射
│   ├── safe-path.js    路径白名单 / 穿越 / 符号链接防护
│   ├── db.js           SQLite 元数据（零依赖，Node 内置）
│   ├── selfcheck.js    启动自检：挂载点、权限、空间
│   ├── auth.js         设备令牌：主令牌 / 设备令牌、轮换、吊销
│   ├── config.js       配置、路径映射、内置 TLS（证书与私钥必须成对，缺一个就拒绝启动）
│   └── routes/         system · fs · uploads · files · tokens
├── test/
│   ├── config.mjs      配置层验收（35 项：落点优先级、TLS 配对、非法配置必须拒绝启动）
│   └── e2e.mjs         端到端验收（172 项）
├── config.example.json 配置样例
├── Dockerfile
└── docker-compose.yml
```

---

## 一、群晖部署

### 1. 准备目录

SSH 进 DSM：

```bash
sudo mkdir -p /volume1/docker/nas_app
sudo chown -R 你的用户名:users /volume1/docker/nas_app
```

把本目录（`server/`）里的内容传进去，例如用 DSM 的 File Station 上传，或：

```bash
scp -r server/* 你的用户名@NAS_IP:/volume1/docker/nas_app/
```

### 2. 配置落点

**这一段是全文最重要的部分** —— 群晖上「你想存的地方」和「容器能看到的地方」通常不是同一个路径，
必须显式声明两者的对应关系。有两种写法，**环境变量优先于配置文件**，二选一即可。

#### 方式 A：写在环境变量里（推荐，改一行就够）

```yaml
    environment:
      NAS_ROOTS: "/media:/volume2/media"
```

逗号分隔可配多条：`/photo:/volume1/photo,/media:/volume2/media`。
在 Container Manager 的图形界面里就能改，不必 SSH 编辑文件，回滚也方便。

#### 方式 B：用 config.json

```bash
cd /volume1/docker/nas_app
node src/cli.js init        # 从 config.example.json 生成 config.json
vi config.json              # 按你的真实环境修改
```

然后取消 `docker-compose.yml` 里那行 config.json 挂载的注释，并删掉 `NAS_ROOTS`：

```yaml
    volumes:
      - /volume1/docker/nas_app/config.json:/app/config.json:ro
```

> ⚠️ **文件必须先存在**。Docker 挂载一个不存在的宿主文件时，会**自动创建一个同名空目录**。
> 服务端读到「配置路径是目录」会直接拒绝启动并给出处理指引，
> 而不是带着错误落点静默跑起来 —— 后者才是最耗时间的故障。

两种写法的 `virtual` / `disk` 含义相同：

```json
{
  "roots": [
    { "virtual": "/photo",     "disk": "/volume1/photo",     "label": "照片" },
    { "virtual": "/media",   "disk": "/volume2/media",   "label": "归档" },
    { "virtual": "/media",     "disk": "/volume2/media",     "label": "影音" }
  ],
  "defaultTarget": "/media/手机备份"
}
```

| 字段 | 含义 | 谁来用 |
| --- | --- | --- |
| `virtual` | App 里显示的路径，**写成 DSM File Station 里看到的共享文件夹名** | 客户端 |
| `disk` | 容器内的真实位置，由 docker-compose 挂载进来 | 服务端 |
| `defaultTarget` | 没单独指定落点的同步源默认去哪 | 客户端 |

为什么要分成两个：群晖的共享文件夹 `/media` 物理上在 `/volume2/media`；
如果你还有第二块存储空间，媒体文件夹可能是 `/volume1/media` —— 名字和物理位置完全对不上。
分开之后，**你在 App 里看到的路径和在 DSM 里看到的完全一致**，不用做心算。

### 3. 挂载

编辑 `docker-compose.yml`，每个 `roots` 都要有一条对应的挂载，**宿主路径与容器路径保持同名**：

```yaml
    volumes:
      - /volume1/docker/nas_app/data:/data      # 元数据 / 分片暂存 / 回收站
      - /volume2/media:/volume2/media       # → NAS_ROOTS 里的 /media
      - /volume1/photo:/volume1/photo           # → 追加的 /photo（按需）
```

同时把 `user:` 改成你有权访问这些文件夹的账号，SSH 里查：

```bash
id 你的用户名        # uid=1000(you) gid=100(users) → user: "1000:100"
```

> ⚠️ **最容易踩的坑**：如果 `disk` 路径在宿主机上不存在（比如你其实没有 volume2），
> Docker 会**默默创建一个空目录**挂进去。容器里一切正常、能写能读，
> 但文件写到了宿主机一个凭空冒出来的 `/volume2/media` 里，DSM File Station 里怎么也找不到。
> 本服务启动时会自检并把这种情况标出来，见下面的「运维命令」。

### 4. 启动

```bash
sudo docker compose up -d --build     # DSM 7.2+ ；旧版用 docker-compose
sudo docker compose logs -f
```

启动日志会打印自检结果。**令牌只给前缀，不打明文** —— 日志会进 `docker logs`、
会被采集器抓走、会在求助时被截图贴出来，凭据不该出现在那里：

```
根目录映射自检
  ✓ /photo             → /volume1/photo · 剩余 1.82 TB
  ✓ /documents         → /volume1/documents · 剩余 1.82 TB
  ⚠ /media             → /volume2/media
      并非挂载点，很可能是 Docker 自动创建的空目录 —— 文件写进去了但不会出现在 DSM 里

需要补的挂载（加到 docker-compose.yml 的 volumes 下，宿主路径与容器路径保持同名）：
  - /volume2/media:/volume2/media

NAS 同步服务端 v0.1.0
  监听   http://0.0.0.0:8686
  令牌   a1b2c3d4************（已隐藏）
```

要拿完整令牌时在 NAS 上取（App 配对用）：

```bash
sudo docker exec nas-sync node src/cli.js token
```

### 5. 外部访问（HTTPS）

**方式一：交给 DSM 反向代理**（推荐，证书续期一起解决）

**控制面板 → 登录门户 → 高级 → 反向代理 → 新增**
- 来源：`https` / `你的域名` / `443`
- 目标：`http` / `localhost` / `8686`

之后 App 里地址填 `https://你的域名`，证书由 DSM 统一管理。

**方式二：服务端内置 TLS**（不想开反向代理时）

```yaml
environment:
  NAS_TLS_KEY:  /data/certs/server.key
  NAS_TLS_CERT: /data/certs/server.crt
  NAS_TLS_CA:   /data/certs/ca.crt    # 可选，只有自签互认时才需要
  NAS_TLS_MIN:  TLSv1.2               # 可选，默认就是 TLSv1.2；可提到 TLSv1.3
volumes:
  - /volume1/docker/nas_app/certs:/data/certs:ro
```

有几条是刻意做死的：

- **证书与私钥必须成对给**。只给其中一个是配错了，不是「降级成 http」——
  默默降级会让 App 以为自己在连 https，实际的流量却是明文。所以直接拒绝启动并说明缺哪个。
- **路径不存在直接拒绝启动**，并指出是哪个路径，而不是等到第一次请求才报。
- **不会静默降级**：一个端口要么是 https 要么是 http，不存在「https 失败就退回 http」
  这种先连上再被中间人劫持的路径。明文 http 打 https 端口会失败，这一条有端到端断言。
- **TLS 默认 1.2 起步**，且 TLS1.2 套件限制为前向保密的 AEAD（无 CBC、无 RSA 密钥交换）。
  Node 默认用的是「兼容优先」那套，含 TLS 1.0/1.1 与若干老套件；一台长期在线的家用 NAS
  没必要开那么宽。HTTPS 下还会一并下发 `Strict-Transport-Security`。

配置层那 50 项里，有一整节盯这段逻辑（不成对、缺文件、`hasCa` 判定、版本下限、套件表）。

### 6. 安全加固（可选，默认值已偏安全）

| 环境变量 | 默认 | 作用 |
| --- | --- | --- |
| `NAS_TLS_MIN` | `TLSv1.2` | TLS 最低版本，可提到 `TLSv1.3` |
| `NAS_CORS_ORIGIN` | `*`（放通） | 逗号分隔的 Origin 白名单；设了就只对这些来源下发 CORS 头 |
| `NAS_TRUST_PROXY` | `false` | 是否信任反代头（`X-Forwarded-For` / `CF-Connecting-IP` / `X-Real-IP`，并用于 `X-Forwarded-Proto`） |
| `NAS_AUTH_FAIL_LIMIT` | `20` | 认证失败多少次后短暂封锁该来源 |
| `NAS_AUTH_FAIL_WINDOW` | `300000` | 失败计数的滑动窗口（毫秒） |
| `NAS_AUTH_LOCK` | `60000` | 封锁时长（毫秒） |

两个默认值值得单独说明，因为它们是**刻意的**：

- **`NAS_TRUST_PROXY` 默认 `false`**：`X-Forwarded-For` 是**客户端能自己写的头**。
  默认信任它，等于让任何直连客户端伪造成千上万个假 IP —— 按 IP 做的失败限速与审计
  会同时失效。只有服务面前确实有一层自己掌控的反代（如 DSM 反向代理）时才设为 `true`。
- **CORS 默认放通**：鉴权走 `Authorization: Bearer` 而非 Cookie，浏览器不会自动带上凭据，
  所以 `*` 不构成「打开一个网页就被盗数据」。留着它是因为 H5 端连本机服务端必须跨域；
  想收紧就设 `NAS_CORS_ORIGIN`。

失败限速只数 **401**（凭据不对），不数 403（那是权限不够，得先有一把有效令牌）；
认证一旦成功立即清零计数 —— 家庭用户手滑打错几次不该被记住。

### 6.5 接入方式协商（IPv6 / 反代 / 隧道）

`GET /api/v1/ping` 的 `access` 块把「怎么找到我」告诉客户端（旧服务端没有这个字段，客户端按无处理）：

- `listen`：`{ host, ipv6, dualStack }`。默认 `host: "0.0.0.0"` 只监听 IPv4；
  **`NAS_HOST=::`**（或 config.json `"host": "::"`）才同时监听 IPv4+IPv6（同一端口，双栈）。
  IPv6 直连填 `http://[2408:xxxx::1]:8686`，还要路由器/防火墙放行 8686。
- `clientIp` / `clientFamily`：本次请求的源地址与族（IPv4 / IPv6）。
- `trustedProxy`：只有 `NAS_TRUST_PROXY=true` 才还原反代头：`CF-Connecting-IP` → `X-Forwarded-For` 第一段
  → `X-Real-IP`，以及 `X-Forwarded-Proto` 判 https。默认 `false` —— 直连时这些头客户端能自己写。
- `routes`：运维登记在 **`NAS_ACCESS_ROUTES`** 里的入口目录。写法：`kind=url` 逗号分隔，最多 32 条；
  `kind` ∈ `ipv6 | p2p | tailscale | cloudflare | relay`（别名 tailcat→tailscale）。
  例：`NAS_ACCESS_ROUTES="ipv6=http://[2408::1]:8686,cloudflare=https://nas.example.com,tailscale=http://100.64.12.3:8686"`。
  也可以用 config.json 的 `accessRoutes: [{"kind":"tailscale","url":"http://100.64.12.3:8686","label":"家里的 Tailscale"}]`。
  URL 必须 http/https，不能带账号密码/query/hash，`cloudflare` 必须 https；写错任意一条都拒绝启动，不静默跳过。
- `capabilities`：`ipv6` / `trustedProxy` / `cloudflareHeader` / `routeKinds` —— 只说明服务端知道什么，**不保证可达**。

客户端会消费这份目录：`/ping` 返回的 `access.routes` 在「测试连接」后直接进入候选线路池，
连接成功时自动并入本机档案的 `routes`（与手填的 IPv6 / P2P / Tailscale / Cloudflare / 中转线路同等参与并发探测、按延迟择优），
分享邀请码时也会带着这些线路。不需要用户再抄一遍地址。

Cloudflare Tunnel 用 cloudflared 把域名转 `http://localhost:8686` 并设 `NAS_TRUST_PROXY=true`
（Cloudflare 会带 `CF-Connecting-IP`）；Tailscale 装好后把 `http://100.x.x.x:8686` 登记为 `tailscale`；
这些仍是外部组件，本服务只登记入口。**服务器中转与 P2P 打洞信令是内建的**，见 6.6 / 6.7。
另新增免鉴权 `GET /api/v1/health`：只回 `ok/version/serverTime/uptimeSec`，给监控探活。

### 6.6 内建服务器中转（relay）—— 没公网 IP 也能连

`server/src/relay.js` 自带一台零依赖的 relay：一部公网小机器跑 `node src/relay.js`，
NAS 端**主动用 WebSocket 连出去**（家里不用开端口），手机打 `/t/<room>/...` 的请求就经这条长连接
原样转给 NAS 的 nas-sync HTTP 服务，响应原路回来。请求、body、响应头都保留。

```bash
# 公网机器（需要 Node >=22）
NAS_RELAY_PORT=8787 NAS_RELAY_ROOM=<房间号> NAS_RELAY_TOKEN=<16位以上随机串> node src/relay.js
# NAS 侧（同一个 NAS 服务的环境变量）
NAS_RELAY_PUBLIC_URL=https://relay.example.com  # 公网基址（前面接自己的 HTTPS 反代或直接用 http）
NAS_RELAY_ROOM=<同一个房间号> NAS_RELAY_TOKEN=<同一个 token>
```

配齐后 NAS 启动会自动起 RelayAgent（在 index.js 的 start()），`/api/v1/ping` 的 `access.routes`
自动多出一条 `{"id":"builtin-relay","kind":"relay","url":"https://relay.example.com/t/<room>","label":"服务器中转（内建）"}`，
`access.capabilities.builtinRelay=true`。客户端不用手填。可选 `NAS_RELAY_TARGET` 指定转回的本机地址
（默认 `http://127.0.0.1:<NAS_PORT>`）。没有 Agent 在线时极速返回 502 `RELAY_AGENT_OFFLINE`；
Agent 断线会指数退避重连。room 同时只有一个最新 Agent（重连时顶掉旧的）。

### 6.7 内建 P2P 打洞信令（UDP rendezvous）

`server/src/p2p.js` 是无依赖的 UDP rendezvous：两个 peer 先向它 `join`，它把**观察到的对方公网
地址:端口**告诉彼此，两边同时向这个地址发 UDP 包 —— 就是 UDP 打洞（简化版 STUN）。打洞成功后
数据直接双边收发，不再经过服务器（`createP2PPeer().on('message')`）。

| 环境变量 | 默认 | 作用 |
| --- | --- | --- |
| `NAS_P2P_PORT` | 不设 = 不启动 | 在同一进程起 UDP rendezvous 的端口（如 `9478`，还需在路由/防火墙放行 UDP） |
| `NAS_P2P_TOKEN` | 空 | rendezvous 的共享 token；不设则不校验 |
| `NAS_P2P_RENDEZVOUS` | — | 也可以只公告一个外部已部署的 `host:port`，不在本机起 UDP 监听 |

`/api/v1/ping` 的 `access.capabilities.p2pRendezvous` 会给出 `udp://<host>:<port>`。核心 API：
`createRendezvousServer({port,token})` 与 `createP2PPeer({rendezvous,room,token,id})`。
打洞后可用 `attachP2PHttpServer(peer,{targetUrl})` + `createP2PHttpClient(peer).request(method,path)`
把 `/api/v1/ping` 这类请求走 P2P 通道（`test/p2p.mjs` 实测）。
**限制**：对称型 NAT（部分 4G/5G 热点）打洞必失败 —— 客户端 core/linkLayer.ts 的并发探测自然会
回落到 relay 或其他线路；不要承诺「P2P 100% 成功」。端到端自测见 `test/p2p.mjs`（真 UDP 收发）与
`test/relay.mjs`（真 HTTP 服务 + 真 WebSocket 反代）。

### 7. 照片引擎（可选，PiGallery2）

App 的「相册 / 时间线 / 搜索」需要一个照片索引与缩略图引擎（服务端零依赖 = 没有图像解码）。
引擎是**另一个容器**，我们通过自己的服务端代理去问它；**App 永远不直连引擎** ——
一把能读全量的引擎凭据落在手机里，等于把成员隔离的闸门交出去。

| 环境变量 | 默认 | 作用 |
| --- | --- | --- |
| `ENGINE_URL` | 不设 = **照片层整体不存在** | 引擎地址，如 `http://198.51.100.1:9842` |
| `ENGINE_ADMIN_USER` | 无 | **引擎里的管理员账号**。设了 `ENGINE_URL` 就必须给 |
| `ENGINE_ADMIN_PASSWORD` | 无 | 上面那个账号的口令 |
| `ENGINE_MODE` | `member` | `member` = 双层隔离（用成员自己的引擎账号转发，引擎也会 403）；`admin` = 单层（用管理员账号 + 我们自己过滤） |
| `ENGINE_API_PATH` | `/pgapi` | 引擎的 API 前缀 |
| `ENGINE_SESSION_TTL_MS` | `21600000`（6 小时） | 我们自己缓存引擎会话的时长 |
| `ENGINE_TIMEOUT_MS` | `15000` | 单次转发超时（超时回 502，不把请求挂死） |

四条刻意的设计，都为了同一件事：**不让故障变成静默的**。

- **不设 `ENGINE_URL` 就不存在这一层**，所有照片接口如实回「未接入」，
  老部署行为一个字节都不变（不是「偷偷用一个默认引擎地址」）。
- **设了 `ENGINE_URL` 却不给管理员凭据 → 拒绝启动**。缺凭据的表现是
  「画廊永远空着」，而报错只在家人点开相册时出现 —— 顶到启动第一屏更好查。
- **引擎侧会话失效会自动重登，但只重试一次**。无限重试在引擎持续 401
  时会变成死循环，把单进程的服务拖住。
- **成员漏配引擎账号要有地方能看见**：`GET /api/v1/photos/engine`（管理员）
  列出谁没建号、引擎里有没有我们认不出的账号、引擎通不通 ——
  这是「漏配 → 照片永不进引擎且不报错」这条断链的探针。

引擎侧的部署（compose、只读挂载、排除清单）见同目录 `docker-compose.yml` 的「照片引擎」一节。

---

## 二、运维命令

不用起服务就能跑：

```bash
# 在 NAS 上（容器已起，这些都在容器内执行，不依赖宿主机装 node）
sudo docker exec nas-sync node src/cli.js check     # 自检：挂载、权限、空间
sudo docker exec nas-sync node src/cli.js mounts    # 生成该补的 volumes 片段
sudo docker exec nas-sync node src/cli.js roots     # 虚拟路径 → 磁盘路径对照
sudo docker exec nas-sync node src/cli.js token     # 打印设备令牌

# 在宿主上生成 config.json（需要宿主机有 node；没有就手动创建，或改用方式 A 的环境变量）
cd /volume1/docker/nas_app && node src/cli.js init

# 本机开发
mkdir -p data/storage        # 服务端刻意不会自建落点根，先手动备好（等价于「挂载已就绪」）
node src/cli.js check
npm test                     # 295 项：配置层 50 + 限速 15 + 端到端 230
```

> `cli.js init` 是**按需加载配置的**，所以即便 config.json 已经坏成目录、服务起不来，
> 它依然能正常执行并给出处理指引 —— 这条逃生通道是刻意留的。

> `npm test` 会真起一个服务、真写磁盘、真算 sha256，并校验落点文件的哈希与源文件一致，
> 结束后自动清理。失败时保留现场在 `data-test/`。

---

## 三、API

所有接口除 `ping` 与 `health` 外都需要请求头 `Authorization: Bearer <token>`。
错误统一返回 `{ ok:false, code, message }`，`code` 供客户端分类重试。

### 探测与状态

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/v1/ping` | 免鉴权。返回版本、分片大小、根目录列表、支持的特性，以及 `access` 接入协商块 |
| GET | `/api/v1/health` | 免鉴权。只回 `ok / service / version / serverTime / uptimeSec`，不读任何业务数据 |
| GET | `/api/v1/stats` | 文件数、总字节、按类型分布、Top 设备、配额、卷空间 |
| GET | `/api/v1/stats/trend?days=` | 按天聚合的入库趋势。`days` 1–365，缺日自动补 0 |

### 目录（M4 落点选择器）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/v1/fs/list?path=` | 列一层目录，含每项 `writable`、卷剩余空间 |
| POST | `/api/v1/fs/mkdir` | `{ parent, name }`，支持多级自动创建 |
| GET | `/api/v1/fs/stat?path=` | 落点预检：是否存在、可写性、软链接、剩余空间 |
| GET | `/api/v1/fs/recent` | 最近使用的落点 + 根目录下的快捷入口 |

### 上传（核心）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/api/v1/uploads/init` | 入队。**决定传不传、从哪片开始** |
| PUT | `/api/v1/uploads/{id}/chunks/{n}` | 传一片（裸二进制，幂等） |
| GET | `/api/v1/uploads/{id}` | 查状态与已收分片位图 |
| POST | `/api/v1/uploads/{id}/complete` | 合并、校验 sha256、落到最终位置 |
| DELETE | `/api/v1/uploads/{id}` | 放弃任务，清掉分片占的空间 |

`init` 请求：

```json
{
  "name": "IMG_2049.HEIC",
  "size": 4194304,
  "sha256": "…64位hex…",
  "remotePath": "/photo/2026/10/IMG_2049.HEIC",
  "mtime": 1759881600000,
  "deviceId": "dev-abc",
  "deviceName": "iPhone 16"
}
```

三种可能的响应 —— **客户端只需区分这三个分支**：

```jsonc
// ① 秒传命中：一个字节都不用发，直接标记完成
{ "instant": true, "reason": "dedup-link", "path": "/photo/2026/10/IMG_2049.HEIC" }
//  reason: same-path（原位置已有同内容）| dedup-link（硬链接，不额外占空间）
//          dedup-copy（跨卷本地复制）| skipped-by-policy | empty

// ② 断点续传：照着 received 补缺的分片
{ "instant": false, "resumed": true, "uploadId": "…", "chunkSize": 4194304,
  "totalChunks": 3, "received": [0, 1], "receivedBytes": 8388608 }

// ③ 全新任务
{ "instant": false, "resumed": false, "uploadId": "…", "chunkSize": 4194304,
  "totalChunks": 3, "received": [], "receivedBytes": 0 }
```

### 文件与回收站

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/v1/files/hash/{sha256}` | 查这个哈希在 NAS 上有几份 |
| GET | `/api/v1/files?path=&limit=&offset=&q=` | 已归档文件列表。返回 `total` / `offset` / `limit` / `hasMore`；`limit` 上限 2000；`q` 为文件名过滤 |
| GET | `/api/v1/search?q=&limit=&offset=` | 跨全部根目录搜文件名。**至少 2 个字符**，`limit` 上限 500 |
| DELETE | `/api/v1/files?path=` | 进回收站，保留 30 天。返回回收站条目 `id` |
| GET | `/api/v1/trash` | 回收站清单（含条数与总占用） |
| POST | `/api/v1/trash/restore` | `{ id }` 或 `{ ids: [] }`。批量时**单项失败不影响其余**，结果分列 `restored` / `failed` |
| DELETE | `/api/v1/trash/{id}` | 彻底删除一项（不可逆） |
| DELETE | `/api/v1/trash` | 清空回收站（不可逆） |
| GET/POST | `/api/v1/settings` | 冲突策略：`keep-both`（默认）/ `overwrite` / `skip` |

### 设备令牌

**这一组全部要求主令牌**（`requireRoot`）。一台普通设备不该能给自己或别人签发凭据 ——
那等于把「手机丢了怎么办」从「吊销一台」变成「全部重来」，接口会返回 403 `ROOT_ONLY`。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/v1/tokens` | 列出已签发令牌（主令牌不在其中，它由环境变量/文件管理） |
| POST | `/api/v1/tokens` | 签发。**响应里的明文是唯一一次能看到的机会** |
| PATCH | `/api/v1/tokens/{id}` | 改名 |
| POST | `/api/v1/tokens/{id}/rotate` | 轮换：换一把新凭据，旧的立即失效 |
| DELETE | `/api/v1/tokens/{id}` | 吊销。**幂等**，重复吊销不报错 |
| DELETE | `/api/v1/tokens/{id}?purge=1` | 彻底删除那一行。吊销是软操作，这个不是 |
| POST | `/api/v1/tokens/{id}/restore` | 解除吊销（误操作后的回退口） |
| GET | `/api/v1/devices` | 已配对设备（客户端自报，含最后活跃时间） |

吊销与彻底删除刻意分成两个动作：吊销后行还在，列表里能看到「这台曾经配过」。
对安全事件来说，**知道有哪台设备曾经连过**比省一行数据重要得多，
所以抹掉那一行必须显式带上 `?purge=1`。

令牌列表回答「谁能进」，设备列表回答「谁在用、用了多少」—— 两者是互补的视图。

**明文令牌只在 `POST` 与 `rotate` 的响应里出现一次，之后库里只有 sha256。**
这不是洁癖：本项目的备份方式就是「把 data 目录整个拷走」，
明文入库等于备份介质一旦泄露，所有设备凭据一起泄露。

既然凭据不可找回，客户端那边就必须做一件配套的事：明文只显示一次，
而且**必须点「我已保存」才能关掉那个弹窗** —— 用户手滑关掉就等于要重新签发一把。

恢复的响应：

```jsonc
{
  "ok": true,
  "restored": [{ "id": "…", "path": "/media/照片/IMG_1.HEIC", "size": 4194304, "renamed": false }],
  "failed":   [{ "id": "…", "code": "OUT_OF_ROOT", "message": "path 不在允许的根目录范围内…" }]
}
```

`renamed: true` 表示原位置已被占用、改成了 `IMG_1 (1).HEIC` —— 客户端**必须**把这个告诉用户，
否则他会去原目录找，然后以为「恢复了个寂寞」。

---

## 四、设计要点

### 断点续传怎么做到「杀进程也能续」

每个分片收到并原子落盘（先写 `.tmp` 再 rename）后，在 SQLite 里登记一条位图记录。
客户端重启后再调一次 `init`，服务端按 `sha256 + size + 落点路径` 找到同一个未完成任务，
返回 `received: [0,1]`，客户端只补 `[2]` 即可。**切网、杀进程、手机重启都不影响**。

### 秒传为什么用硬链接

同一个 sha256 在归档里出现两次（重复照片、同一文件传到两个目录）时：
- 同卷 → `link()`，O(1)，不占额外空间，两份共享同一个 inode
- 跨卷 → 退化为本地复制。手机依然是零流量，只是 NAS 上多占一份空间

对个人归档场景这是最划算的取舍：**省手机流量和省 NAS 空间，优先级都高于省 NAS 的 CPU**。

### 路径安全

客户端传的路径都要过三闸：
1. 语法层拒绝 `..` 与 NUL
2. 必须落在某个 `roots.virtual` 之内
3. `realpath` 校验真实路径 —— 挡住「软链接指向根外」和「祖先目录是软链接」两种逃逸

文件名单独净化：取末段 + 剔控制字符 + 折叠连续点。`../../sneak.bin` → `sneak.bin`。

### 恢复为什么必须「让路」而不是覆盖

从回收站恢复时，原位置很可能已经被一个新上传的同名文件占了。两种处理：
覆盖，或让路（`a.jpg` → `a (1).jpg`）。这里选让路，没有例外。

理由是不对称的：**让路的代价是「文件名变了一点」，覆盖的代价是「把用户现在的数据弄没了」**。
恢复本来就是用户在做补救动作，补救动作再造成新损失，性质完全不同。

配套的三条：
- 批量恢复里单项失败**不中断整批** —— 勾了十项、其中一项的落点根已被移出配置，
  不该害得另外九项也恢复不了；
- 文件本体已被外部删掉时，连回收站记录一并清掉，不留悬空条目
  （否则用户会反复点「恢复」总是失败，且那一行永远清不掉）；
- `deleteFile` 会把 `device_id` 与原始 `uploaded_at` 一起存进回收站，恢复时原样写回 ——
  不这么做，恢复出来的文件在上传时间统计里会变成「刚刚上传」。

### 定时清理

每小时一次：回收站过期文件（默认 30 天）物理删除；超过 24 小时没动静的上传任务
标记为中止并释放分片空间。

---

## 五、故障排查

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| 启动报 `/proc/self/mountinfo` 读不到 | 非 Linux | 正常，本机开发时跳过挂载校验 |
| 启动报「配置路径 … 是目录而不是文件」 | compose 挂了不存在的 config.json，被 Docker 建成了空目录 | `rmdir` 掉它再 `node src/cli.js init`；或删掉该挂载，改用 `NAS_ROOTS` 环境变量 |
| 启动报 `NAS_ROOTS 每条应为 virtual:disk 形式` | 环境变量写法有误 | 确认是 `/media:/volume2/media`（冒号分隔，不是 `=`）；多条用逗号 |
| 启动报 `配置文件 … 解析失败` | config.json 是坏 JSON | 修好语法；服务端刻意不静默回落，半份配置比没有更危险 |
| 自检标 `⚠ 并非挂载点` | 宿主机没有该路径，Docker 建了空目录 | 补挂载，或从 `roots` 里删掉这一条 |
| 自检标 `✗ 不可写` | 容器运行用户的权限不够 | 改 `user:` 为共享文件夹属主，见 `id 用户名` |
| `Cannot find module 'node:sqlite'` | 基础镜像 Node 版本低于 22.5 | 用 `node:22-slim` 或更新 |
| 上传报 `OUT_OF_ROOT` | 落点不在 `roots.virtual` 之内 | 加配置 + 加挂载 |
| 上传报 `ROOT_NOT_MOUNTED` | 根在容器内不可见，服务端主动拒绝写入 | 补 `volumes` 挂载后重启；这是**故意的**，防止文件掉进幽灵目录 |
| 上传报 `NOT_WRITABLE` | 目标目录对容器用户只读 | 检查群晖共享文件夹权限 |
| 文件写进去了但 DSM 里找不到 | 撞上「幽灵目录」 | 跑 `cli.js check`，补挂载 |
