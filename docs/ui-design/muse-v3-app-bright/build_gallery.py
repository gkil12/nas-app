from pathlib import Path
import base64
import zipfile


root = Path(__file__).resolve().parent

meta = [
    (
        "01-admin-home",
        "管理员主导航 · 概览、访客收件与我的",
        "概览用 1.28 TB 大数字、36% 渐变容量环和四张彩底快捷入口建立焦点；访客收件以渐变收件箱概览和两条邀请进度卡组织信息；我的用头像与六条分组入口收束管理功能。三张主页面都使用五项悬浮胶囊菜单，并正确高亮当前项。",
    ),
    (
        "02-admin-gallery",
        "管理员相册 · 照片流、专辑与全屏查看",
        "相册主页以两列圆角封面组织照片与视频；「夏日海边」详情页用大幅封面、日期与三列缩略网格承接浏览；查看器在照片上叠加通透工具条，并在底部白卡集中「收藏 / 保存到手机 / 分享」，不使用暗色遮罩。",
    ),
    (
        "03-admin-files",
        "管理员文件 · 列表、详情与重复清理",
        "文件主页用浅色渐变文件夹图标与 PDF / MP4 彩色类型徽标分层；文件详情把封面、格式、大小、分辨率、位置面包屑和两项操作收进同一屏；重复文件以 286 MB 可释放空间圆环和保留最清晰版本的说明，把清理行动放在视觉中心。",
    ),
    (
        "04-admin-invitations",
        "管理员收件 · 邀请详情、新建与编辑校验",
        "邀请详情用粉彩二维码卡、访客 / 已收统计与进度条集中展示；新建页将名称、有效期、上传上限和允许类型收进一张白卡；编辑页用浅珊瑚提示标出时间校验错误，并让保存按钮保持底部可达。",
    ),
    (
        "05-admin-appearance",
        "管理员外观、解锁与连接设置",
        "外观页提供极简 / 自然 / 暖调 / 婚礼四套浅色主题预览，材质选择与「应用外观」同屏；管理员解锁在柔光盾牌插画下用单一密码卡完成验证；连接设置并排内网 / 公网地址与自动切换提示，突出「保存并连接」。",
    ),
    (
        "06-member-backup",
        "成员本机选片与传输队列",
        "本机页以三列相册网格、靛蓝勾选圆标和「下一步 · 9 张」建立清晰的选片路径；传输首页用橙色文件夹软 3D 插画和「＋ 新建备份」传达就绪；队列页以 68% 大数字、渐变进度条、三枚筛选胶囊和单任务暂停 / 全部暂停让状态一眼可读。",
    ),
    (
        "07-member-cloud-album",
        "成员云相册与沉浸查看",
        "云相册主页用「2025 · 夏日海边」渐变专题卡、照片 / 视频 / 专辑胶囊和三列照片流营造轻快浏览；专辑详情用大幅封面、家人共享徽标与缩略网格延续同一语言；查看器以明亮海边大图搭配通透工具条、白色信息卡与粉彩操作胶囊。",
    ),
    (
        "08-member-onboarding",
        "成员设置、引导与连接 NAS",
        "设置主页由个人卡、已连接渐变卡、备份偏好开关、上传限速分段控件和外观入口组成；欢迎页用云朵与照片卡片软 3D 插画、三步指示和「开始设置」聚焦首次体验；连接页将扫码与手动填写放在同一张表单卡中，贴合管理员邀请加入的真实路径。",
    ),
    (
        "09-member-states",
        "空态、备份完成与离线重连",
        "本机空态用叠放照片插画和「去授权照片 / 先选择文件备份」双入口；传输成功以薄荷绿对勾、26 张、82 MB、18 秒和已完成列表给出明确反馈；离线重连以暖粉渐变卡解释原因，只提供重新连接与检查设置，并说明已备份照片仍然安全。",
    ),
]


