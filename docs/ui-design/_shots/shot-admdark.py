import os
from playwright.sync_api import sync_playwright
URL="file:///D:/code/nas_app/docs/ui-design/prototype.html"
OUT="D:/code/nas_app/docs/ui-design/_shots"
EXE=os.path.expanduser("~/AppData/Local/ms-playwright/chromium-1228/chrome-win64/chrome.exe")
with sync_playwright() as p:
    b=p.chromium.launch(executable_path=EXE,args=["--force-color-profile=srgb"])
    pg=b.new_page(viewport={"width":1480,"height":1000},device_scale_factor=1.5)
    errs=[]
    pg.on("console", lambda m: errs.append(m.text) if m.type=="error" else None)
    pg.on("pageerror", lambda e: errs.append(str(e)))
    pg.goto(URL,wait_until="load"); pg.wait_for_timeout(500)
    pg.click('#themeSeg button[data-theme="dark"]'); pg.wait_for_timeout(450)
    pg.locator(".admin-wrap").scroll_into_view_if_needed(); pg.wait_for_timeout(400)
    pg.locator(".adm").screenshot(path=f"{OUT}/adm-dark.png")
    pg.locator(".admin-wrap").screenshot(path=f"{OUT}/adm-wrap-dark.png")
    print("errors:", errs)
    b.close()
