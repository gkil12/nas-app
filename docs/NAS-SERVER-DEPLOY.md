# NAS 服务端部署与升级（DSM · Container Manager）

本页记录 NAS 服务从旧版升级到当前代码时的检查项和一般性故障排查方法，
供部署前根据自己的目录、服务名与访问域名进行调整。

## 为什么旧代码一定会挂

旧镜像只有 `files / fs / system / tokens / uploads` 五个路由，`/api/v1/family/*`、`/api/v1/admin/*`
全部 404。客户端从 1.0.x 起就按新协议调用（`family/info` 拿落点与身份、`admin/status` 判断是否要初始化密码），
于是家人一进 App 就是一连串 404 —— 现象是「全挂」，根因是**服务器落后于客户端一整代**。

## 三件必须同时成立的事

1. **代码**：`src/` 与仓库 `server/src` 同版本；`package.json` 也同步（`type: module`）。
2. **guest-inbox 运行库**：`server/src/guest-inbox.js` 用 `import ... from '../../guest-inbox/server.mjs'`，
   即容器里的 `/guest-inbox/{server.mjs,lib,public}`。仓库根的 `server/Dockerfile` 是「以仓库根为上下文」写的
   （`COPY server/...`、`COPY guest-inbox/...`），**直接放到 `nas_app/` 用会全部 walk 失败**。
   NAS 扁平上下文用 `server/Dockerfile.nas`（`COPY src`、`COPY guest-inbox/...`）：`server/docker-compose.yml`
   已指向它，`deploy/make-package.py` 也把它打包成包内的 `Dockerfile`。
3. **两个目录不能互相包含**：guest-inbox 启动时校验 `archiveDir` 与 `uploadDir`，
   互相包含会直接 `Error: 归档目录与收件目录不能互相包含` 然后崩在启动阶段（容器 `Restarting`）。

## 最终生效的 compose 片段

```yaml
    environment:
      NAS_DATA_DIR: /data
      ENGINE_MODE: "admin"          # 新服务端必须有引擎身份，否则启动即退出
      GUEST_INBOX_DATA_DIR: /guest-inbox-data
      GUEST_INBOX_UPLOAD_DIR: /uploads
      GUEST_INBOX_TMP_DIR: /uploads/.shiguang-parts
      GUEST_INBOX_ARCHIVE_DIR: /volume2/nas-data/family-uploads
    volumes:
      - /volume1/docker/nas_app/data:/data
      - /volume1/docker/nas_app/guest-data:/guest-inbox-data
      - /volume1/docker/nas_app/guest-uploads:/uploads
      - /volume2/nas-data/family-uploads:/volume2/nas-data/family-uploads
      - /volume2/nas-data:/volume2/nas-data
```

上传先进 `/uploads`（暂存 + 断点续传分片），归档后落到 `/volume2/nas-data/family-uploads`，
也就是 App 里 `/nas-data` 下面能看到的目录 —— **上传的文件必须在共享文件夹里，不能只在容器里**。

## 操作顺序（root）

```sh
cd /volume1/docker/nas_app
cp -a data/meta.db data/token.txt "backup-$(date +%Y%m%d-%H%M%S)/"   # 先备份
tar -xzf incoming/server-new.tgz -C src.new && mv src src.old && mv src.new/src src
tar -xzf incoming/guest-inbox.tgz -C guest-inbox.new && mv guest-inbox.new guest-inbox
# 按上面片段改 docker-compose.yml，然后：
docker compose build && docker compose up -d
curl -s http://127.0.0.1:8686/api/v1/ping     # features 里应出现 contentDedup / duplicateFinder / fileMove
```

`incoming/upgrade.sh` 是这次用的自动化版本：备份 → 换代码 → 补 compose → 构建 → 重启 → 探活。

## 验收（这次实测）

| 项 | 结果 |
| --- | --- |
| `/api/v1/ping` | `features` 含 `contentDedup` / `duplicateFinder` / `fileMove`（旧镜像没有这三项，可用来判断是否真的换了代码） |
| `/api/v1/family/info`（root 令牌） | 返回当前家庭与成员目录 |
| `/api/v1/files?path=/nas-data` | 200，能列出照片与目录 |
| `/api/v1/admin/status` | 返回管理员密码初始化状态 |
| 访客页 `http://127.0.0.1:8686/r/demo` | 200（旧镜像 404） |
| 公网 API（如已配置反向代理） | 200 |
| 公网访客页（如已配置反向代理） | 200 |

## 踩过的坑

- **sudo 口令**：使用 NAS 上配置的管理员凭据；不要把口令写入命令记录或公开文档。
- **`docker` 不在 PATH**：检查 DSM 上 Docker CLI 所在位置及当前用户权限。
- **ssh 传二进制**：若 `scp` 连接关闭，检查 NAS 是否启用 SSH/SFTP；必要时使用可信的 SSH 传输方案。
- **行尾**：Windows 写出的 `.sh` 带 CRLF，`bash -s` 喂进去会在 `fi`/`EOF` 处报错；
  落盘前统一 `-replace "\r",""`。
- **中文路径**：经 ASCII 传输会把 `家人上传` 变成 `????`，落进 compose 就是错目录。
  挂载点一律用纯 ASCII（`family-uploads`）。
- **`docker compose up -d` 不会因为「同名同 tag」自动重建**：镜像 ID 变了才会 Recreate；
  改动只在源码里时，必须 `build` 之后 `up -d`，否则容器还在跑旧镜像（这次「以为升级了、其实没有」就栽在这）。
