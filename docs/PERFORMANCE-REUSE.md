# 相册与上传的重复工作优化

| 参考实现 | 项目中的应用 | 边界 |
| --- | --- | --- |
| [TanStack Query](https://github.com/TanStack/query/blob/main/packages/query-core/src/query.ts) 与 [Go singleflight](https://pkg.go.dev/golang.org/x/sync/singleflight) | 客户端合并同一实例正在读取的相册目录、缩略图。服务端合并同一版本、尺寸的缩略图查盘和生成。 | 客户端切线时清空登记，完成或失败后释放。服务端逐请求校验目录权限，各自打开响应流。 |
| [Syncthing 同步机制](https://docs.syncthing.net/users/syncing.html) | 上传时复用哈希阶段已读取的 8 MiB 前缀。3 MiB 分片的第三片覆盖 6–9 MiB，只补读 8–9 MiB。 | 只复用本次读到的连续前缀。补读不足时中止，避免拼接出错误内容。 |
| [tus 续传规范](https://tus.io/protocols/resumable-upload) 和 [Uppy Tus](https://uppy.io/docs/tus/) | 访客上传沿用现有偏移及校验协议。首片校验、同步落盘后尝试硬链接，不支持时退回流式复制。 | 硬链接是本项目的存储优化。接口未切换为 tus，后续分片仍按偏移追加。 |

## 复验

- `client` 下运行 `npm run verify`，其中 `test/media-reads.mjs` 断言 20 个并发同图调用只发 1 个 HTTP 请求，并检查切线、失败重试、不同客户端及尺寸。`test/upload-prefix.mjs` 检查跨界读取、续传及短读。再运行 `npm run build:h5` 和 `npm run build:app`。
- `server` 下确保 OpenSSL 可用后运行 `npm test` 和 `npm run test:file-actions`。
- `guest-inbox` 下运行 `npm run check` 和 `npm test`。

请求次数和读取范围可以通过自动化用例验证。评估真机效果时，固定手机、相册、NAS 和网络，分别记录冷启动、连续滚动、上传中切页的峰值内存、掉帧和上传耗时。App 资源构建无法替代真机测试。
