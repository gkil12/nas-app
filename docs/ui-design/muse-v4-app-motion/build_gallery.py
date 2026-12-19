"""构建「拾光 · 明亮版动效原型 v4」的静态图集与压缩包。

输入：同目录下的 01-12 号 Muse 图板（webp），03/04/05/07 从 v3 图集沿用。
输出：
  拾光-App-动效图集-v4.html —— 单文件图集，图片内嵌 base64，可离线打开
  拾光-App-明亮版原型图集-v4.zip —— 图板源文件 + 原型 + README
"""

from pathlib import Path
import base64
import zipfile

ROOT = Path(__file__).resolve().parent
V3 = ROOT.parent / "muse-v3-app-bright"

BOARDS = [
    (
        "01-admin-home",
        "管理端首页 · 概览、访客收件与我的",
        "Muse v4 重绘：1.28 TB 大数字配 42% 渐变容量环，家庭 NAS 装置以现有 device.svg 造型作为视觉锚点；访客收件用渐变收件箱卡片组织，我的页以头像与分组入口收拢管理能力。",
        "muse-v4",
    ),
    (
        "02-admin-gallery",
        "管理员相册 · 照片流、专辑与全屏查看",
        "两列圆角封面组织照片与视频；夏日海边专辑详情用大封面、日期与三列缩略网格；查看器叠加半透明工具条，底部白卡集中收藏 / 保存 / 分享。",
        "v3 沿用",
    ),
    (
        "03-admin-files",
        "管理员文件 · 列表、详情与重复清理",
        "文件主页用浅色渐变文件夹图标与类型色标；详情页集中封面、格式、大小、位置；重复文件以「286 MB 可释放空间」环形说明把清理行动放在视觉中心。",
        "v3 沿用",
    ),
    (
        "04-admin-invitations",
        "管理员收件 · 邀请详情、新建与编辑校验",
        "邀请详情用粉色二维码卡、访客 / 已收统计与进度条；新建页把名称、有效期、上传上限与允许类型收进一张白卡；编辑页用浅珊瑚提示标注时间校验错误。",
        "v3 沿用",
    ),
    (
        "05-admin-appearance",
        "管理员外观、解锁与连接设置",
        "外观页提供极简 / 自然 / 暖调 / 婚礼四套浅色主题；解锁页在柔光圆盘前用单一密码卡完成验证；连接设置并列内网 / 公网地址并突出「保存并连接」。",
        "v3 沿用",
    ),
    (
        "06-member-backup",
        "成员本机选片与传输队列",
        "Muse v4 重绘：本机页以三列相册网格、靛蓝勾选圆标和「下一步 · N 张」建立选片路径；队列屏把进度、传输目标 NAS、单任务列表收在同一张柔光卡中。",
        "muse-v4",
    ),
    (
        "07-member-cloud-album",
        "成员云相册与沉浸查看",
        "云相册主页用渐变专题卡与三列照片流营造轻快浏览；专辑详情用大封面与家人共享徽标延续语言；查看器以明亮海边大图搭配白卡工具条。",
        "v3 沿用",
    ),
    (
        "08-member-onboarding",
        "成员设置、欢迎引导与连接 NAS",
        "Muse v4 重绘：设置页 / 欢迎页 / 连接市电网络（严选：NAS 连接卡、扫描与手动填写同屏）。把「连接到家里的 NAS」做成三步引导，第一屏即出现 NAS 装置与数据流动的插画。",
        "muse-v4",
    ),
    (
        "09-member-states",
        "空态、备份完成与离线重连",
        "Muse v4 重绘：本机空态用叠放照片插画与双入口；完成态以薄荷绿对勾、张数 / 大小 / 用时与 NAS 安放插画给出明确反馈；离线态以暖粉卡片解释原因并只提供重新连接与检查设置。",
        "muse-v4",
    ),
    (
        "10-launch-motion",
        "启动动效 · 品牌苏醒 → 连接 NAS → 抵达首页",
        "Muse v4 新增：启动帧时间表，标出品牌图标轻弹（420ms）、光环扩散（2.1s）、NAS 弧线连接与首页内容的错峰入场；下方给出可交互原型的入口。",
        "muse-v4",
    ),
    (
        "11-upload-motion",
        "上传动效 · 选片 → 飞入 NAS → 安全抵达",
        "Muse v4 新增：上传帧时间表，从选片圆标回弹、照片沿弧线飞入 NAS、进度环推进，到勾选描线与徽章轻放；标注每段的时长和缓动曲线。",
        "muse-v4",
    ),
    (
        "12-micro-motion",
        "微交互动效 · 触感与节奏",
        "Muse v4 新增：Dock 透镜（250ms）、软开关回弹（240ms）、骨架屏加载（1.4s）与 toast 反馈的规格板，便于实现时对齐节奏。",
        "muse-v4",
    ),
]


