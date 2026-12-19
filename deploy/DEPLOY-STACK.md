# NAS 一体化部署

仓库根目录的 `docker-compose.yml` 提供两个服务：

| 服务 | 默认端口 | 用途 | 数据边界 |
| --- | ---: | --- | --- |
| `nas-sync` | 8686 | 手机备份、家庭管理、NAS 照片代理、访客邀请与上传、公开分享页 | NAS 元数据、拾光收件元数据卷，以及单独配置的 NAS 文件目录 |
| `pigallery2` | 本机 9842 | 照片索引、缩略图和浏览 | 照片根目录只读；配置、索引和缩略图使用独立目录 |

访客收件已并入 nas-sync 的同一个 Node 服务和端口。管理员只用 nas_app 的管理员密码/会话；没有拾光管理员登录、第二个地址或第二个服务端口。访客访问码和访客上传会话仍单独校验。PiGallery2 是只读照片引擎，继续单独运行。

## 从旧拾光容器升级

先保全原数据。迁移期间不得同时运行旧拾光容器和新版 nas-sync 写同一份收件数据。

1. 在 DSM Container Manager 中停止旧的 `shiguang` 容器，不要删除它的卷，也不要执行 `docker compose down -v`。
2. 查看旧容器实际使用的命名卷：

   ```sh
   docker inspect <旧拾光容器名> --format '{{json .Mounts}}'
   docker volume ls
   ```

   旧卷名可能带 Compose 项目前缀，例如 `shiguang-nas_shiguang-state`。把实际名称填入 `.env` 的 `SHIGUANG_STATE_VOLUME`。
3. 备份命名卷和两个文件目录。备份卷的示例：

   ```sh
   docker run --rm -v "实际拾光卷名:/source:ro" -v "$PWD:/backup" alpine \
     tar -czf /backup/shiguang-state-backup.tgz -C /source .
   ```

   对 `NAS_UPLOAD_PATH` 和 `NAS_ARCHIVE_PATH` 也做完整目录备份。
4. 确认 `.env` 里的上传、归档路径与旧容器相同，并确认命名卷存在：

   ```sh
   docker volume inspect "实际拾光卷名"
   ```

   如果该检查失败，先找回实际卷名，不要直接启动一个空卷覆盖旧记录。
5. 旧容器默认以 UID 1000 运行，新服务以 `NAS_UID:NAS_GID` 运行。确认并调整原卷、收件目录和归档目录权限，使 NAS 服务身份可读写；保留备份直到新服务的数据核验完成。
6. 按下方配置启动 nas-sync。确认旧邀请和上传记录仍可见、已完成文件仍在原目录、未完成上传可以续传后，再移除旧容器（保留备份）。

## 配置

复制 `.env.example` 为 `.env`，按群晖的实际路径修改：

```dotenv
NAS_SHARE_PATH=/volume1/nas-data
NAS_ROOTS=/chunchu:/nas/chunchu
NAS_DEFAULT_TARGET=/chunchu/手机备份
NAS_DATA_PATH=/volume1/docker/nas_app/data
NAS_UPLOAD_PATH=/volume1/nas-inbox
NAS_ARCHIVE_PATH=/volume1/nas-data/照片归档
SHIGUANG_STATE_VOLUME=shiguang-nas_shiguang-state
PIGALLERY2_IMAGE=bpatrik/pigallery2:3.8.0
PIGALLERY2_DATA_PATH=/volume1/docker/nas_app/pigallery2
ENGINE_ADMIN_USER=admin
ENGINE_ADMIN_PASSWORD=填入PiGallery2管理员密码
```

`SHIGUANG_STATE_VOLUME` 是旧拾光元数据卷的实际 Docker 卷名。全新安装时可使用默认值；升级时必须先按上一步确认旧卷名。

`NAS_UPLOAD_PATH` 是访客收件专用目录，`NAS_ARCHIVE_PATH` 是整理后的归档目录。两个目录由 nas-sync 容器映射到 `/uploads` 与 `/archive`，不要把访客上传目录放进 PiGallery2 的索引根目录。`NAS_UID`/`NAS_GID` 要与群晖上实际有权限访问这些路径的身份一致。

PiGallery2 数据目录中创建 `config`、`db` 和 `tmp` 子目录，并给 `PIGALLERY2_UID:PIGALLERY2_GID` 读写权限。照片根只读挂载到 PiGallery2，`NAS_ROOTS` 右侧路径要与 nas-sync 容器内 `/nas/chunchu` 的挂载一致。

## PiGallery2 首次初始化

`ENGINE_ADMIN_PASSWORD` 是 nas-sync 访问引擎时使用的凭据，不会替你修改 PiGallery2 自身口令。PiGallery2 3.8.0 首次启动默认创建 `admin/admin`，管理口默认仅绑定 NAS 本机 `127.0.0.1:9842`。

1. 先启动 `pigallery2`：`docker compose --env-file .env up -d pigallery2`。
2. 通过 SSH 转发访问管理页：`ssh -L 9842:127.0.0.1:9842 NAS用户名@NAS地址`，然后打开 `http://127.0.0.1:9842`。
3. 使用初始账号登录后立即改成强密码，并把真实账号密码写入 `.env`。
4. 在引擎设置中排除 nas_app 回收站、加密目录和访客收件目录，再启动 nas-sync。

## 启动与访问

```sh
docker compose --env-file .env config
docker compose --env-file .env up -d --build
docker compose --env-file .env ps
docker compose --env-file .env logs -f nas-sync pigallery2
```

手机端使用同一个 NAS 地址与 NAS 管理员会话。H5 复制的分享链接使用当前网页 origin；原生 App 优先使用设置的 NAS 外网地址，其次最近可用地址，再回退到内网地址。分享页路径为 `/r/<slug>`，访客 API 位于 `/api/v1/guest-inbox/...`。

如果使用反向代理发布 H5，需让当前网页 origin 下的 `/r/*`、`/guest-inbox-assets/*` 和 `/api/v1/guest-inbox/*` 都转发到 nas-sync。不能再把管理 API 单独转发到另一端口。

## 备份

- 备份 NAS 原始文件、`NAS_DATA_PATH`、`SHIGUANG_STATE_VOLUME`、访客上传目录和归档目录。
- 收件元数据卷与上传文件必须配套备份；PiGallery2 索引缓存可重建。
- 不要提交 `.env`、Docker 运行卷或 NAS 上的用户文件。
