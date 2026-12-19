"""四色板 × 明暗：新屏的配色与对比度检查。
   对比度不用"找最近非透明祖先"自动推 —— body 底是渐变，深色下会一路回到
   html 白底给出假警报；这里按"元素实际所在的卡面"取已知底色手算。"""
import os, json
from playwright.sync_api import sync_playwright

URL = "file:///D:/code/nas_app/docs/ui-design/prototype.html"
OUT = "D:/code/nas_app/docs/ui-design/_shots"
EXE = os.path.expanduser("~/AppData/Local/ms-playwright/chromium-1228/chrome-win64/chrome.exe")

# (屏幕, 选择器, 底色来源)；oncard=True 表示底是 --paper 卡面
CHECKS = [
    ("videos",       ".vc .fn",        "paper"),
    ("videos",       ".vc .dt",        "paper"),
    ("music",        ".au-h .a",       "paper"),
    ("music",        ".plst .sub",     "page"),
    ("music",        ".trk.on .n",     "psoft"),
    ("music",        ".trk .a",        "paper"),
    ("files",        ".flr .d",        "paper"),
    ("files",        ".tcnt s",        "paper"),
    ("files",        ".fbar .cnt",     "page"),
    ("file-detail",  ".mtable dt",     "paper"),
    ("file-detail",  ".lr.dgr .n",     "paper"),
    ("file-detail",  ".pvbox .cap",    "tint"),
]

SHOTS = [("nature","light","videos"),("warm","light","music"),("minimal","dark","files"),
         ("nature","dark","music"),("warm","dark","file-detail"),("wedding","light","music")]

JS = """(a) => {
  const sel = a[0], bgKey = a[1];
  const el = document.querySelector('.scr.on ' + sel);
  if (!el) return null;
  const toRgb = (c) => {
    const p = document.createElement('i');
    p.style.color = c; document.body.appendChild(p);
    const v = getComputedStyle(p).color; p.remove();
    const m = v.match(/[\\d.]+/g).map(Number); return [m[0], m[1], m[2], m[3] === undefined ? 1 : m[3]];
  };
  const probe = (c) => {
    const p = document.createElement('i');
    p.style.background = c; document.body.appendChild(p);
    const v = getComputedStyle(p).backgroundColor; p.remove();
    const m = v.match(/[\\d.]+/g);
    if (!m) return [255,255,255,1];
    return [Number(m[0]), Number(m[1]), Number(m[2]), m[3] === undefined ? 1 : Number(m[3])];
  };
  const root = getComputedStyle(document.documentElement);
  const bgName = {paper:'--paper', page:'--page', tint:'--tint',
                  soft:'--soft', psoft:'--primary-soft'}[bgKey];
  let bg = probe(root.getPropertyValue(bgName).trim());
  // 半透明令牌（如深色下的 --primary-soft）先复合到纸面再算亮度
  if (bg[3] < 1) { const base = probe(root.getPropertyValue('--paper').trim());
                   bg = [0,1,2].map(i => Math.round(bg[i]*bg[3] + base[i]*(1-bg[3]))).concat([1]); }
  // 卡面上若压了 primary-soft 之类，用元素自身最近的有色底再叠一层
  const own = getComputedStyle(el).color;
  const fg = toRgb(own);
  // 复合到不透明底
  const comp = (f, b) => [0,1,2].map(i => Math.round(f[i]*f[3] + b[i]*(1-f[3]))).concat([1]);
  const f2 = comp(fg, bg);
  const L = (c) => { const s = c.slice(0,3).map(v => { v/=255; return v<=.03928? v/12.92 : Math.pow((v+.055)/1.055,2.4); });
                     return .2126*s[0]+.7152*s[1]+.0722*s[2]; };
  const l1 = L(f2), l2 = L(bg);
  const r = (Math.max(l1,l2)+.05)/(Math.min(l1,l2)+.05);
  return {sel, fg: own, bg: bgKey, ratio: Math.round(r*100)/100};
}"""

with sync_playwright() as p:
    b = p.chromium.launch(executable_path=EXE, args=["--force-color-profile=srgb"])
    pg = b.new_page(viewport={"width": 1440, "height": 980}, device_scale_factor=2)
    pg.goto(URL, wait_until="load"); pg.wait_for_timeout(600)
    phone = pg.locator(".phone")
    rows, shoti = [], 0
    for th in ["minimal", "nature", "warm", "wedding"]:
        for theme in ["light", "dark"]:
            pg.click(f'#thSeg [data-th="{th}"]')
            pg.click(f'#themeSeg button[data-theme="{theme}"]')
            pg.wait_for_timeout(400)
            for scr, sel, bgk in CHECKS:
                pg.click(f'#screens button[data-go="{scr}"]'); pg.wait_for_timeout(220)
                r = pg.evaluate(JS, [sel, bgk])
                if r: rows.append((th, theme, *r.values()))
    for th, theme, scr in SHOTS:
        pg.click(f'#thSeg [data-th="{th}"]')
        pg.click(f'#themeSeg button[data-theme="{theme}"]')
        pg.wait_for_timeout(360)
        pg.click(f'#screens button[data-go="{scr}"]'); pg.wait_for_timeout(360)
        shoti += 1
        phone.screenshot(path=f"{OUT}/th-{th}-{theme}-{scr}.png")
    pg.click('#themeSeg button[data-theme="light"]')
    pg.click('#thSeg [data-th="nature"]')
    b.close()

bad = [r for r in rows if r[5] < 4.5]
print("检查", len(rows), "项，低于 4.5:1 的", len(bad), "项")
for r in rows:
    th, theme, sel, fg, bgk, ratio = r
    print(("LOW " if ratio < 4.5 else "ok  "), th, theme, sel, round(ratio, 2), "bg=" + str(bgk),
          "fg=" + str(fg))