css = r"""
:root{
  color-scheme:light;
  --bg:#f7f8ff;--surface:#ffffff;--surface-soft:#f0f0ff;
  --ink:#1c2033;--sub:#707891;--muted:#9097ad;
  --primary:#5358f5;--violet:#8a6df2;--mint:#35d6b4;
  --coral:#ff8e63;--sky:#54b9ff;--line:rgba(83,88,245,.12);
  --shadow:0 22px 56px rgba(91,91,180,.15),0 3px 10px rgba(83,88,245,.06);
}
*{box-sizing:border-box}
html{scroll-behavior:smooth}
body{
  margin:0;color:var(--ink);
  font:16px/1.72 system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;
  background:
    radial-gradient(900px 500px at 8% -2%,rgba(185,179,255,.32),transparent 62%),
    radial-gradient(760px 460px at 100% 7%,rgba(255,196,218,.25),transparent 64%),
    linear-gradient(180deg,#fcfcff 0%,#f4f5ff 48%,#f8f8ff 100%);
  background-attachment:fixed;
}
body::before{
  content:"";position:fixed;inset:0;pointer-events:none;z-index:-1;opacity:.5;
  background-image:radial-gradient(rgba(83,88,245,.11) .8px,transparent .8px);
  background-size:24px 24px;
  mask-image:linear-gradient(to bottom,black,transparent 70%);
  -webkit-mask-image:linear-gradient(to bottom,black,transparent 70%);
}
.wrap{max-width:1400px;margin:0 auto;padding:0 36px 72px}
.hero{display:grid;grid-template-columns:minmax(0,1.12fr) minmax(320px,.88fr);gap:38px;align-items:center;padding:52px 0 32px}
.badge{display:inline-flex;align-items:center;gap:9px;background:rgba(255,255,255,.72);border:1px solid var(--line);border-radius:999px;padding:7px 14px;font-size:12px;letter-spacing:.13em;color:var(--primary);font-weight:700;box-shadow:0 5px 16px rgba(83,88,245,.07)}
.badge i{display:inline-block;width:7px;height:7px;border-radius:50%;background:var(--mint);box-shadow:0 0 0 3px rgba(53,214,180,.14)}
h1{font-size:clamp(38px,4.7vw,68px);line-height:1.08;letter-spacing:-.035em;margin:20px 0 17px;font-weight:850}
h1 em{font-style:normal;background:linear-gradient(98deg,#5358f5 4%,#8d6bf4 48%,#ff8c95 98%);-webkit-background-clip:text;background-clip:text;color:transparent}
.lede{color:var(--sub);font-size:16px;max-width:720px;margin:0}
.lede strong{color:var(--ink);font-weight:650}
.swatches{display:flex;gap:9px;flex-wrap:wrap;margin:22px 0 0}
.swatches span{display:inline-flex;align-items:center;gap:7px;padding:6px 11px 6px 8px;border:1px solid var(--line);border-radius:999px;background:rgba(255,255,255,.58);font-size:12px;color:#58607a}
.swatches i{width:15px;height:15px;border-radius:50%;display:inline-block;border:1px solid rgba(28,32,51,.08)}
.dock-card{background:rgba(255,255,255,.72);border:1px solid var(--line);border-radius:28px;padding:24px 24px 22px;box-shadow:var(--shadow);backdrop-filter:blur(16px);-webkit-backdrop-filter:blur(16px)}
.dock-card h2{font-size:14px;letter-spacing:.04em;margin:0 0 14px;font-weight:750;color:var(--sub)}
.dock-row{margin:0 0 17px}
.dock-row:last-of-type{margin-bottom:0}
.dock-label{display:flex;justify-content:space-between;align-items:center;margin-bottom:7px;font-size:12px;color:var(--muted)}
.dock-label b{color:var(--ink);font-size:12px;letter-spacing:.03em}
.dock{display:flex;gap:2px;padding:5px;border-radius:999px;border:1px solid rgba(83,88,245,.12);background:linear-gradient(160deg,rgba(246,246,255,.94),rgba(255,255,255,.82));box-shadow:0 12px 26px rgba(83,88,245,.12),inset 0 1px 0 rgba(255,255,255,.9)}
.dock b{flex:1;display:flex;align-items:center;justify-content:center;white-space:nowrap;border-radius:999px;padding:10px 5px;font-size:13px;font-weight:600;color:#8a91a7}
.dock b.on{color:var(--primary);background:#fff;box-shadow:0 4px 11px rgba(83,88,245,.2),inset 0 1px 0 #fff}
.dock-note{margin:15px 0 0;font-size:12px;line-height:1.65;color:var(--sub)}
.dock-note strong{color:var(--primary);font-weight:650}
nav{display:flex;gap:8px;overflow:auto;position:sticky;top:12px;z-index:10;padding:11px;margin:4px 0 8px;border:1px solid rgba(83,88,245,.1);border-radius:999px;background:rgba(255,255,255,.78);backdrop-filter:blur(20px);-webkit-backdrop-filter:blur(20px);box-shadow:0 12px 34px rgba(83,88,245,.1);scrollbar-width:thin}
nav a{white-space:nowrap;text-decoration:none;color:#666e88;border:1px solid transparent;border-radius:999px;padding:8px 14px;font-size:13px;font-weight:600;transition:.18s}
nav a:hover,nav a:focus-visible{color:var(--primary);background:#fff;border-color:rgba(83,88,245,.16);box-shadow:0 4px 12px rgba(83,88,245,.1);outline:none}
section{scroll-margin-top:94px;padding:40px 0 6px}
.head{display:flex;align-items:baseline;gap:14px;flex-wrap:wrap;margin-bottom:5px}
.num{color:var(--primary);font-variant-numeric:tabular-nums;font-weight:750;font-size:13px;letter-spacing:.1em;background:#fff;border:1px solid rgba(83,88,245,.14);border-radius:999px;padding:4px 10px;box-shadow:0 4px 12px rgba(83,88,245,.07)}
h2{font-size:clamp(21px,2.25vw,30px);line-height:1.28;margin:0;letter-spacing:-.02em;font-weight:800}
p.desc{margin:7px 0 18px;color:var(--sub);font-size:14px;line-height:1.8;max-width:1080px}
figure{margin:0;border:1px solid rgba(83,88,245,.11);border-radius:30px;padding:10px;background:linear-gradient(155deg,rgba(255,255,255,.95),rgba(250,250,255,.76));box-shadow:0 24px 70px rgba(91,91,180,.16),inset 0 1px 0 rgba(255,255,255,.92);overflow:auto}
figure img{width:100%;height:auto;display:block;border-radius:21px;cursor:zoom-in;transition:transform .35s cubic-bezier(.2,.8,.2,1)}
figure img:hover{transform:scale(1.006)}
figure.zoom img{width:auto;max-width:none;cursor:zoom-out;transform:none}
figure figcaption{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;padding:11px 8px 4px;color:#8189a2;font-size:12px}
figure figcaption a{color:var(--primary);text-decoration:none;font-weight:650}
figure figcaption a:hover{text-decoration:underline}
.scope{display:flex;justify-content:space-between;gap:18px;align-items:flex-start;margin:32px 0 0;padding:18px 22px;background:rgba(255,255,255,.6);border:1px solid var(--line);border-radius:22px;color:var(--sub);font-size:13px}
.scope b{color:var(--ink)}
.scope span:first-child{max-width:780px}
footer{margin-top:56px;padding-top:23px;border-top:1px solid var(--line);color:#838aa3;font-size:13px}
footer strong{color:#596179}
@media(max-width:900px){.hero{grid-template-columns:1fr;gap:25px;padding-top:40px}.dock-card{max-width:640px}}
@media(max-width:640px){.wrap{padding:0 14px 48px}.hero{padding-top:30px}.dock-card{padding:18px 14px;border-radius:22px}.dock b{font-size:12px;padding:9px 2px}.dock-note{font-size:11px}nav{top:6px;border-radius:22px;padding:8px}figure{padding:7px;border-radius:22px}figure img{border-radius:16px}section{padding-top:30px}.scope{display:block;padding:14px 16px}.scope span{display:block;margin-bottom:6px}}
@media(prefers-reduced-motion:reduce){html{scroll-behavior:auto}figure img{transition:none}}
"""


