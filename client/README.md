# nas-sync-client

把手机里的资料同步到自己 NAS 的客户端（uni-app + Vue3 + TypeScript）。

配套服务端在 `../server`，一份零第三方依赖的 Node 服务，Docker 单容器跑在群晖上。

---

## 一分钟跑起来

```bash
# 依赖（本机 npm 有 safe-delete 守卫，装依赖前先清掉环境变量）
export PATH="/c/Users/PC/.workbuddy/binaries/node/versions/22.22.2-6:/c/WINDOWS/system32:/c/WINDOWS:/usr/bin:/bin"
NODE_OPTIONS="" node <npm>/bin/npm-cli.js install --ignore-scripts

# 网页端开发
node node_modules/@dcloudio/vite-plugin-uni/bin/uni.js

# 构建静态产物（输出到 dist/build/h5）
node node_modules/@dcloudio/vite-plugin-uni/bin/uni.js build

# 校验
node node_modules/typescript/bin/tsc -p tsconfig.node.json --noEmit   # 纯 TS 层
node node_modules/vue-tsc/bin/vue-tsc.js -p tsconfig.json --noEmit    # 含 .vue 模板
node --import ./test/register.mjs test/run.ts                        # 619 项验收
```

> 三步全绿是提交前的底线。测试会**真起一个服务端子进程**（随机端口、临时目录），
> 走完上传、续传、秒传、队列重试的全链路，不是 mock。跑完即毁，不碰你的真实 NAS。

---

## 分层

```
src/
├── shared/      纯逻辑，零平台依赖 —— 能被 Node 直接单测
│   ├── sha256.ts      手写增量 SHA-256（Web Crypto 要求整份进内存，uni 没有增量接口）
│   ├── aes.ts         AES-256-GCM 纯 JS 实现（App WebView 在 file:// 下没有 crypto.subtle）
│   ├── crypto.ts      NSN1 信封 + 两套引擎 + 加密「装饰器」包装 SourceAdapter
│   ├── dirkey.ts      来源 key 编解码：`dir:<enc(handleId)>:<enc(documentId)>`
│   ├── chunker.ts     分片边界计算。差一个字节就会让合并后的哈希对不上
│   ├── plan.ts        落点规则：根目录 + 子目录规则 → 最终 remotePath
│   ├── filetype.ts    扩展名归类（文件页按它分流落点）
│   ├── scanfilter.ts  扫描白名单/黑名单（glob 规则），相册页与文件页共用
│   ├── glob.ts        glob 匹配。`**` 跨层级，单段裸名按「任意一层」匹配
│   ├── mediascan.ts   相册枚举的纯逻辑：连拍折叠、分页、过滤
│   ├── vcard.ts       vCard 3.0 读写（含 octet 折行、号码归一化）
│   ├── statsview.ts   统计视图的切片与趋势聚合
│   ├── fingerprint.ts 两段式指纹：快指纹（首尾 64KB）+ 全指纹
│   ├── ledger.ts      本地账本：判断「要不要传、要不要重算哈希」
│   ├── retry.ts       错误分类与退避
│   └── human.ts       体积/速率/时长格式化，全站唯一口径
│
├── api/         服务端契约
│   ├── types.ts   与 server/src/routes/*.js 逐字段对齐的镜像
│   ├── http.ts    HttpAdapter 抽象（H5 用 fetch，App 用 uni.request）
│   ├── client.ts  NasClient：一次请求 → 一个类型化结果
│   └── errors.ts  NasError：三种失败必须分开（业务码 / 网络不通 / 反代返 HTML）
│
├── core/        传输内核，不认识 uni，也不认识 Vue
│   ├── source.ts     SourceAdapter：从哪儿读字节
│   ├── uploader.ts   单文件状态机（checking → hashing → uploading → verifying → done）
│   ├── queue.ts      并发调度 + 退避重试 + 暂停恢复，事件式通知
│   ├── linkLayer.ts   链接层：七种链路同池并发探测 → 选最快可用 + 自动回退
│   └── connection.ts  旧入口（re-export linkLayer，保持兼容）
│
├── platform/    平台适配层 —— 只有这里知道 uni 的存在
│   ├── uni-source.ts    读字节、选文件、浏览沙盒目录（H5 的 Blob 也在这里）
│   ├── native-media.ts  Android MediaStore / iOS PhotoKit 桥 + 相册扫描器
│   ├── native-dir.ts    Android SAF / iOS 文档选择器桥
│   ├── native-contacts.ts  ContactsContract / CNContactStore 桥
│   ├── uni-http.ts      uni.request 适配器
│   └── storage.ts       本地持久化，读失败一律当「没有」
│
├── stores/      Pinia：把内核接到 UI 上
├── components/  胶囊 + 磨玻璃的公共组件
└── pages/       12 个页面
```

