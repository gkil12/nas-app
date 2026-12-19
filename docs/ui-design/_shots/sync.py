import os
from playwright.sync_api import sync_playwright
URL="file:///D:/code/nas_app/docs/ui-design/prototype.html"
EXE=os.path.expanduser("~/AppData/Local/ms-playwright/chromium-1228/chrome-win64/chrome.exe")
fail=[]
def probe(pg):
    return pg.evaluate("""() => {
      const g = el => getComputedStyle(el).backgroundColor;
      return {
        th: document.documentElement.dataset.th,
        hero: g(document.querySelector('.hero')),               // 手机端
        adPage: g(document.querySelector('.adm')),               // 工作台
        adSide: g(document.querySelector('.ad-sidebar')),
        thOn: [...document.querySelectorAll('#thSeg [data-th]')].filter(x=>x.getAttribute('aria-pressed')==='true').map(x=>x.dataset.th),
        admOn: [...document.querySelectorAll('#admTheme [data-th]')].filter(x=>x.getAttribute('aria-pressed')==='true').map(x=>x.dataset.th)
      };
    }""")
with sync_playwright() as p:
    b=p.chromium.launch(executable_path=EXE)
    pg=b.new_page(viewport={"width":1480,"height":1000})
    pg.goto(URL,wait_until="load"); pg.wait_for_timeout(400)
    base=probe(pg)
    if base["th"]!="nature" or base["thOn"]!=["nature"] or base["admOn"]!=["nature"]:
        fail.append(("初始三处不一致", base))
    # 从手机端改
    for th in ["warm","minimal","wedding","nature"]:
        pg.click(f'#thSeg [data-th="{th}"]'); pg.wait_for_timeout(150)
        s=probe(pg)
        if s["th"]!=th: fail.append(("手机端点击后 html 不对",th,s["th"]))
        if s["admOn"]!=[th]: fail.append(("手机端点击后 admin 开关未同步",th,s["admOn"]))
        if s["adPage"]==base["adPage"] and th!="nature": fail.append(("工作台底色没跟着变",th))
    # 从工作台改
    for th in ["minimal","wedding","warm","nature"]:
        pg.click(f'#admTheme [data-th="{th}"]'); pg.wait_for_timeout(150)
        s=probe(pg)
        if s["th"]!=th: fail.append(("admin 点击后 html 不对",th,s["th"]))
        if s["thOn"]!=[th]: fail.append(("admin 点击后手机端开关未同步",th,s["thOn"]))
    # 深色下再验一次
    pg.click('#themeSeg button[data-theme="dark"]'); pg.wait_for_timeout(250)
    pg.click('#thSeg [data-th="warm"]'); pg.wait_for_timeout(200)
    s=probe(pg)
    darkWarm=s
    pg.click('#admTheme [data-th="minimal"]'); pg.wait_for_timeout(200)
    s2=probe(pg)
    if s2["adPage"]==darkWarm["adPage"]: fail.append(("深色下工作台未跟随",darkWarm["adPage"],s2["adPage"]))
    if s2["th"]!="minimal": fail.append(("深色下 html 未跟随",s2["th"]))
    print("FAIL:" , fail if fail else "none")
    print("样例 deep:", darkWarm["adPage"], "->", s2["adPage"], "| hero", darkWarm["hero"])
    b.close()