def dock(labels: list[str], active: int) -> str:
    cells = "".join(
        f'<b class="on" aria-current="page">{label}</b>' if idx == active else f"<b>{label}</b>"
        for idx, label in enumerate(labels)
    )
    return f'<div class="dock" aria-label="底部菜单示意">{cells}</div>'


parts = [
    '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    "<title>拾光 App · 明亮版高保真原型图集 v3</title><style>",
    css,
    "</style></head><body><div class=\"wrap\"><header class=\"hero\"><div>",
    '<span class="badge"><i></i>MUSE · APP ONLY · V3 BRIGHT</span>',
    "<h1>明亮一点，<br><em>回忆更近。</em></h1>",
    '<p class="lede"><strong>只重新设计手机 App，保留现有 Web 界面。</strong>9 张高保真图板覆盖管理员与成员核心流程；沿用已实现 App 的薰衣草白底、靛蓝主色与白色玻璃悬浮菜单，用粉彩、软 3D 插画和更粗的无衬线标题，把家庭存储做得更轻盈、更有温度。</p>',
    '<div class="swatches"><span><i style="background:#F7F8FF"></i>薰衣草白 #F7F8FF</span><span><i style="background:#5358F5"></i>靛蓝紫 #5358F5</span><span><i style="background:#35D6B4"></i>薄荷 #35D6B4</span><span><i style="background:#FF8E63"></i>珊瑚 #FF8E63</span><span><i style="background:#54B9FF"></i>天蓝 #54B9FF</span><span><i style="background:#1C2033"></i>深墨 #1C2033</span></div>',
    "</div>",
    '<aside class="dock-card" aria-label="菜单栏规则"><h2>菜单栏 · 与现有实现对齐</h2>',
    '<div class="dock-row"><div class="dock-label"><span>管理员端 · 主页面</span><b>5 项</b></div>',
    dock(["概览", "相册", "文件", "收件", "我的"], 0),
    "</div>",
    '<div class="dock-row"><div class="dock-label"><span>成员端 · 主页面</span><b>4 项</b></div>',
    dock(["本机", "传输", "云相册", "设置"], 1),
    "</div>",
    '<p class="dock-note">悬浮<strong>白色玻璃胶囊</strong>，选中项为内置<strong>白色高光椭圆透镜</strong>；图标与文字变靛蓝紫，未选中为中性灰。子页面隐藏菜单栏，用左上返回键保持上下文。</p>',
    "</aside></header><nav aria-label=\"图板目录\">",
]

