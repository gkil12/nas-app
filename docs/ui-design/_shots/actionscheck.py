"""Real-browser acceptance for the file-detail actions (share / move / trash).

Every check runs against a disposable, random-port real NAS created by this
script (server process + SQLite + disk) and the H5 build served on --h5-port.
There is no synthetic API success and no write to any shared NAS: the fixture
uploads its own bytes through the public API.

    python actionscheck.py 5199 --report .workbuddy/artifacts/file-actions-h5.json

Scope: desktop H5 Chromium. App-side (uni.downloadFile / photos album) paths are
covered by unit tests, not by this browser run.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import sys
import time
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import sync_playwright
from video_fixture import RealVideoNas

EXE = os.environ.get("NAS_CHECK_CHROMIUM") or next((p for p in (r"C:\Program Files\Google\Chrome\Application\chrome.exe", r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe") if os.path.exists(p)), os.path.expanduser("~/AppData/Local/ms-playwright/chromium-1228/chrome-win64/chrome.exe"))
ROOT = Path(__file__).resolve().parents[3]

try:
    sys.stdout.reconfigure(encoding="utf-8")
except (AttributeError, ValueError):
    pass

FILES_ROUTE = "/#/pages/nas-files/index"
PDF = b"%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n"
PDF_NAME = "合同.pdf"
PDF_DIR = "/photo/家庭/文档"
PDF_VIRTUAL = PDF_DIR + "/" + PDF_NAME
MOVE_NAME = "待移动.txt"
MOVE_BYTES = "移动验收内容 2026\n".encode("utf-8")
MOVE_DIR = "/photo/家庭/档案"
MOVE_VIRTUAL = MOVE_DIR + "/" + MOVE_NAME
TRASH_NAME = "删除测试.txt"
TRASH_BYTES = "回收站验收内容，恢复后必须逐字节一致\n".encode("utf-8")
TRASH_VIRTUAL = MOVE_DIR + "/" + TRASH_NAME
ARCHIVE = "/photo/家庭/归档"


class ActionNas(RealVideoNas):
    """Owned real NAS + seed files uploaded through the real API."""

    def start(self):
        super().start()
        self.api = self.playwright.request.new_context(
            extra_http_headers={"Authorization": "Bearer " + self.token})
        try:
            self.put(PDF_DIR, PDF_NAME, PDF)
            self.put(MOVE_DIR, MOVE_NAME, MOVE_BYTES)
            self.put(MOVE_DIR, TRASH_NAME, TRASH_BYTES)
            self.mkdir("/photo/家庭", "归档")
            issued = self.api.post(self.url + "/api/v1/tokens",
                                   data={"name": "只读家人", "scope": "read", "userId": "family"})
            if issued.status != 201:
                raise RuntimeError(f"guest token issue failed: {issued.status} {issued.text()}")
            self.guest_token = issued.json()["token"]
        except Exception:
            self.close()
            raise
        return self

    def put(self, parent: str, name: str, data: bytes):
        payload = {"name": name, "size": len(data), "remotePath": parent + "/" + name}
        init = self.api.post(self.url + "/api/v1/uploads/init", data=payload)
        if init.status != 200:
            raise RuntimeError(f"init {parent}/{name}: {init.status} {init.text()}")
        body = init.json()
        chunk = self.api.put(
            f"{self.url}/api/v1/uploads/{body['uploadId']}/chunks/0",
            data=data, headers={"content-type": "application/octet-stream"})
        if chunk.status != 200:
            raise RuntimeError(f"chunk {name}: {chunk.status} {chunk.text()}")
        done = self.api.post(f"{self.url}/api/v1/uploads/{body['uploadId']}/complete",
                             data={"sha256": hashlib.sha256(data).hexdigest()})
        if done.status != 200:
            raise RuntimeError(f"complete {name}: {done.status} {done.text()}")
        return done.json()

    def mkdir(self, parent: str, name: str):
        made = self.api.post(self.url + "/api/v1/fs/mkdir", data={"parent": parent, "name": name})
        if made.status not in (200, 201):
            raise RuntimeError(f"mkdir {parent}/{name}: {made.status} {made.text()}")

    def exists(self, virtual: str) -> bool:
        # fs/stat answers 200 with an `exists` flag even for missing paths, so the
        # status code alone would call every path "present".
        st = self.api.get(self.url + "/api/v1/fs/stat", params={"path": virtual})
        return st.status == 200 and st.json().get("exists") is True

    def disk(self, virtual: str) -> bytes:
        relative = virtual[len("/photo"):].lstrip("/")
        return (self.root / "storage" / Path(relative)).read_bytes()

    def trash(self):
        return self.api.get(self.url + "/api/v1/trash").json()

    def restore(self, identifier: str):
        return self.api.post(self.url + "/api/v1/trash/restore", data={"ids": [identifier]}).json()

    def close(self):
        api = getattr(self, "api", None)
        if api is not None:
            api.dispose()
            self.api = None
        super().close()


SEED = """(cfg) => {
  const now = Date.now();
  for (const key of ['nas.session.v1', 'nas.profile.v1', 'nas.familyConfig.v1']) {
    localStorage.removeItem(key);
  }
  if (cfg.admin) localStorage.setItem('nas.session.v1', JSON.stringify({
    token: cfg.token, expiresAt: now + 36e5, tokenPrefix: 'actions', issuedAt: now
  }));
  localStorage.setItem('nas.profile.v1', JSON.stringify({
    id: 'actions', name: '动作验收', lanUrl: cfg.url, wanUrl: '', token: cfg.token
  }));
}"""


def seed_script(url: str, token: str, admin: bool) -> str:
    payload = json.dumps({"url": url, "token": token, "admin": admin})
    return f"(() => {{ ({SEED})({payload}); }})();"


class Report:
    def __init__(self):
        self.checks = []
        self.started = time.strftime("%Y-%m-%dT%H:%M:%S%z")

    def check(self, case, name, passed, evidence=None):
        passed = bool(passed)
        self.checks.append({"case": case, "name": name, "passed": passed,
                            **({"evidence": evidence} if evidence is not None else {})})
        print(f"  {'✓' if passed else '✗'} {case}: {name}")
        if not passed and evidence is not None:
            print("     " + json.dumps(evidence, ensure_ascii=False)[:1200])
        return passed

    def save(self, target, extra):
        report = {"startedAt": self.started, "finishedAt": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
                  "checks": self.checks,
                  "passed": sum(c["passed"] for c in self.checks),
                  "failed": sum(not c["passed"] for c in self.checks), **extra}
        path = Path(target)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
        print(f"\n通过 {report['passed']} / {len(self.checks)}；报告 {path}")
        return 1 if report["failed"] else 0


class PageState:
    """Per-context traffic + errors, so cases cannot borrow each other's evidence."""

    def __init__(self, page):
        self.requests = []
        self.errors = []
        page.on("request", self.request)
        page.on("pageerror", lambda e: self.errors.append(str(e)))

    def request(self, request):
        if "/api/v1/" in request.url:
            self.requests.append({"method": request.method, "url": request.url})

    def calls(self, method, path):
        return [r for r in self.requests
                if r["method"] == method and urlsplit(r["url"]).path == path]

    def reset(self):
        self.requests.clear()
        self.errors.clear()


