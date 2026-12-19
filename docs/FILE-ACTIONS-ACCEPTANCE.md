# 文件动作与真实 MP4 播放验收（2026-12-09）

状态：分享 / 移动 / 移入回收站三项文件详情动作已实现并通过真实浏览器验收；真实 MP4（H.264）播放、seek 与音频并行验收通过。工作区此前改动（含 H5 启动修复、收件、媒体播放、保存到手机、UI）全部保留，未重置、未提交混合改动。

## 一、做了什么

### 1. 分享链接（只借签名，不做「分享管理」）

- 沿用已有的 `GET /api/v1/media/ticket` 短期签名（约 5 分钟、绑定签发者、打开时重查成员目录权限），root 侧再加 `dl=1`，链接被打开就按附件下载。**没有新建公开分享、没有持久链接、没有访问次数与撤销**——这是刻意收窄的范围。
- 链接只在前端展示，复制走 `navigator.clipboard`，App 内回退 `uni.setClipboardData`；系统分享只传 `{title, url}`，用户取消（`AbortError`）按取消提示，不谎报成功。过期后重开详情需重新生成。

### 2. 移动文件

- 新增 `POST /api/v1/fs/move`（`{path, parent}` → `{ok, from, path, size}`），服务端 `ping.features.fileMove` 声明能力；客户端在能力缺失时隐藏入口，旧服务端不会出现点了没反应的按钮。
- 服务端：路径校验与 `fs/list`、`fs/stat` 同一口径（成员目录、根边界、拒绝根内符号链接 / junction），同卷 `link + unlink` 原子发布，跨卷先落私有临时副本再 `link` 发布，失败补偿并串行化，破坏性失败返回 `MOVE_RECOVERY_REQUIRED`；同名返回 `ALREADY_EXISTS`，同目录返回 `SAME_DIRECTORY`，**任何情况不覆盖**。进程内串行化不等于跨进程事务，这一边界写在代码注释里。
- 客户端：目录选择面板逐级浏览，禁用同目录 / 同名 / 不可写并说明原因；冲突失败后留在面板里可换目标；成功后关闭详情、刷新源目录。

### 3. 移入回收站

- 复用 `DELETE /api/v1/files?path=…`（进回收站，保留期由服务端 `trashRetentionDays` 决定，默认 30 天），确认框写明「可在回收站恢复」，失败如实提示；取消不发任何请求。恢复走回收站接口，不在文件页做。

### 4. 权限与身份

- 写动作要求 `session.isAdmin`、目录 `writable`、目标非符号链接、服务端声明 `features.fileMove`，缺一即隐藏入口而非留一个失败按钮。
- 只读家人（`scope=read` 的成员令牌）看不到移动 / 回收站，分享仍然可用——分享是读能力，不是写能力。

## 二、验收结果

| 验证 | 最终结果 | 记录 |
| --- | --- | --- |
| 服务端文件动作专项 | **87/87，0 失败**（含并发同名、越权、traversal / junction、索引与非索引根、SQLite 写失败、EXDEV、ENOSPC、unlink 失败、双故障恢复） | [日志](../.workbuddy/artifacts/file-actions-server.log) |
| 服务端既有 e2e（含 TLS） | **287/287 全通过**；此前唯一失败是测试机 PATH 里没有 `openssl`，把 `C:\Program Files\Git\usr\bin` 前置后 TLS 段 10 项全绿 | [日志](../.workbuddy/artifacts/file-actions-e2e-tls.log) |
| 客户端 `npm run verify` | 纯 TS 检查通过；主回归 **1268/1268**；Node 测试 **35/35**（收件 5 + 启动 19 + 文件动作 11） | [日志](../.workbuddy/artifacts/file-actions-client-verify.log) |
| `npm run build:h5` | `DONE Build complete` | [日志](../.workbuddy/artifacts/file-actions-build-h5.log) |
| 真实 Chromium + 临时真实 NAS | **47/47，0 失败**（含本轮新增的两条 App/H5 分流断言） | [完整 JSON](../.workbuddy/artifacts/file-actions-h5.json)、[可读日志](../.workbuddy/artifacts/file-actions-h5.log) |
| 真实 MP4 播放 | **40/40，0 失败**；WAV 与迷你条原样通过 | [完整 JSON](../.workbuddy/artifacts/video-final.json)、[日志](../.workbuddy/artifacts/video-final.log) |

浏览器验收脚本自建临时 NAS（随机端口、独立 SQLite 与磁盘），种子文件全部走真实上传 API；脚本负责停服与删临时目录，`sharedNasMutated=false`。报告里保留了夹具指纹（字节数、SHA-256、容器、编码），便于区分「真样本」与「伪造返回」。

## 三、浏览器覆盖与证据（47 项）

使用最终生产 H5 产物，按 API 与 DOM 双向校验；剪贴板读取真实剪贴板，匿名下载走独立无凭据请求上下文。