nav_short = [
    "主导航",
    "管理员相册",
    "管理员文件",
    "管理员收件",
    "管理员外观",
    "成员备份",
    "成员云相册",
    "成员引导",
    "成员状态",
]
for idx, ((key, title, _), short) in enumerate(zip(meta, nav_short), 1):
    parts.append(f'<a href="#p{idx}" title="{title}">{idx:02}&nbsp; {short}</a>')
parts.append("</nav>")

for idx, (key, title, desc) in enumerate(meta, 1):
    payload = base64.b64encode((root / f"{key}.webp").read_bytes()).decode("ascii")
    parts.append(
        f'<section id="p{idx}"><div class="head"><span class="num">{idx:02} / 09</span><h2>{title}</h2></div>'
        f'<p class="desc">{desc}</p><figure><img alt="{title}" loading="lazy" '
        f'decoding="async" '
        f"onclick=\"this.closest('figure').classList.toggle('zoom')\" "
        f'src="data:image/webp;base64,{payload}">'
        f'<figcaption><span>{key}.webp · 原始图板 1920 × 1280</span>'
        f'<a href="{key}.webp" target="_blank" rel="noopener">打开原图 ↗</a></figcaption></figure></section>'
    )

parts.append(
    "</div>"
    '<div class="wrap"><div class="scope"><span><b>范围：</b>本图集只包含手机 App 原型。管理 Web 与访客上传网页保持现有样式，本轮未修改任何产品样式代码，也未绘制 Web 图板。</span>'
    "<span><b>用法：</b>点击图片放大到原始尺寸，再次点击还原；也可打开每张图板对应的 WebP 原图。</span></div>"
    "<footer><strong>拾光 App · 明亮版高保真原型图集 v3</strong>　|　9 张 Muse 生成图板，1920 × 1280，内嵌原始 WebP 供离线预览。"
    "</footer></div></body></html>"
)

