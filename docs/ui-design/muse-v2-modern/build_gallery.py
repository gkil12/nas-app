from pathlib import Path
import base64

root = Path(__file__).resolve().parent
meta = [
    ('01-overview', '管理员概览 · 成员传输 · 相册瀑布流', '概览页用青绿在线胶囊和「1.28 TB」大数字建立第一视觉焦点；传输页用环形进度突出 68%；相册页改为两列错落瀑布流。'),
    ('02-inbox', '访客收件 · 邀请展开管理 · 收件空状态', '收件列表以头像、状态点与进度条组织邀请卡；管理页集中呈现待归档照片和危险操作；空状态用极简插画引导新建邀请。'),
    ('03-account', '管理员解锁 · 我的 · 离线重连', '管理员解锁改为底部玻璃面板；「我的」聚合存储卡与设置项；离线状态用明确的重连与连接设置双入口。'),
    ('04-backup', '欢迎引导 · 本机选片 · 备份就绪', '首次欢迎页强调「把回忆留在家里」；成员选片用三列圆角网格和勾选态；本机页用就绪进度环和「开始备份」收束。'),
    ('05-forms', '连接你的存储 · 新建邀请 · 编辑邀请校验', '连接、新建、编辑表单采用深色玻璃面板与大圆角输入框；日期校验错误就近显示，保存按钮固定在底部可见区域。'),
    ('06-visitor', '访问码 · 访客上传 · 上传进度', '访客页独立于管理端：输入访问码、选择文件、查看进度，简洁且不显示服务器路径或管理入口。'),
    ('07-workbench', '拾光桌面工作台 · 窄屏适配', '桌面网页保留侧栏导航与四张核心指标卡，邀请卡突出「复制分享链接」；右侧展示同一工作台的手机窄屏单列布局。'),
    ('08-immersive', '成员云相册 · 本机选片 · 全屏查看器', '成员端云相册和本机页沿用同一套深色照片语言；全屏查看器独立近黑背景、悬浮工具条与最少干扰。'),
    ('09-states', '上传完成 · 邀请过期 · 管理员登录', '访客上传完成给予明确反馈；过期页说明下一步且不上传；管理员登录与手机端共用账号，并展示会话过期提示。'),
]

css = '''
:root{color-scheme:dark;--bg:#090d12;--panel:#121922;--line:rgba(255,255,255,.10);--ink:#f3f7f4;--sub:#9aabb0;--mint:#b6ff72;--cyan:#5ce1e6}
*{box-sizing:border-box}html{scroll-behavior:smooth}body{margin:0;background:radial-gradient(1100px 420px at 12% -8%,rgba(92,225,230,.15),transparent 60%),radial-gradient(900px 420px at 100% 0%,rgba(182,255,114,.10),transparent 55%),var(--bg);color:var(--ink);font:16px/1.7 system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;padding:0 3vw 72px}
.wrap{max-width:1280px;margin:0 auto}header{padding:56px 0 28px}.badge{display:inline-flex;align-items:center;gap:8px;border:1px solid rgba(182,255,114,.35);color:var(--mint);background:rgba(182,255,114,.06);border-radius:999px;padding:7px 14px;font-size:12px;letter-spacing:.18em}
h1{font-size:clamp(30px,4.4vw,54px);line-height:1.14;letter-spacing:-.02em;margin:20px 0 14px;font-weight:800}h1 em{font-style:normal;background:linear-gradient(100deg,var(--cyan),var(--mint));-webkit-background-clip:text;background-clip:text;color:transparent}
header p{color:var(--sub);font-size:15px;max-width:760px;margin:0}.swatches{display:flex;gap:10px;flex-wrap:wrap;margin:22px 0 0}.swatches span{display:inline-flex;align-items:center;gap:8px;padding:6px 12px;border:1px solid var(--line);border-radius:999px;background:rgba(255,255,255,.03);font-size:12px;color:#cbd6d8;letter-spacing:.02em}.swatches i{width:12px;height:12px;border-radius:50%;display:inline-block}
nav{display:flex;gap:8px;overflow:auto;position:sticky;top:0;z-index:5;padding:14px 0;background:rgba(9,13,18,.82);backdrop-filter:blur(20px);-webkit-backdrop-filter:blur(20px);border-bottom:1px solid var(--line);margin-bottom:8px}
nav a{white-space:nowrap;text-decoration:none;color:#c9d7d6;border:1px solid var(--line);border-radius:999px;padding:9px 15px;font-size:13px;background:rgba(255,255,255,.035);transition:.18s}nav a:hover,nav a:focus-visible{color:#0a1012;background:var(--mint);border-color:var(--mint);outline:none}
section{scroll-margin-top:78px;padding:38px 0 6px}.head{display:flex;align-items:baseline;gap:14px;flex-wrap:wrap;margin-bottom:6px}.num{color:var(--mint);font-variant-numeric:tabular-nums;font-weight:700;font-size:13px;letter-spacing:.12em}h2{font-size:clamp(20px,2.3vw,28px);line-height:1.3;margin:0;letter-spacing:-.01em}
p.desc{margin:6px 0 18px;color:var(--sub);font-size:14px;max-width:920px}figure{margin:0;border:1px solid var(--line);border-radius:30px;padding:10px;background:linear-gradient(160deg,rgba(255,255,255,.07),rgba(255,255,255,.015));box-shadow:0 24px 70px rgba(0,0,0,.38),inset 0 1px 0 rgba(255,255,255,.06);overflow:auto}
figure img{width:100%;display:block;border-radius:21px;cursor:zoom-in;transition:transform .35s cubic-bezier(.2,.8,.2,1)}figure img:hover{transform:scale(1.008)}figure.zoom img{width:auto;max-width:none;cursor:zoom-out;transform:none}
figure figcaption{display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap;padding:10px 8px 4px;color:#8fa2a6;font-size:12px}figure figcaption a{color:var(--cyan);text-decoration:none}footer{margin-top:52px;padding-top:22px;border-top:1px solid var(--line);color:#7e9195;font-size:13px}.tip{color:#8fa2a6;font-size:13px;margin-top:10px}
@media(max-width:640px){body{padding:0 14px 48px}header{padding-top:34px}figure{padding:7px;border-radius:22px}figure img{border-radius:16px}section{padding-top:28px}}@media(prefers-reduced-motion:reduce){html{scroll-behavior:auto}figure img{transition:none}}
'''