def open_files(page, base):
    # A hash-only goto does not reload the document, so the SPA would keep the
    # previous directory. Force a real document load to start from the root.
    page.goto("about:blank")
    page.goto(base + FILES_ROUTE)
    page.wait_for_selector(".flr", timeout=15000)


def enter(page, *names):
    for name in names:
        page.locator(".flr", has_text=name).first.click()
        page.wait_for_timeout(250)


def open_detail(page, name):
    page.locator(".flr", has_text=name).first.click()
    page.wait_for_selector(".det", timeout=8000)
    return page.locator(".det").first


def text_of(page, selector):
    locator = page.locator(selector)
    return " ".join(locator.first.inner_text().split()) if locator.count() else ""


def last_text(page, selector):
    locator = page.locator(selector)
    return " ".join(locator.last.inner_text().split()) if locator.count() else ""


def action_labels(page):
    return [" ".join(t.split()) for t in page.locator(".det .file-tool").all_inner_texts()]


def move_dirs(page):
    return [" ".join(t.split()) for t in page.locator(".move-dir").all_inner_texts()]


def wait_move_dir(page, name):
    for _ in range(60):
        if page.locator(".move-dir", has_text=name).count():
            return True
        page.wait_for_timeout(150)
    return False


def move_nav(page, label):
    page.locator(".move-nav").get_by_text(label, exact=True).first.click()
    page.wait_for_timeout(200)