out = root / "拾光-App-明亮版原型图集-v3.html"
out.write_text("".join(parts), encoding="utf-8")
print(f"HTML: {out} ({out.stat().st_size:,} bytes)")

readme_lines = [
    "# 拾光 App · 明亮版高保真原型图集（v3）",
    "",
    "本轮按最新要求**只重新设计手机 App**，将上一版的暗黑风替换为明亮、通透、有家庭温度的粉彩玻璃风格。管理 Web 与访客上传网页保持现有样式：未修改任何产品样式代码，也未把 Web 页面纳入此图集。",
    "",
    "## 设计方向",
    "",
    "- 页面底色：薰衣草白 `#F7F8FF`；内容卡：纯白大圆角卡片、极浅紫灰细边、柔紫阴影。",
    "- 主色：鲜亮靛蓝紫 `#5358F5` 到紫粉的渐变；点缀薄荷 `#35D6B4`、珊瑚 `#FF8E63`、天蓝 `#54B9FF`。",
    "- 文字：现代中文无衬线；深墨 `#1C2033`、次级 `#7D84A0`；大标题特粗，数据数字醒目，留白更充分。",
    "- 插画：软 3D 云朵、文件夹、照片卡与小闪光，仅用于空态、欢迎、传输就绪 / 成功等情绪节点。",
    "- 菜单：沿用已实现 App 的悬浮玻璃胶囊结构，选中项是胶囊内部的白色微凸椭圆透镜。管理员 5 项为「概览 / 相册 / 文件 / 收件 / 我的」，成员 4 项为「本机 / 传输 / 云相册 / 设置」。主页面显示，子页面隐藏并保留左上返回。",
    "",
    "## 图板清单",
    "",
    "| 编号 | 原始文件 | 页面与亮点 |",
    "| --- | --- | --- |",
]
for idx, (key, title, desc) in enumerate(meta, 1):
    readme_lines.append(f"| {idx:02} | `{key}.webp` | **{title}**<br>{desc} |")

readme_lines += [
    "",
    "## 交付文件",
    "",
    "- `拾光-App-明亮版原型图集-v3.html`：单文件离线图集，内嵌全部 9 张原图；点击图片放大 / 还原。",
    "- `拾光-App-明亮版原型图集-v3.zip`：9 张原始 WebP 与 README 的打包文件。",
    "- `01-admin-home.webp` … `09-member-states.webp`：9 张 1920 × 1280 的 Muse 原始 WebP，可单独取用。",
    "- `build_gallery.py`：图集、说明文档和压缩包的生成脚本。",
    "",
    "## 核验与说明",
    "",
    "- 9 张图均由 Muse 生成并保存为原始 WebP；已逐张目视核对：三台手机整机完整入画、主页面底栏标签与顺序正确、整体为高亮浅色而非深色页面。",
    "- Muse 生成图是概念高保真原型，不是可运行的 UI 或客户端实机截图。少量小字属于模型绘制，个别笔画可能轻微模糊；核心标题、菜单与操作文案已检查，开发落地时请以产品文案与需求文档为准。",
    "- 图板中的容量、速率、人名、日期、照片与文件数量均为设计示意，不代表真实 NAS 数据。",
    "- 上一版 `muse-v2-modern` 保留为历史资料，不覆盖。",
]
(root / "README.md").write_text("\n".join(readme_lines) + "\n", encoding="utf-8")
print("README written")

zip_path = root / "拾光-App-明亮版原型图集-v3.zip"
with zipfile.ZipFile(zip_path, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=6) as archive:
    for key, _, _ in meta:
        archive.write(root / f"{key}.webp", arcname=f"{key}.webp")
    archive.write(root / "README.md", arcname="README.md")
print(f"ZIP: {zip_path} ({zip_path.stat().st_size:,} bytes)")