- **管理员入口**：详情出现分享 / 移动 / 回收站；只有一颗主色按钮；权限行如实写「可移动和回收」；无禁用态。
- **分享**：点一次只签一次链接；地址是 `media/open` + `t` + `s` + `dl=1`；URL 不含长期令牌；写明到期时间与 5 分钟有效期；**未登录匿名**按签名下载得到与原件逐字节相同的 PDF 且响应为 `attachment`；复制后剪贴板内容与展示地址完全一致，并有「已复制」反馈。
- **迟到响应**：人为把 `media/ticket` 延迟 0.9 秒后关闭详情，迟到的链接不显示、生成中状态不残留、重开详情恢复初始态、无页面异常。
- **移动**：同目录禁用并说明；根目录可进入同级目录，逐级进到目标目录路径正确；换到可写目录按钮恢复可用；目标同名时服务端拒绝并显示原因，源文件与磁盘字节不变且仍留在面板；删掉冲突后重新列目录，冲突提示与禁用一起消失；成功后详情关闭、源位置消失、目标字节一致、源目录列表已刷新。
- **回收站**：确认框含文件名与「回收站」；取消后零 `DELETE`、文件还在、详情还开着；确认后只发一次 `DELETE` 且真进回收站、源位置不可见、详情关闭、列表刷新；恢复后磁盘字节一致，刷新并回到原目录能看到文件。
- **只读家人**：无移动 / 回收站；仍能分享；权限行写「仅查看与下载」；家人分享链接可被匿名下载；会话期间**零写请求**。
- **布局**：430px 与 375px 下列表、详情、分享框均无横向溢出。
- **App / H5 分流**：文档详情在 H5 上只有「保存到手机」（交给浏览器下载器），**不出现**「在系统打开」——那颗按钮是 App 端专属出口，多给一颗只会让人选错。

## 四、App 端文件出口（本轮补的第 7 项挂账）

原来 App 端只有相册这一条路：照片、视频能存，PDF 与压缩包没有可去的地方，界面上干脆不给按钮。现在补了一条不需要原生插件的出口：**下载到应用目录 → 交给系统应用打开**。

| 能力 | 判定 | 做什么 |
| --- | --- | --- |
| `canSave(kind)` | App 判定为真时只看相册 API | 照片/视频才返回 true |
| `canOpen()` | App 判定 + `downloadFile` + (`openDocument` 或 `plus.runtime.openFile`) | 文档/压缩包出现「在系统打开」 |
| `openOnDevice()` | 同上 | `downloadFile`（600s 超时）→ `openDocument`（pdf/doc/xls/ppt，带 `showMenu`）→ 失败退回 `plus.runtime.openFile` |

三条判据都钉在单测里（`client/test/file-actions.mjs`，20 项）：
压缩包不走 `openDocument`（它只认四种 fileType，硬传只会换来「格式不支持」）；`openDocument` 失败必须退回系统打开器；一个打开器都没有时如实说「用分享链接在电脑上下载」，不假装打开；404 下载不打开；App 端仍然拒绝把 PDF 说成「已保存」。

**App 判定不看 `document`**：uni-app 的 App-vue 页面渲染在 WebView 里，逻辑层同样有 `document`。按 DOM 判断会把 App 当成浏览器，`saveToDevice` 于是去点 `<a download>`——Android WebView 对此毫无反应，用户只会觉得「点了没反应」。现在先认 `plus` 与 `uni.getSystemInfoSync().uniPlatform`，`document` 只在两者都不成立时才作为浏览器判据。

**边界（未验证）**：本轮没有真机。`uni.openDocument` 在 Android/iOS 上的实际表现、以及系统里有没有装能打开 PDF 的应用，都属于真机才能确认的事；文案已经按「交给系统打开」写，不承诺「已保存」。

## 五、复跑

```powershell
# 服务端（工作目录 server）
npm run test:file-actions
$env:PATH = "C:\Program Files\Git\usr\bin;$env:PATH"; node test/e2e.mjs

# 客户端（工作目录 client）
$env:NODE_OPTIONS = ''
npm run verify
npm run build:h5

# 浏览器（工作目录为仓库根，H5 需先托管到 5199）
node .workbuddy/h5-serve.mjs client/dist/build/h5 5199
$env:PYTHONUTF8 = '1'
$env:PYTHONIOENCODING = 'utf-8'
$py = 'python'
& $py docs/ui-design/_shots/actionscheck.py 5199 --report .workbuddy/artifacts/file-actions-h5.json
& $py docs/ui-design/_shots/playercheck.py 5199 --report .workbuddy/artifacts/video-final.json
```

`actionscheck.py` 自己起 NAS，不需要外部 seed 服务；`playercheck.py` 需要外部只读 NAS URL 与 token（见 [H5 启动验收](./H5-STARTUP-ACCEPTANCE.md) 的复跑段）。

## 六、边界与断点

本轮的 Chromium H5 验收**不替代真机验收**，也不覆盖 App 侧的相册保存、系统分享面板、`uni.openDocument` 与实际系统应用打开行为；这些由单元测试覆盖，真机仍需单独跑。

已知边界：

- 分享是 5 分钟签名直链，链接外泄即在有效期内可下载；没有密码、没有次数上限、没有主动撤销。要这些就得上真正的分享记录表，属于新功能。
- 移动是「同卷 link + unlink、跨卷私有副本后 link」，进程内串行化；没有跨进程事务，也没有断点或进度（大文件跨卷移动会一直等到完成，前端 10 分钟超时兜底）。
- 回收站恢复只在服务端验证（浏览器脚本调用接口恢复），文件页没有「恢复」入口。
- 目录选择器依赖一次 `listDir` 会话，不含搜索；移动目标若在过程中被他人删除，会以服务端错误呈现并可重选。
- App 端的 PDF / 压缩包现在能给系统应用打开，但**文件落在应用自己的目录里**：想长期保存仍要靠系统里的「另存 / 分享」。写进系统下载目录需要原生插件，本轮没做。

后续按既有断点推进：相册集与预览翻页、迷你条 seek / 跨冷启续听、App/iOS 真机与 HEAD / materialize 边界；离线后不刷新、仅前台重连的跨页自动刷新属于另一项工作。