**关键取舍：`core` 与 `shared` 不 import 任何 uni API。**
代价是多一层 `SourceAdapter` / `HttpAdapter` 间接，
收益是传输内核能在 Node 里对着**真实服务端**跑完整验收——
这是这个项目唯一能在没有真机的情况下验证断点续传的办法。

---

## 页面

| 页面 | 路径 | 干什么 |
| --- | --- | --- |
| 概览 | `pages/index` | 三块硬数字：已传多少、秒传省下多少、走没走流量 |
| 相册 | `pages/album` | 相册来源开关 + 各自落点；可选「选择即备份」或原生枚举整个相册 |
| 文件 | `pages/files` | 按扩展名分流（文档/音频/视频/压缩包/其他）；App 端可授权任意目录并逐层勾选 |
| 通讯录 | `pages/contacts` | 读成 vCard 3.0 → 预览确认 → 落到 NAS。按日期留版本，不覆盖上一份 |
| 队列 | `pages/queue` | 进行中 / 失败 / 已完成 三组筛选，暂停、重试、批量清理 |
| 我的 | `pages/me` | 连接诊断、服务器能力、同步策略、冲突策略、本地账本、NAS 回收站；六个二级入口 |
| 统计 | `pages/stats` | 按类型占比、入库趋势（7/30/90 天）、Top 设备、配额进度 |
| 设备 | `pages/devices` | 令牌列表（在用/已吊销）、签发/轮换/吊销/恢复/彻底删除，加已配对设备 |
| 安全 | `pages/security` | 启用 / 解锁 / 锁定 / 关闭端到端加密；口令强度与环境自检 |
| 连接向导 | `pages/connect` | 填地址与令牌，并发探测内网/公网 |
| 目录选择器 | `pages/target` | 点行下钻、底部按钮选当前目录；顺带定子目录规则 |
| 传输详情 | `pages/detail` | 分片网格逐格变绿 —— 把「断点续传」变成看得见的东西 |

---

## 五件必须说清楚的产品事实

### 1. 落点在**入队时**固定

之后改设置不会让已排队但没传完的任务改道。
否则同一批文件会一半落在 `/chunchu/2026/10`、一半落在 `/chunchu/相册`，
而用户是在几周后去 DSM 里找照片时才发现。

### 2. 网页端刷新后无法复用上次选的文件

H5 上的「文件」是用户当场选的 `File` 对象，刷新即失效。
所以网页端的未完成队列会被主动丢弃（而不是恢复出来在上传时报「源文件已不存在」）；
App 端的路径是稳定的，冷启动后恢复出来就能续传。

### 3. 恢复可能改掉文件名，界面必须主动说

原位置被新文件占用时，服务端让路，恢复成 `IMG_1 (1).HEIC` 而不是覆盖。
这不是实现细节 —— **用户会去原目录找**。所以恢复成功后若 `renamed` 为真，
toast 里直接把新文件名报出来（「原位置被占用，已存为 …」），而不是笼统地提示「恢复成功」。

同理，永久删除与清空都走二次确认，并把「几个、多大」摆出来；
恢复则不需要确认 —— 点错了再删一次就是，不值得多一次弹窗。

### 4. 原生枚举是怎么接进来的（以及为什么内核一行没改）

`core` 与 `shared` 不认识 uni，平台字节来源统一抽象成 `SourceAdapter`（只有 `readRange` / `stat`）。
接原生枚举时，这一点直接换成了红利：

| 字节从哪来 | 谁实现的 | `SourceFile.key` |
| --- | --- | --- |
| H5 的 `File` 对象 | `uni-source.ts`（Blob 句柄注册表） | `blob:<name>:<size>:<i>:<ts>` |
| App 沙盒文件 | `uni-source.ts`（plus.io 路径） | 路径本身 |
| 系统相册资产 | `native-media.ts`（MediaStore / PhotoKit） | `media:<assetId>` |
| 用户授权目录 | `native-dir.ts`（SAF / 文档选择器） | `dir:<enc(handleId)>:<enc(documentId)>` |

**队列里仍然只有一个 source**，靠 key 前缀分发。于是分片、断点续传、秒传、并发退避
一个字都不用动。

三个坑值得单独记下来，因为它们都不会抛异常，只会让功能「看起来实现了但永远不生效」：