def board_path(slug: str, source: str) -> Path:
    if source == "muse-v4":
        return ROOT / f"{slug}-v4.webp"
    return V3 / f"{slug}.webp"


def archive_name(slug: str, source: str) -> str:
    return f"{slug}-v4.webp" if source == "muse-v4" else f"{slug}.webp"


def build_html() -> str:
    cards = []
    for slug, title, desc, source in BOARDS:
        path = board_path(slug, source)
        b64 = base64.b64encode(path.read_bytes()).decode("ascii")
        tag = (
            '<span class="tag tag-new">Muse v4 新增</span>'
            if "新增" in source or "重绘" in source
            else '<span class="tag">v3 沿用</span>'
        )
        cards.append(
            f"""
      <figure class="board" id="{slug}">
        <img src="data:image/webp;base64,{b64}" alt="{title}" width="1920" height="1280" decoding="async">
        <figcaption>
          <div class="board-head"><span class="no">{slug.split('-')[0]}</span><h2>{title}</h2>{tag}</div>
          <p>{desc}</p>
        </figcaption>
      </figure>"""
        )

    toc = "".join(
        f'<a href="#{slug}"><span>{slug.split("-")[0]}</span>{title.split(" · ")[0]}</a>'
        for slug, title, _, _ in BOARDS
    )

    return f"""<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>拾光 · 明亮版动效图集 v4</title>
<style>
:root{{color-scheme:light;--ink:#1c2033;--sub:#707891;--primary:#5358f5;--mint:#35d6b4;--line:rgba(83,88,245,.12)}}
*{{box-sizing:border-box}}
body{{margin:0;color:var(--ink);font:16px/1.72 system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;
  background:radial-gradient(900px 520px at 6% -4%,rgba(185,179,255,.34),transparent 62%),radial-gradient(820px 480px at 100% 4%,rgba(255,196,218,.26),transparent 64%),linear-gradient(180deg,#fcfcff,#f4f5ff 52%,#f8f8ff)}}
.wrap{{max-width:1180px;margin:0 auto;padding:38px 26px 72px}}
header.hero{{display:flex;flex-wrap:wrap;gap:26px;align-items:flex-end;justify-content:space-between;padding-bottom:24px;border-bottom:1px solid var(--line)}}
.kicker{{margin:0 0 6px;color:#5f63d9;font-size:11px;font-weight:800;letter-spacing:.2em}}
h1{{margin:0;font-size:clamp(28px,4vw,42px);line-height:1.16;letter-spacing:-1px}}
.lead{{margin:12px 0 0;max-width:680px;color:var(--sub);font-size:15px}}
.cta{{display:flex;gap:10px;flex-wrap:wrap}}
.cta a{{display:inline-flex;align-items:center;gap:6px;padding:11px 16px;border-radius:14px;text-decoration:none;font-size:14px;font-weight:700;color:#fff;background:linear-gradient(112deg,#545cff,#a479f6);box-shadow:0 16px 24px -16px rgba(75,76,235,.9)}}
.cta a.ghost{{color:#4e53c8;background:#fff;border:1px solid var(--line);box-shadow:none}}
nav.toc{{display:flex;flex-wrap:wrap;gap:8px;margin:22px 0 30px}}
nav.toc a{{display:inline-flex;align-items:center;gap:7px;padding:7px 13px;border-radius:999px;background:rgba(255,255,255,.8);border:1px solid var(--line);text-decoration:none;color:#4b5080;font-size:13px}}
nav.toc a span{{font-weight:800;color:#5f63d9}}
.board{{margin:0 0 44px;background:#fff;border-radius:26px;padding:14px;border:1px solid rgba(255,255,255,.9);box-shadow:0 30px 60px -44px rgba(52,46,128,.42)}}
.board img{{display:block;width:100%;height:auto;border-radius:16px;background:#eef0ff}}
figcaption{{padding:16px 10px 6px}}
.board-head{{display:flex;align-items:center;gap:10px;flex-wrap:wrap}}
.board-head .no{{display:inline-grid;place-items:center;width:30px;height:30px;border-radius:10px;background:linear-gradient(135deg,#5963ff,#9f7af7);color:#fff;font-size:12px;font-weight:800}}
.board-head h2{{margin:0;font-size:19px;letter-spacing:-.2px}}
.tag{{padding:4px 10px;border-radius:999px;background:#eef0ff;color:#5b60d6;font-size:11px;font-weight:700}}
.tag-new{{background:#e2f8f1;color:#1f8f78}}
figcaption p{{margin:8px 0 0;color:var(--sub);font-size:14px;line-height:1.75}}
footer{{margin-top:36px;padding-top:20px;border-top:1px solid var(--line);color:#8a8fae;font-size:12.5px}}
@media (max-width:640px){{.wrap{{padding:22px 14px 46px}}.board{{padding:8px;border-radius:18px}}figcaption{{padding:12px 6px 4px}}}}
</style>
</head>
<body>
<div class="wrap">
  <header class="hero">
    <div>
      <p class="kicker">SHIGUANG · BRIGHT UI · MUSE v4</p>
      <h1>拾光 · 明亮版动效图集 v4</h1>
      <p class="lead">在 v3 明亮界面的基础上，加入家庭 NAS 装置语言与启动、上传、微交互三组动效规格。01 / 06 / 08 / 09 由 Muse 重绘，10 / 11 / 12 为新增动效板，02 / 03 / 04 / 05 / 07 沿用 v3。</p>
    </div>
    <div class="cta">
      <a href="拾光-App-动效原型-v4.html">打开可交互原型</a>
      <a class="ghost" href="#10-launch-motion">看动效规格</a>
    </div>
  </header>
  <nav class="toc">{toc}</nav>
  {"".join(cards)}
  <footer>所有图板由 Muse 生成并本地归档 · 页面离线可用 · 原型与图集均不依赖外部资源</footer>
</div>
</body>
</html>
"""


def main() -> None:
    missing = [str(p) for slug, _, _, src in BOARDS for p in [board_path(slug, src)] if not p.exists()]
    if missing:
        raise SystemExit("Missing boards:\n" + "\n".join(missing))

    html_path = ROOT / "拾光-App-动效图集-v4.html"
    html_path.write_text(build_html(), encoding="utf-8")

    zip_path = ROOT / "拾光-App-明亮版原型图集-v4.zip"
    with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_DEFLATED) as zf:
        for slug, _, _, src in BOARDS:
            zf.write(board_path(slug, src), f"boards/{archive_name(slug, src)}")
        for extra in ("拾光-App-动效原型-v4.html", "拾光-App-动效图集-v4.html", "README.md"):
            candidate = ROOT / extra
            if candidate.exists():
                zf.write(candidate, extra)

    print(f"Built {html_path.name}: {html_path.stat().st_size:,} bytes")
    print(f"Built {zip_path.name}: {zip_path.stat().st_size:,} bytes")


if __name__ == "__main__":
    main()
