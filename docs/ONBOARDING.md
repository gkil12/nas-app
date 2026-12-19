# 首次引导（三步）

刚拿到 App 的家人手里只有一部手机：还没有地址、没有令牌、也不知道「NAS」是什么。
这一页把上手拆成三个能一次答完的问题，每步只做一件事。

## 三步

| 步 | 标题 | 这一步只回答 | 主按钮 |
| --- | --- | --- | --- |
| 1 | 把家里的存储用起来 | 这软件到底干什么（三条价值，零技术词） | 开始 |
| 2 | 连上家里的存储 | 连上了吗（在线 → 下一步；离线 → 扫码加入 / 先跳过） | 扫码加入 / 下一步 |
| 3 | 决定备份什么 | 默认备份哪三类（照片 / 视频 / 通讯录，全开） | 开始使用 |

入口在首页欢迎卡下方，文案随状态变：没走过是「第一次用？跟着做 3 步 ›」，
走过是「继续设置 ›」。**只要还没有 NAS 档案就一直留着** —— 引导可以跳过，
跳过一次就再也找不到这条路是最糟的。连上过之后入口消失。

## 三条设计决定

1. **第 3 步不给开关。** 真正的开关在「我的 → 备份偏好」（管理员可见，走 `settings.policy`）。
   引导里再摆一组同名开关，就得再造一份状态，两处必然打架。这里只说默认值，说清改在哪儿。
2. **随时能走。** 右上「跳过」、第 2 步「先跳过连接，稍后在『我的』里连」都直接完成引导。
   跳过只写一个本地标记（`nas.onboard.v1 = '1'`），不影响连接、不影响任何功能。
3. **连上了就少一步。** 从连接页回到引导时 `onShow` 检查在线状态，在线就直接进第 3 步，
   不逼用户再点一次「扫码」。

## 落点

- `client/src/shared/onboard.ts` —— 步骤文案、`clampStep` / `nextStep` / `prevStep` /
  `isLastStep` / `shouldOfferOnboarding` / `entryLabel` / `dotState` / `BACKUP_ROWS`（纯函数，有单测）
- `client/src/pages/onboard/index.vue` —— 三个步骤的渲染与跳转
- `client/src/platform/storage.ts` —— `KEYS.onboard` + `loadOnboarded` / `markOnboarded` / `clearOnboarded`
  （只认 `'1'`，脏值当没走过：多弹一次只是多点一下，漏弹会让入口永远不出现）
- `client/src/pages/index/index.vue` —— 首页入口那句文案 + `openOnboard()`
- `client/src/pages.json` —— `pages/onboard/index`（`navigationStyle: custom`）

## 验收

- `client npm run verify` exit 0；node **79/79**（新增 `test/onboard.mjs` 9 条：步进夹取、末尾不越界、
  入口规则、文案切换、三类默认全开、进度点、标记读写与脏值）
- `vue-tsc --noEmit`：仍只有既有的 5 个文件报错，`onboard` 页与 `shared/onboard.ts` 零错
- `npm run build:h5` → `DONE Build complete`
- 浏览器：`python docs/ui-design/_shots/onboardcheck.py` → **28/28**
  （入口文案、三步标题与进度、第 2 步离线状态与两个出口、第 3 步三行与「默认备份」、
  文案不含 NAS / 令牌 / 内网 / IP、落盘标记、刷新后仍是「继续设置」、
  「跳过」也能完成、连过之后不再出现入口、全程无页面异常）

## 边界

- 只在 H5 验过。App 端没有真机证据（第 2 步的「扫码加入」跳到的是既有连接页，
  该页的扫码能力本轮没有改动，也没有重新验）。
- 第 2 步不直接内嵌扫码，而是跳既有连接页 —— 复用已有流程，代价是引导里多一次跳转。
- 引导不写任何服务端状态，换设备会重新走一遍。