- **`dir:` 的两段必须 URL 编码**。Android 的 handleId 是 `content://…`，documentId 是
  `primary:DCIM/…`，两段都有冒号。裸拼再用 `indexOf(':')` 切，会切在 `content` 后面，
  句柄永远查不到 → 静默回落成普通来源 → 报一句「这个来源里没有某某」。
- **原生桥必须懒创建**。`selectMediaBridge()` / `selectDirectoryBridge()` 都要读 `plus.os.name`，
  而 plus 在 App 里是异步注入的。在 store 初始化那一刻调它，会选出一个「不支持」的桥
  并永久缓存，症状是「代码写完了，界面永远说平台不支持」。
- **`EncryptedSource` 实例必须按 key 缓存**。它构造时随机生成文件盐与 baseIv；
  断点续传分多次读同一份文件，每次重建就等于「第二片用另一把钥匙加密」——
  每一片本身都是合法密文，验签全过，拼出来是乱码。

顺带一个能测/不能测的边界：`plus.android` / `plus.ios` 的反射调用**在 Node 里跑不了**，
所以每个原生桥都刻意拆成「可在 Node 全测的纯逻辑」（URI 转换、行归一、排序、折叠、类型映射）
与「只能上真机的反射调用」两块，业务规则用假桥钉住。
真机出问题时，排查范围能缩到几个反射调用上。

### 5. 加密：钥匙放哪比算法重要

`shared/aes.ts` 是手写的 AES-256-GCM，因为 `crypto.subtle` 只在安全上下文存在，
而 App 的 WebView 在 `file://` 下没有它。所以要点有两处：

- **两套引擎（`native` / `js`）必须产出完全一致的密文**，测试逐字节对照 `node:crypto`。
  GCM 最容易错的三处都在这里踩过：J0 = IV‖0x00000001、GHASH 的两个长度块（AAD bits 在前）、
  GF(2¹²⁸) 右移溢出时异或 `0xe1`。
- **加密是包在 `SourceAdapter` 最外层的一个装饰器**，所以「照片加密了但通讯录没加密」
  这种漏口在结构上就不可能存在。

但真正决定这套东西有没有意义的是另一件事：**主密钥刻意不落盘**。
口令 + 盐现算 PBKDF2（210k 迭代），解锁后只活在内存里，冷启动要重输一遍。
代价明写在界面上，因为一旦把钥匙和锁放进同一个抽屉，用户会以为自己安全了 ——
那比不加密更糟。

界面上还要讲清三件事：挡得住什么（NAS 被拖走、硬盘被拔、备份介质泄露）、
挡不住什么（手机本身被解锁）、换机时要带走什么（口令，丢了就真打不开）。

---

## 视觉约定

磨玻璃 + 胶囊，令牌全在 `src/styles/tokens.css`：

- **形状分界**：点元素（按钮/标签/开关/胶囊）一律 `999px`；面元素（卡片/列表组）`24px`。
  容器全做成胶囊会让页面失去「面」的稳定感，卡片反而会飘。
- **状态色语义**：青绿 = 已完成 / 蓝 = 传输中 / 橙 = 待备份 / 灰 = 已跳过 / 红 = 失败。
  这个语义贯穿全局，分片网格、进度条、任务行都用同一套。
- **降级**：跟随系统「减少透明度」偏好；滚动长列表时可挂 `.perf-low` 摘掉 blur。
  中低端 Android 上大面积 `backdrop-filter` 是实打实的滚动开销。

不用 SCSS：用 CSS 自定义属性，少一个依赖就少一类构建期风险。

---

## 与服务端一起验收

```bash
cd ../server && npm test                                       # 207 项：配置层 35 + 端到端 172
cd ../client && node --import ./test/register.mjs test/run.ts   # 619 项：全链路
```

客户端测试里的服务端是 `spawn` 出来的子进程，端口随机、数据写临时目录，
跑完即毁，不碰你的真实 NAS。两边都要求**全绿**才算过。

619 项的分工大致是：

- **纯逻辑单测**：sha256 / 分片 / glob / 扫描过滤 / 连拍折叠 / vCard / 统计切片 /
  key 编解码 / AES 与 PBKDF2 对照 `node:crypto`
- **假桥驱动**：相册扫描器、SAF 目录桥、通讯录折叠 —— 把只能在真机验的反射调用
  挡在外面，业务规则全部留在 Node 里测
- **端到端**：真起服务端，走完上传、续传、秒传、并发退避、队列重试、
  回收站恢复改名，以及「同一份文件分多次读必须得到同一段密文」这类约束

还有一条只能在构建期发现的检查：`node node_modules/@dcloudio/vite-plugin-uni/bin/uni.js build`
必须能过 —— `vue-tsc` 管得了类型，管不了打包时的模块解析与体积。
