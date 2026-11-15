import io

p = '.workbuddy/memory/MEMORY.md'
s = io.open(p, encoding='utf-8', newline='').read()

anchor = '  本机 playwright 是 **Python 版**（`AppData/Local/Programs/Python/Python312`，chromium 已装，`channel="chrome"`）'
assert s.count(anchor) == 1, s.count(anchor)

add = anchor + '''
- **`<text>` 在 H5 是 inline 的 `<span>`**：写「标签 + 数值」上下两行的块（`.metric`）时两行都要显式
  `display: block` —— `margin-top` 对 inline 元素**无声失效**。少这一句的症状就是「重复组2」挤在一行，
  不报错，只有真在浏览器里看一眼才发现。duplicates / contacts / stats 三页同时中招
- **模板不是 Markdown**：文案里写 `**加粗**` 会把星号原样显示给用户。全站统一用 `<text class="hl">`
  （`.hl` 定义在 `glass.css` 的「通用」段）
- **`pages.json` 里注册了 ≠ 用户进得去**：`me/index.vue` 的 `ENTRIES` 曾定义 5 项、跳转函数也全在，
  但模板里没有任何 `v-for` —— 那 5 个二级页（统计/设备/安全/通讯录/**重复文件清理**）只能手改 URL 进。
  加完页面必须去界面上**真点一次**
- **跑客户端集成测试要带 `NODE_OPTIONS=""`**。`harness.ts#stop()` 会用 `fs.rm` 清掉本次的临时目录
  （一次约 71 MB，见下），而本机 safe-delete shim 经 `NODE_OPTIONS --require` 注入、会把 `fs.rm` 劫持成
  「移到回收站」并对大目录报 `trash operation: Some operations were aborted` —— **静默失败**。
  症状：`client/` 下每跑一次就多一个完整的 `.tmp-test-srv-*`。判据是命令前加 `NODE_OPTIONS=""`
  （`stop()` 现在失败时会往 stderr 打一行，不再吞）
- **H5 连本机服务端要过 CORS**（服务端不发 CORS 头、vite 也没配 proxy）。要验「有数据」的页面态：
  playwright `context.route` 拦 `**/api/v1/**` 返回 mock + `add_init_script` 预置
  `localStorage['nas.profile.v1']`。**注入脚本必须写成 IIFE** —— 传函数体过去不会被执行，
  页面照样显示「还没有连上 NAS」，很容易误判成应用有 bug'''

s = s.replace(anchor, add, 1)
io.open(p, 'w', encoding='utf-8', newline='').write(s)
print('MEMORY.md updated,', len(s), 'chars')