def move_messages(page):
    return " ".join(" ".join(t.split()) for t in page.locator(".move-message").all_inner_texts())


def move_button(page):
    return page.locator(".move-panel .act").first


def wait_move_enabled(page, tries=60):
    for _ in range(tries):
        button = move_button(page)
        if button.count() and button.get_attribute("aria-disabled") == "false":
            return True
        page.wait_for_timeout(100)
    return False


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("h5_port", nargs="?", type=int, default=5199)
    parser.add_argument("--report", default=".workbuddy/artifacts/file-actions-h5.json")
    args = parser.parse_args()
    base = f"http://127.0.0.1:{args.h5_port}"
    report = Report()
    extra = {"h5": base, "fixture": None}

    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=EXE, headless=True,
                                            args=["--autoplay-policy=no-user-gesture-required"])
        nas = ActionNas(playwright, browser, seconds=1)
        try:
            nas.start()
            extra["fixture"] = {key: value for key, value in nas.evidence().items() if key != "url"}
            try:
                run_cases(browser, nas, base, report)
            except Exception:
                report.save(args.report, {**extra, "partial": True})
                raise
        finally:
            nas.close()
            extra["cleanup"] = nas.cleanup
            browser.close()
    return report.save(args.report, extra)


def run_cases(browser, nas, base, report):
    context = browser.new_context(viewport={"width": 430, "height": 932},
                                  permissions=["clipboard-read", "clipboard-write"])
    context.add_init_script(script=seed_script(nas.url, nas.token, True))
    page = context.new_page()
    state = PageState(page)

    # ── 1. 详情动作入口 ──
    open_files(page, base)
    enter(page, "家庭", "文档")
    open_detail(page, PDF_NAME)
    labels = action_labels(page)
    report.check("admin-entry", "管理员详情出现分享、移动、回收站",
                 all(any(word in label for label in labels) for word in ("分享链接", "移动文件", "移入回收站")),
                 labels)
    report.check("admin-entry", "文档详情只有一颗主色按钮",
                 page.locator(".det .act:not(.act-quiet)").count() == 1,
                 page.locator(".det .act:not(.act-quiet)").count())
    report.check("admin-entry", "操作权限行如实说明可写",
                 "可移动和回收" in text_of(page, ".det .dr:has-text('操作') .v"),
                 text_of(page, ".det .dr:has-text('操作') .v"))
    report.check("admin-entry", "详情按钮可用且没有禁用态",
                 page.locator(".det .file-tool.disabled").count() == 0)
    # 「在系统打开」是 App 端专有出口（PDF/压缩包在手机上没有相册可放）。
    # H5 上它必须不出现：浏览器自己就能下载，多一颗按钮只会让人选错。
    # 注意主按钮是 `.act`，不在 `.file-tool` 那一排里 —— 用 labels 查它只会空手而归。
    primaries = [" ".join(t.split()) for t in page.locator(".det .act").all_inner_texts()]
    report.check("admin-entry", "H5 上不出现「在系统打开」",
                 not any("在系统打开" in label for label in primaries), primaries)
    report.check("admin-entry", "文档在 H5 仍然可保存",
                 any("保存到手机" in label for label in primaries), primaries)

    # ── 2. 分享链接：真实签名 URL、真实剪贴板、匿名下载 ──
    state.reset()
    page.locator(".file-tool", has_text="分享链接").first.click()
    page.wait_for_selector(".share-url", timeout=10000)
    url = text_of(page, ".share-url")
    parsed = urlsplit(url)
    query = parse_qs(parsed.query)
    ticket_calls = state.calls("GET", "/api/v1/media/ticket")
    report.check("share", "点分享只签一次短期链接", len(ticket_calls) == 1, len(ticket_calls))
    report.check("share", "分享地址指向 media/open 且带签名参数",
                 parsed.path == "/api/v1/media/open" and bool(query.get("t")) and bool(query.get("s")),
                 {"path": parsed.path, "keys": sorted(query)})
    report.check("share", "分享地址含下载语义 dl=1", query.get("dl") == ["1"], query.get("dl"))
    report.check("share", "分享地址不含长期令牌",
                 nas.token not in url and "authorization" not in url.lower())
    report.check("share", "分享框写明到期时间与有效期",
                 "到期" in text_of(page, ".share-heading") and "5 分钟" in text_of(page, ".share-box"),
                 text_of(page, ".share-heading"))

    anonymous = nas.playwright.request.new_context()
    response = anonymous.get(url, timeout=15000)
    body = response.body()
    disposition = response.headers.get("content-disposition")
    anonymous.dispose()
    report.check("share", "未登录匿名也能按签名下载且字节一致",
                 response.status == 200 and body == PDF, {"status": response.status, "bytes": len(body)})
    report.check("share", "匿名下载被标记为附件而不是导航页面",
                 "attachment" in (disposition or ""), disposition)

    page.locator(".file-tool", has_text="复制链接").first.click()
    page.wait_for_timeout(300)
    copied = page.evaluate("() => navigator.clipboard.readText()")
    report.check("share", "复制链接写入剪贴板且原样为签名地址", copied == url, len(copied or ""))
    report.check("share", "复制成功有可见反馈", "已复制" in text_of(page, ".save-note"),
                 text_of(page, ".save-note"))

    # ── 3. 迟到的签名响应不能写进已关闭的详情 ──
    page.locator(".det .close").first.click()
    page.wait_for_timeout(250)
    slow = []

    def delay_ticket(route):
        slow.append(route.request.url)
        time.sleep(0.9)
        route.continue_()

    page.route("**/api/v1/media/ticket*", delay_ticket)
    open_detail(page, PDF_NAME)
    page.locator(".file-tool", has_text="分享链接").first.click()
    page.wait_for_timeout(150)
    page.locator(".det .close").first.click()
    page.wait_for_timeout(1500)
    report.check("share-race", "确实制造了一次慢签名请求", len(slow) == 1, len(slow))
    report.check("share-race", "关闭详情后迟到的链接不显示", page.locator(".share-box").count() == 0)
    report.check("share-race", "生成中的状态不残留",
                 page.locator(".det").count() == 0 and page.locator(".file-tool", has_text="正在生成").count() == 0)
    page.unroute("**/api/v1/media/ticket*", delay_ticket)

    open_detail(page, PDF_NAME)
    labels = action_labels(page)
    report.check("share-race", "重开详情时分享入口恢复为初始态",
                 "分享链接" in labels and page.locator(".share-box").count() == 0, labels)
    page.locator(".det .close").first.click()
    page.wait_for_timeout(200)
    report.check("share-race", "迟到响应期间没有页面异常", not state.errors, state.errors[-3:])

    # ── 4. 移动：同目录禁用、目录选择、同名冲突、真实落盘 ──
    open_files(page, base)
    enter(page, "家庭", "档案")
    open_detail(page, MOVE_NAME)
    page.locator(".file-tool", has_text="移动文件").first.click()
    page.wait_for_selector(".move-panel", timeout=8000)
    report.check("move", "目录选择打开时详情浮层不再叠在上面",
                 page.locator(".det:not(.move-panel)").count() == 0)
    page.wait_for_selector(".move-dirs, .move-error", timeout=8000)
    report.check("move", "同目录时移动按钮禁用并说明原因",
                 "已在当前目录" in move_messages(page)
                 and page.locator(".move-panel .act").first.get_attribute("aria-disabled") == "true",
                 {"text": move_messages(page), "aria": page.locator(".move-panel .act").first.get_attribute("aria-disabled")})
    move_nav(page, "根目录")
    reached = wait_move_dir(page, "家庭")
    report.check("move", "根目录能看到同级目录并可进入", reached, move_dirs(page))
    if reached:
        page.locator(".move-dir", has_text="家庭").first.click()
        if wait_move_dir(page, "归档"):
            page.locator(".move-dir", has_text="归档").first.click()
    for _ in range(40):
        if text_of(page, ".move-path") == ARCHIVE:
            break
        page.wait_for_timeout(150)
    report.check("move", "可逐级进入目标目录并显示当前路径",
                 text_of(page, ".move-path") == ARCHIVE, text_of(page, ".move-path"))
    enabled = wait_move_enabled(page)
    report.check("move", "换到可写目标目录后移动按钮恢复可用", enabled,
                 {"aria": page.locator(".move-panel .act").first.get_attribute("aria-disabled"),
                  "text": move_messages(page)})

    conflict = ARCHIVE + "/" + MOVE_NAME
    nas.put(ARCHIVE, MOVE_NAME, b"conflict")
    page.locator(".move-panel .act").first.click()
    for _ in range(60):
        if any(word in move_messages(page) for word in ("同名", "ALREADY_EXISTS", "已存在")):
            break
        page.wait_for_timeout(100)
    conflict_text = move_messages(page)
    report.check("move", "目标同名时服务端拒绝并显示原因",
                 any(word in conflict_text for word in ("同名", "ALREADY_EXISTS", "已存在")), conflict_text)
    report.check("move", "冲突失败后源文件与磁盘内容都未变",
                 nas.exists(MOVE_VIRTUAL) and nas.disk(MOVE_VIRTUAL) == MOVE_BYTES)
    report.check("move", "冲突失败后仍留在目录选择里可以换目标",
                 page.locator(".move-panel").count() == 1)

    # 删掉服务端冲突后重新列目录，冲突状态应随之消失（用户可原地重试）。
    nas.api.delete(nas.url + "/api/v1/files", params={"path": conflict})
    move_nav(page, "根目录")
    wait_move_dir(page, "家庭")
    page.locator(".move-dir", has_text="家庭").first.click()
    wait_move_dir(page, "归档")
    page.locator(".move-dir", has_text="归档").first.click()
    for _ in range(60):
        if text_of(page, ".move-path") == ARCHIVE:
            break
        page.wait_for_timeout(100)
    report.check("move", "重新列目录后冲突提示与禁用一起消失", wait_move_enabled(page),
                 {"text": move_messages(page),
                  "aria": page.locator(".move-panel .act").first.get_attribute("aria-disabled")})
    page.locator(".move-panel .act").first.click()
    page.wait_for_selector(".det", state="detached", timeout=10000)
    report.check("move", "成功移动后详情自动关闭", page.locator(".det").count() == 0)
    report.check("move", "源位置已消失、目标位置字节一致",
                 not nas.exists(MOVE_VIRTUAL) and nas.disk(conflict) == MOVE_BYTES,
                 {"source": nas.exists(MOVE_VIRTUAL), "target": nas.exists(conflict)})
    remaining = page.locator(".flr").all_inner_texts()
    report.check("move", "源目录列表已刷新且不再包含被移动文件",
                 bool(remaining) and not any(MOVE_NAME in row for row in remaining), len(remaining))

    # ── 5. 回收站：先取消、再确认、随后恢复 ──
    open_files(page, base)
    enter(page, "家庭", "档案")
    open_detail(page, TRASH_NAME)
    state.reset()
    page.locator(".file-tool", has_text="移入回收站").first.click()
    page.wait_for_selector(".uni-modal__btn_primary", timeout=8000)
    modal_text = text_of(page, ".uni-modal__bd")
    report.check("trash", "删除前弹确认框并说明可恢复",
                 TRASH_NAME in modal_text and "回收站" in modal_text, modal_text)
    page.locator(".uni-modal__btn_default").click()
    page.wait_for_timeout(500)
    report.check("trash", "取消后没有发出任何删除请求", not state.calls("DELETE", "/api/v1/files"),
                 len(state.calls("DELETE", "/api/v1/files")))
    report.check("trash", "取消后文件仍在且详情还开着",
                 nas.exists(TRASH_VIRTUAL) and page.locator(".det").count() == 1)

    page.locator(".file-tool", has_text="移入回收站").first.click()
    page.wait_for_selector(".uni-modal__btn_primary", timeout=8000)
    page.locator(".uni-modal__btn_primary").click()
    page.wait_for_timeout(1200)
    deletes = state.calls("DELETE", "/api/v1/files")
    trash_list = nas.trash()
    item = next((row for row in trash_list["items"] if row["path"] == TRASH_VIRTUAL), None)
    report.check("trash", "确认真实发出一次删除并进入回收站",
                 len(deletes) == 1 and item is not None, {"deletes": len(deletes), "item": bool(item)})
    report.check("trash", "删除后源位置不再可见", not nas.exists(TRASH_VIRTUAL))
    report.check("trash", "删除后详情关闭且列表已刷新",
                 page.locator(".det").count() == 0 and not page.locator(".flr", has_text=TRASH_NAME).count())

    restored = nas.restore(item["id"]) if item else {}
    report.check("trash", "从回收站恢复成功并逐字节一致",
                 bool(restored.get("ok")) and nas.disk(TRASH_VIRTUAL) == TRASH_BYTES, restored)
    page.reload()
    page.wait_for_selector(".flr", timeout=12000)
    enter(page, "家庭", "档案")
    report.check("trash", "刷新后列表重新显示已恢复文件",
                 page.locator(".flr", has_text=TRASH_NAME).count() == 1)

    # ── 6. 只读家人：写动作隐藏，分享仍可用 ──
    guest_context = browser.new_context(viewport={"width": 430, "height": 932})
    guest_context.add_init_script(script=seed_script(nas.url, nas.guest_token, False))
    guest_page = guest_context.new_page()
    guest_state = PageState(guest_page)
    open_files(guest_page, base)
    enter(guest_page, "家庭", "文档")
    open_detail(guest_page, PDF_NAME)
    guest_labels = action_labels(guest_page)
    report.check("guest", "只读家人看不到移动与回收站",
                 not any(word in label for label in guest_labels for word in ("移动文件", "移入回收站")),
                 guest_labels)
    report.check("guest", "只读家人仍能生成分享链接", "分享链接" in guest_labels, guest_labels)
    report.check("guest", "权限行说明仅查看与下载",
                 "仅查看与下载" in text_of(guest_page, ".det .dr:has-text('操作') .v"),
                 text_of(guest_page, ".det .dr:has-text('操作') .v"))
    guest_state.reset()
    guest_page.locator(".file-tool", has_text="分享链接").first.click()
    guest_page.wait_for_selector(".share-url", timeout=10000)
    guest_url = text_of(guest_page, ".share-url")
    anonymous = nas.playwright.request.new_context()
    guest_bytes = anonymous.get(guest_url, timeout=15000).body()
    anonymous.dispose()
    report.check("guest", "家人分享链接可被匿名下载且字节一致", guest_bytes == PDF, len(guest_bytes))
    report.check("guest", "家人会话没有产生任何写请求",
                 not [r for r in guest_state.requests if r["method"] in ("POST", "DELETE", "PUT", "PATCH")
                      and urlsplit(r["url"]).path not in ("/api/v1/ping",)],
                 [r["method"] + " " + urlsplit(r["url"]).path for r in guest_state.requests][-6:])
    guest_context.close()

    # ── 7. 窄屏与常见手机宽度不横向溢出 ──
    for width, height in ((430, 932), (375, 812)):
        page.set_viewport_size({"width": width, "height": height})
        open_files(page, base)
        enter(page, "家庭", "文档")
        open_detail(page, PDF_NAME)
        overflow_list = page.evaluate("() => document.documentElement.scrollWidth - document.documentElement.clientWidth")
        page.locator(".file-tool", has_text="分享链接").first.click()
        page.wait_for_selector(".share-url", timeout=10000)
        overflow_detail = page.evaluate("() => document.documentElement.scrollWidth - document.documentElement.clientWidth")
        report.check("layout", f"{width}px 列表与详情无横向溢出",
                     overflow_list <= 0 and overflow_detail <= 0,
                     {"list": overflow_list, "detail": overflow_detail})
        page.locator(".det .close").first.click()
        page.wait_for_timeout(200)

    context.close()


if __name__ == "__main__":
    sys.exit(main())