parts = [
    '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>NAS 同步 · Muse 原型图集 v2 现代版</title><style>',
    css,
    '</style></head><body><div class="wrap"><header><span class="badge">✦ &nbsp;拾光 / MUSE / V2 MODERN</span><h1>重新设计，<br><em>更现代的家庭存储。</em></h1><p>NAS 同步 · 9 张原型图板，覆盖 25 个核心界面。以深空黑、玻璃拟态、荧光薄荷绿与超大无衬线标题替换上一版纸面风格；按 1.0.42 的入口与导航组织。点击任意图片可放大到原始尺寸，再次点击还原。</p><div class="swatches"><span><i style="background:#090D12;border:1px solid #33414a"></i>深空黑 #090D12</span><span><i style="background:#B6FF72"></i>荧光薄荷 #B6FF72</span><span><i style="background:#5CE1E6"></i>电光青 #5CE1E6</span><span><i style="background:#1E2A36"></i>玻璃面板 #16202A</span><span><i style="background:#F3F7F4"></i>正文白 #F3F7F4</span></div></header><nav aria-label="图板目录">',
]
for i, (key, title, _) in enumerate(meta, 1):
    short = title.split(' · ')[0]
    parts.append(f'<a href="#p{i}">{i:02}&nbsp; {short}</a>')
parts.append('</nav>')
for i, (key, title, desc) in enumerate(meta, 1):
    b64 = base64.b64encode((root / (key + '.webp')).read_bytes()).decode('ascii')
    parts.append(
        f'<section id="p{i}"><div class="head"><span class="num">{i:02} / 09</span><h2>{title}</h2></div>'
        f'<p class="desc">{desc}</p><figure><img alt="{title}" loading="lazy" '
        f"onclick=\"document.getElementById('p{i}').classList.toggle('zoom')\" src=\"data:image/webp;base64,{b64}\">"
        f'<figcaption><span>{key}.webp · {title}</span><a href="{key}.webp" target="_blank" rel="noopener">打开原图 ↗</a></figcaption></figure></section>'
    )
parts.append('<footer>NAS 同步 · Muse 原型图集 v2 现代版　|　手机端最小验收宽度 360px、关键触控目标 44px、管理员 / 成员 / 访客权限入口分流等产品约束保持不变。本图集中的容量、速率、人名与文件为原型示意数据，不代表真实 NAS 状态。<br>全部图片为 Muse 生成并保存为原始 WebP 文件，离线预览内嵌原图。</footer></div></body></html>')
out = root / '拾光-NAS-原型图集-v2现代版.html'
out.write_text(''.join(parts), encoding='utf-8')
print(out, out.stat().st_size)

readme = '''# 拾光 · NAS 同步 原型图集 v2（现代版）

本轮按「不符合现代审美」重新设计，视觉方向由上一版的浅色纸面 + 宋体刊头，改为深空黑底 + 玻璃拟态 + 荧光薄荷/电光青强调色 + 超大粗体无衬线标题。

## 设计语言

- 背景：深空黑 `#090D12`，局部青绿与冷蓝环境光。
- 强调：荧光薄荷 `#B6FF72`（主操作/在线态）与电光青 `#5CE1E6`（进度/数据）。
- 组件：28–32px 大圆角深色玻璃卡片、1px 冷白高光描边、实心亮色胶囊导航选中项。
- 信息：大数据数字建立焦点，减少装饰线条和边框；相册改用大幅照片与错落瀑布流。

## 图板

| 编号 | 文件 | 内容 |
| --- | --- | --- |
''' + '\n'.join(f'| {i:02} | `{key}.webp` | {title} |' for i, (key, title, _) in enumerate(meta, 1)) + '''

## 交付

- `拾光-NAS-原型图集-v2现代版.html`：离线图集，内嵌全部原图，点击可放大。
- `拾光-NAS-原型图集-v2现代版.zip`：9 张原图 WebP 打包。
- `*.webp`：也可单独取用的原始图片。

> 原型图中的容量、速率、人名与文件为设计示意，不代表真实 NAS 数据。产品范围与导航按客户端 1.0.42 的现状组织。
'''
(root / 'README.md').write_text(readme, encoding='utf-8')
print('README written')
