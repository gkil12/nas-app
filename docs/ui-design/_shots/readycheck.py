"""Verify H5 cold startup with real NAS responses and isolated browser contexts.

Run after the final build:h5 (does not replace either existing service):
    python readycheck.py 5199 http://127.0.0.1:59766 test-token-do-not-reuse

Checks five administrator tabs and seven secondary deep links on cold navigation
and reload. Delays real /dirs responses beyond the 12 second startup gate to check
recovery and page-leave cancellation. Includes real missing-profile, bad-token and
offline controls. A separate, disposable real NAS supplies non-default family
configuration and a genuine read-only member token for family/content checks.

The shared NAS is read-only. Browser routes may delay a real response or abort a
network request, but never invent response bodies. Fixture setup writes only to a
new temporary NAS owned by this process; browser acceptance uses GET only.
"""

import argparse
import asyncio
import copy
import json
import math
import os
import re
import secrets
import shutil
import socket
import sys
import tempfile
import time
from pathlib import Path
from urllib.parse import parse_qs, urlparse

from playwright.async_api import async_playwright

try:
    sys.stdout.reconfigure(encoding="utf-8")
except (AttributeError, ValueError):
    pass

OUT = Path(__file__).resolve().parent
CHROME = os.environ.get("NAS_CHECK_CHROMIUM") or next(
    (p for p in (
        r"C:\Program Files\Google\Chrome\Application\chrome.exe",
        r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    ) if os.path.exists(p)),
    os.path.expanduser("~/AppData/Local/ms-playwright/chromium-1228/chrome-win64/chrome.exe"),
)
API = "/api/v1/"
DIRS = API + "dirs"
PING = API + "ping"
STATS = API + "stats"
PHOTOS = API + "photos/status"
FILES = API + "fs/list"
COLLECTIONS = API + "guest-inbox/admin/collections"
STORAGE = API + "guest-inbox/admin/storage"
SETTINGS = API + "settings"
TRASH = API + "trash"
FAMILY_CONFIG = API + "family/config"
FAMILY_INFO = API + "family/info"
ADMIN_STATUS = API + "admin/status"
SEARCH = API + "search"
TREND = API + "stats/trend"
TOKENS = API + "tokens"
DEVICES = API + "devices"
USERS = API + "users"
DUPLICATES = API + "duplicates"
MEMBER_DIRS = API + "users/family/dirs"
STARTUP_PATHS = [PING, DIRS, FAMILY_CONFIG, FAMILY_INFO, ADMIN_STATUS]
BAD_TEXTS = [
    "请先连接 NAS", "请先在「我的」中切换管理员", "前往「我的」切换管理员",
    "还没有连上 NAS", "还没有连上NAS", "需要管理员",
]
SOURCE_META = [
    ("album", "相机胶卷", "照片"), ("screenshot", "截图", "截图"),
    ("wechatPhoto", "微信照片", "微信/照片"), ("wechatFile", "微信文件", "微信/文件"),
    ("qqPhoto", "QQ 照片", "QQ/照片"), ("qqFile", "QQ 文件", "QQ/文件"),
]
SOURCE_DEFAULTS = {key: key in ("album", "screenshot") for key, _, _ in SOURCE_META}
LAYOUT = {"date": "按日期", "album": "按相册名", "flat": "平铺"}
INVALID_TOKEN = "readycheck-intentionally-invalid-token"
REPORT = OUT.parents[2] / ".workbuddy" / "artifacts" / "readycheck-final.json"
CONFLICT = {"keep-both": "保留两份", "overwrite": "覆盖旧文件", "skip": "跳过不传"}
DEDUP = {"content": "只留一份", "link": "硬链接保留", "off": "不去重"}

# add_init_script executes a script string, not a function value. Both scripts
# are IIFEs. Observe Document itself because documentElement may not exist yet.
# Inspect added/removed text as well as the current body, so an error inserted
# and removed within the same mutation batch is still recorded. No throttling.
WATCH = """(() => {
  const words = __WORDS__;
  const state = window.__readyCheck = {
    version: 3, installed: true, scans: 0, hits: {}, firstAt: {}, samples: [],
    contentEvents: [], contentFirstAt: null, contentLoadedAt: null
  };
  const began = performance.now();
  const record = (text) => {
    for (const word of words) {
      if (!text || !text.includes(word)) continue;
      state.hits[word] = (state.hits[word] || 0) + 1;
      if (!(word in state.firstAt)) state.firstAt[word] = performance.now() - began;
      if (state.samples.length < 20) state.samples.push({word, ms: performance.now() - began});
    }
  };
  const nodeText = (node) => {
    const parent = node.nodeType === 1 ? node : node.parentElement;
    if (parent && parent.closest('script, style, noscript')) return '';
    return node.textContent || '';
  };
  const scan = (records = []) => {
    state.scans++;
    const body = document.body ? document.body.innerText : '';
    record(body);
    if (location.hash.includes('/pages/content/index')) {
      // v4 content page: sources and backup entries render only after the family config arrives.
      const noteShown = body.includes('网页版没有这个能力') || body.includes('网页版读不到手机上微信/QQ');
      const ready = body.includes('已备份的内容') || body.includes('还没有可以备份的内容');
      const loaded = ready || noteShown;
      const signature = [ready, loaded, ...[...document.querySelectorAll('.seg .item')]
        .map(e => e.textContent.trim())].join('|');
      if (ready && state.contentFirstAt === null) state.contentFirstAt = performance.now();
      if (loaded && state.contentLoadedAt === null) state.contentLoadedAt = performance.now();
      if (state.contentEvents.length < 30 && state.contentEvents.at(-1)?.signature !== signature) {
        state.contentEvents.push({atMs: performance.now(), signature, ready, loaded});
      }
    }
    for (const change of records) {
      if (change.type === 'characterData') {
        record(nodeText(change.target));
        const parent = change.target.parentElement;
        if (!parent || !parent.closest('script, style, noscript')) record(change.oldValue || '');
      }
      for (const node of change.addedNodes || []) record(nodeText(node));
      for (const node of change.removedNodes || []) record(nodeText(node));
    }
  };
  const observer = new MutationObserver(scan);
  observer.observe(document, {
    subtree: true, childList: true, characterData: true, characterDataOldValue: true
  });
  document.addEventListener('DOMContentLoaded', () => scan(), {once: true});
  scan();
})();""".replace("__WORDS__", json.dumps(BAD_TEXTS, ensure_ascii=False))

SEED = """(() => {
  const cfg = __CFG__;
  const now = Date.now();
  for (const key of ['nas.session.v1', 'nas.profile.v1', 'nas.familyConfig.v1']) {
    localStorage.removeItem(key);
  }
  if (cfg.admin) localStorage.setItem('nas.session.v1', JSON.stringify({
    token: cfg.token, expiresAt: now + 3600000, tokenPrefix: 'acceptance', issuedAt: now
  }));
  if (cfg.profile) localStorage.setItem('nas.profile.v1', JSON.stringify({
    id: 'ready-check', name: '启动验收', lanUrl: cfg.url, wanUrl: '', token: cfg.token
  }));
  window.__readySeed = {admin: cfg.admin, profile: cfg.profile, familyCache: false};
})();"""


class Results:
    def __init__(self, args):
        self.args = args
        self.report = {
            "startedAt": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
            "h5": f"http://127.0.0.1:{args.port}/",
            "nas": args.nas_url,
            "delayMs": args.delay_ms,
            "timeoutText": args.timeout_text,
            "checks": [],
            "cases": [],
        }

    def check(self, case, name, passed, evidence=None):
        item = {"case": case, "name": name, "passed": bool(passed)}
        if evidence is not None:
            item["evidence"] = evidence
        self.report["checks"].append(item)
        print(f"  {'✓' if passed else '✗'} {case}: {name}")
        if not passed and evidence is not None:
            print("     " + json.dumps(evidence, ensure_ascii=False))
        return bool(passed)

    def save(self):
        checks = self.report["checks"]
        self.report["finishedAt"] = time.strftime("%Y-%m-%dT%H:%M:%S%z")
        self.report["passed"] = sum(c["passed"] for c in checks)
        self.report["failed"] = sum(not c["passed"] for c in checks)
        target = Path(self.args.report)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(json.dumps(self.report, ensure_ascii=False, indent=2), encoding="utf-8")
        print(f"\n通过 {self.report['passed']} / {len(checks)}；报告 {target}")
        return 1 if self.report["failed"] else 0


class Traffic:
    """Capture only browser page traffic; preflight request-context reads do not count."""

    def __init__(self, page):
        self.stage = "initial"
        self.origin = time.monotonic()
        self.entries = []
        self.by_request = {}
        self.tasks = set()
        self.errors = []
        page.on("request", self.request)
        page.on("response", self.response)
        page.on("requestfailed", self.failed)
        page.on("pageerror", lambda error: self.errors.append(str(error)))

    def ms(self):
        return round((time.monotonic() - self.origin) * 1000)

    def request(self, request):
        url = urlparse(request.url)
        if not url.path.startswith(API) or request.method == "OPTIONS":
            return
        row = {
            "stage": self.stage, "path": url.path, "query": url.query,
            "method": request.method, "requestedAtMs": self.ms(),
            "browserStartedAt": request.timing.get("startTime"),
            "hasAuthorization": bool(request.headers.get("authorization")),
        }
        self.entries.append(row)
        self.by_request[request] = row

    def failed(self, request):
        row = self.by_request.get(request)
        if row is not None:
            row["failure"] = request.failure

    def response(self, response):
        row = self.by_request.get(response.request)
        if row is None:
            return
        row["status"] = response.status
        row["respondedAtMs"] = self.ms()
        task = asyncio.create_task(self.read_body(response, row))
        self.tasks.add(task)
        task.add_done_callback(self.tasks.discard)

    async def read_body(self, response, row):
        try:
            row["body"] = await response.json()
        except Exception as error:
            row["jsonError"] = str(error)
        row["complete"] = True

    def matching(self, stage, path):
        return [r for r in self.entries if r["stage"] == stage and r["path"] == path]

    def success(self, stage, path):
        rows = self.matching(stage, path)
        return next((r for r in reversed(rows)
                     if r.get("complete") and r.get("status") == 200 and "body" in r), None)

    def complete(self, stage, path):
        return next((r for r in reversed(self.matching(stage, path))
                     if r.get("complete") and "body" in r), None)

    async def wait(self, stage, paths, timeout_ms=10000, allow_root_only=False):
        until = time.monotonic() + timeout_ms / 1000
        while time.monotonic() < until:
            rows = [self.complete(stage, path) for path in paths]
            if all(row and (row.get("status") == 200 or (
                allow_root_only and row["path"] in (TOKENS, USERS, DEVICES)
                and row.get("status") == 403 and row["body"].get("code") == "ROOT_ONLY"
            )) for row in rows):
                return True
            await asyncio.sleep(0.025)
        return False

    def summary(self):
        return [{key: value for key, value in row.items() if key != "body"}
                for row in self.entries]


def format_bytes(value):
    if not isinstance(value, (int, float)) or not math.isfinite(value) or value < 0:
        return "—"
    if value < 1024:
        return f"{math.floor(value + 0.5)} B"
    units = ["B", "KB", "MB", "GB", "TB", "PB"]
    index = 0
    while value >= 1024 and index < len(units) - 1:
        value /= 1024
        index += 1
    digits = 0 if value >= 100 else 1
    return f"{value:.{digits}f} {units[index]}"


async def make_page(browser, args, *, admin=True, profile=True, token=None):
    context = await browser.new_context(viewport={"width": 390, "height": 844})
    context.set_default_timeout(8000)
    config = json.dumps({"url": args.nas_url, "token": args.token if token is None else token,
                         "admin": admin, "profile": profile}, ensure_ascii=False)
    await context.add_init_script(script=SEED.replace("__CFG__", config))
    await context.add_init_script(script=WATCH)
    page = await context.new_page()
    traffic = Traffic(page)

    async def readonly(route):
        if route.request.method not in ("GET", "HEAD", "OPTIONS"):
            traffic.errors.append("Blocked unexpected write: " + route.request.method + " " + route.request.url)
            await route.abort("blockedbyclient")
        else:
            await route.continue_()

    await context.route("**/api/v1/**", readonly)
    return context, page, traffic


async def close_page(context, traffic):
    await context.close()
    if traffic.tasks:
        await asyncio.gather(*list(traffic.tasks), return_exceptions=True)


async def observer_check(page, results, case, expect_offline=False):
    state = await page.evaluate("() => window.__readyCheck || null")
    valid = bool(state and state.get("version") == 3 and state.get("installed")
                 and state.get("scans", 0) > 0)
    results.check(case, "错误观察器已执行，缺失记录不会算通过", valid, state)
    if valid:
        hits = sum(state["hits"].get(word, 0) for word in BAD_TEXTS)
        results.check(case, "离线错误被观察器捕获" if expect_offline else "全程没有误报未连接或未登录",
                      hits > 0 if expect_offline else hits == 0, state)
    return state


async def expand_section(page, heading):
    if heading == "备份偏好":
        # v4: 备份偏好 is an .entry toggle (not a .sect with .more).
        await page.locator(".entry").filter(has_text="备份偏好").first.click()
        return
    section = page.locator(".sect").filter(has_text=re.compile(r"^\s*" + re.escape(heading)))
    await section.locator(".more").first.click()


async def verify_dom(page, key, bodies):
    """Return actual DOM and expected values, with a strict pass flag."""
    if key == "dashboard":
        stats = bodies[STATS]
        expected = f"{int(stats['files']):,}"
        await page.wait_for_function(
            "want => document.querySelector('.dash-stat .dash-number')?.textContent.trim() === want",
            arg=expected,
        )
        actual = await page.locator(".dash-stat .dash-number").first.inner_text()
        note = await page.locator(".dash-stat .dash-note").first.inner_text()
        return {"pass": actual.strip() == expected and note.strip() == format_bytes(stats["bytes"]),
                "files": actual, "expectedFiles": expected, "bytes": note,
                "expectedBytes": format_bytes(stats["bytes"])}
    if key == "media":
        configured = bodies[PHOTOS].get("configured")
        mode = bodies[PHOTOS].get("mode")
        if configured is False:
            title = page.locator(".nas-gallery-page .state-title")
            await title.filter(has_text="照片库还未启用").wait_for()
            actual = await title.inner_text()
            return {"pass": actual.strip() == "照片库还未启用", "configured": configured, "stateTitle": actual}
        # Default NAS build runs the built-in native photo library (no PiGallery2 needed).
        # The page renders real /photos/dir data; assert the rendered structure agrees with
        # the API contract (every album comes from a folder the API returned, counts are
        # positive and labelled) instead of hard-coding fixture counts, which change as
        # uploads are added to the shared seed.
        await page.locator(".nas-gallery-page .ttl").filter(has_text="云相册").wait_for()
        await page.wait_for_function("() => document.querySelectorAll('.folder-row').length > 0")
        folders = [x.strip() for x in await page.locator(".folder-row .folder-name").all_text_contents()]
        await page.wait_for_function("() => document.querySelectorAll('.al .album-label .nm').length > 0")
        albums = [x.strip() for x in await page.locator(".al .album-label .nm").all_text_contents()]
        counts = [x.strip() for x in await page.locator(".al .album-label .cnt").all_text_contents()]
        parsed_counts = []
        for value in counts:
            match = re.fullmatch(r"(\d+) 张", value)
            parsed_counts.append(int(match.group(1)) if match else None)
        disabled_text = await page.locator(".nas-gallery-page .state-title").all_text_contents()
        return {"pass": configured is True and mode in ("native", "engine") and len(folders) > 0
                and len(albums) > 0 and len(counts) == len(albums)
                and all(name in folders for name in albums)
                and all(count is not None and count > 0 for count in parsed_counts)
                and not any("照片库还未启用" in t for t in disabled_text),
                "configured": configured, "mode": mode, "title": "云相册",
                "folders": folders, "albums": albums, "albumCounts": counts, "parsedCounts": parsed_counts}
    if key == "files":
        entries = bodies[FILES].get("entries", [])
        expected = sorted(e["name"] for e in entries)
        # Seed root is a short directory. Do not silently accept pagination or empty data.
        if not expected or len(expected) > 80 or "家庭" not in expected:
            return {"pass": False, "reason": "seed root must include 家庭 and fit in one page", "entries": expected}
        await page.wait_for_function(
            "want => document.querySelectorAll('.set .flr').length === want", arg=len(expected)
        )
        actual = sorted(await page.locator(".set .flr .m .n").all_text_contents())
        return {"pass": actual == expected, "path": bodies[FILES].get("path"),
                "names": actual, "expected": expected}
    if key == "inbox":
        collections = bodies[COLLECTIONS]["collections"]
        storage = bodies[STORAGE]
        expected_titles = sorted(item["title"] for item in collections)
        expected_free = (format_bytes(storage["storage"]["freeBytes"])
                         if storage["storage"]["available"] else "暂不可用")
        await page.wait_for_function(
            "want => document.querySelector('.summary-top .summary-value')?.textContent.trim() === want",
            arg=expected_free,
        )
        titles = sorted(await page.locator(".invite-title").all_text_contents())
        count = (await page.locator(".summary-count .summary-value").inner_text()).strip()
        foot = (await page.locator(".summary-foot").inner_text()).strip()
        expected_total = format_bytes(storage["summary"]["totalBytes"])
        expected_uploads = str(storage["summary"]["uploadingCount"])
        empty = True
        if not collections:
            await page.locator(".empty-title").filter(has_text="还没有收件邀请").wait_for()
            empty = (await page.locator(".empty-title").inner_text()).strip() == "还没有收件邀请"
        return {"pass": titles == expected_titles and count == str(len(collections))
                and expected_total in foot and f"{expected_uploads} 个上传中" in foot
                and empty and await page.locator(".login-card").count() == 0,
                "titles": titles, "expectedTitles": expected_titles, "count": count,
                "availableSpace": expected_free, "footer": foot,
                "expectedTotal": expected_total, "expectedUploading": expected_uploads}
    if key == "me":
        settings = bodies[SETTINGS]
        trash = bodies[TRASH]
        await expand_section(page, "备份偏好")
        await expand_section(page, "高级设置")
        selected = await page.evaluate("""() => {
          const find = (name) => {
            const head = [...document.querySelectorAll('.sect')].find(e => e.textContent.trim() === name);
            return head?.nextElementSibling?.querySelector('.chip.on')?.textContent.trim() || null;
          };
          return {conflict: find('同名文件怎么办'), dedup: find('重复内容怎么办')};
        }""")
        expected_conflict = CONFLICT[settings["conflictPolicy"]]
        expected_dedup = DEDUP[settings.get("dedupMode", "content")]
        # v4: 回收站 is a settings .entry (not a .sect with .more). A member can also manage own trash.
        trash_head = page.locator(".entry").filter(has_text="回收站").first
        await trash_head.wait_for()
        trash_summary = (await trash_head.locator(".em").inner_text()).strip()
        trash_opened = (await trash_head.get_attribute("aria-expanded")) == "true" or trash["count"] > 0
        if trash["count"] == 0:
            expected_trash = f"0 项 · 保留 {trash.get('retentionDays', 30)} 天"
            trash_matches = trash_summary == expected_trash and await page.locator(".trash-details .row").count() == 0
        else:
            names = [item["name"] for item in trash["items"]]
            if not trash_opened:
                await trash_head.click()
            actual_names = await page.locator(".trash-details .row .main .n").all_text_contents()
            trash_matches = all(name in actual_names for name in names) and trash_summary == f"{trash['count']} 项 · 保留 {trash.get('retentionDays', 30)} 天"
        return {"pass": selected == {"conflict": expected_conflict, "dedup": expected_dedup}
                and trash_matches,
                "selected": selected, "expectedConflict": expected_conflict,
                "expectedDedup": expected_dedup, "trashCount": trash["count"], "trashSummary": trash_summary}
    if key in ("browse", "stats", "devices", "members", "duplicates", "dirs", "family-config", "content"):
        return await verify_extra_dom(page, key, bodies)
    raise ValueError(f"unknown page key: {key}")


async def verify_extra_dom(page, key, bodies):
    if key == "browse":
        data = bodies[SEARCH]
        await page.locator(".rowtool").wait_for()
        selected = [x.strip() for x in await page.locator(".chips .chip.on").all_text_contents()]
        names = [x.strip() for x in await page.locator(".rows .row .main .n").all_text_contents()]
        expected = [item["name"] for item in data["files"]]
        total = (await page.locator(".rowtool").inner_text()).strip()
        empty = bool(expected) or await page.get_by_text("没有匹配的文件", exact=True).is_visible()
        return {"pass": selected == ["图片"] and data.get("type") == "图片" and names == expected
                and f"找到 {data['total']} 个" in total and empty
                and await page.locator(".banner.err").count() == 0,
                "selected": selected, "responseType": data.get("type"), "names": names,
                "expectedNames": expected, "total": total, "expectedTotal": data["total"]}
    if key == "stats":
        data, points = bodies[STATS], bodies[TREND]["points"]
        await page.locator(".metrics .metric .v").first.wait_for()
        values = [x.strip() for x in await page.locator(".metrics .metric .v").all_text_contents()]
        expected = [format_count(data["files"]), format_bytes(data["bytes"]),
                    "—" if data["space"]["free"] is None else format_bytes(data["space"]["free"])]
        bars = await page.locator(".bars .bcol").count()
        summary = [format_count(sum(p["count"] for p in points)),
                   f"{sum(p['count'] > 0 for p in points)} 天"]
        return {"pass": values[:3] == expected and bars == len(points) and values[3:5] == summary,
                "metrics": values, "expectedMetrics": expected, "bars": bars,
                "expectedBars": len(points), "expectedTrendSummary": summary}
    if key == "devices":
        data = bodies[TOKENS]
        if data.get("code") == "ROOT_ONLY":
            await page.get_by_text("当前用的是设备令牌", exact=True).wait_for()
            return {"pass": True, "permission": data}
        await page.locator(".capl").wait_for()
        cap = (await page.locator(".capl").inner_text()).strip()
        active = [item for item in data["tokens"] if not item["revoked"]]
        names = await page.locator(".rows .row .main .n").all_text_contents()
        expected = [item["name"] for item in active] + [d["name"] for d in bodies[DEVICES]["devices"]]
        member_count = page.locator(".sect").filter(has_text="家庭成员").locator(".more")
        member_text = (await member_count.inner_text()).strip()
        return {"pass": cap == f"{data['count']} / {data['max']} 把"
                and all(any(name in actual for actual in names) for name in expected)
                and f"{len(bodies[USERS]['users'])} 位" in member_text,
                "capacity": cap, "names": names, "expectedNames": expected, "members": member_text}
    if key == "members":
        data = bodies[USERS]
        if data.get("code") == "ROOT_ONLY":
            await page.get_by_text("当前用的是家人账号", exact=True).wait_for()
            return {"pass": True, "permission": data}
        expected = [item["name"] for item in data["users"]]
        await page.wait_for_function("n => document.querySelectorAll('.row .main .n').length === n", arg=len(expected))
        actual = await page.locator(".row .main .n").all_text_contents()
        return {"pass": len(actual) == len(expected) and all(name in text for name, text in zip(expected, actual)),
                "names": actual, "expectedNames": expected}
    if key == "duplicates":
        data = bodies[DUPLICATES]
        if not data["groups"]:
            await page.get_by_text("没有重复文件", exact=True).wait_for()
            return {"pass": data["groupCount"] == 0 and await page.locator(".foot").count() == 0,
                    "groupCount": data["groupCount"], "emptyTitle": "没有重复文件"}
        expected = [g["copies"][0]["path"].split("/")[-1] for g in data["groups"]]
        await page.locator(".row.wrap .main .n").first.wait_for()
        actual = [x.strip() for x in await page.locator(".row.wrap .main .n").all_text_contents()]
        return {"pass": actual == expected, "names": actual, "expectedNames": expected}
    if key == "dirs":
        data = bodies[MEMBER_DIRS]
        expected = [d["dir"] or "家庭根目录" for d in data["dirs"]]
        await page.wait_for_function("n => document.querySelectorAll('.rows .row .main .n').length === n", arg=len(expected))
        actual = await page.locator(".rows .row .main .n").all_text_contents()
        details = await page.locator(".rows .row .main .m").all_text_contents()
        candidates = [e["name"] for e in bodies[FILES]["entries"] if e["type"] == "dir" and e.get("writable")][:40]
        actual_candidates = [x.strip() for x in await page.locator(".cand .chip").all_text_contents()]
        return {"pass": len(actual) == len(expected) and all(label in text for label, text in zip(expected, actual))
                and all(("已有内容" in text) == bool(d["exists"]) for d, text in zip(data["dirs"], details))
                and actual_candidates == candidates,
                "assigned": actual, "expectedAssigned": expected, "details": details,
                "candidates": actual_candidates, "expectedCandidates": candidates}
    if key == "family-config":
        data = bodies[FAMILY_CONFIG]
        expected = {key: data.get("sources", {}).get(key, default) for key, default in SOURCE_DEFAULTS.items()}
        await page.wait_for_function("() => document.querySelectorAll('.src').length === 6")
        actual = []
        for index, (source, name, default_dir) in enumerate(SOURCE_META):
            row = page.locator(".src").nth(index)
            summary = (await row.locator(".row .m").inner_text()).strip()
            spec = data.get("targets", {}).get(source, {"virtual": default_dir, "rule": "date"})
            expected_summary = (f"{spec.get('virtual') or '成员默认目录'} · {LAYOUT[spec['rule']]}"
                                if expected[source] else "不备份")
            value = None
            rule = None
            if expected[source]:
                await row.locator(".main.expand-target").click()
                await row.locator(".detail").wait_for()
                value = await row.locator("input").input_value()
                rule = (await row.locator(".detail .chips").first.locator(".chip.on").inner_text()).strip()
                await row.locator(".main.expand-target").click()
            actual.append({"source": source, "summary": summary, "expectedSummary": expected_summary,
                           "virtual": value, "expectedVirtual": spec["virtual"],
                           "rule": rule, "expectedRule": LAYOUT[spec["rule"]]})
        text = await page.locator("body").inner_text()
        distinct = expected != SOURCE_DEFAULTS
        return {"pass": distinct and all(r["summary"] == r["expectedSummary"]
                                        and (not expected[r["source"]] or (r["virtual"] == r["expectedVirtual"]
                                        and r["rule"] == r["expectedRule"])) for r in actual)
                and f"v{data['version']}" in text and "有未保存改动" not in text,
                "sources": actual, "configVersion": data["version"], "differentFromInitialDraft": distinct,
                "initialSources": SOURCE_DEFAULTS, "remoteSources": expected}
    if key == "content":
        config, info, dirs = bodies[FAMILY_CONFIG], bodies[FAMILY_INFO], bodies[DIRS]
        flags = {key: config.get("sources", {}).get(key, default) for key, default in SOURCE_DEFAULTS.items()}
        expected = [name for source, name, _ in SOURCE_META if flags[source]]
        await page.wait_for_function("() => document.body.innerText.includes('已备份的内容') || document.body.innerText.includes('还没有可以备份的内容')")
        options = [x.strip() for x in await page.locator(".seg .item").all_text_contents()]
        if len(expected) <= 1:
            options = expected if not expected or expected[0] in await page.locator("body").inner_text() else options
        tabs = [x.strip() for x in await page.locator(".tab .lbl").all_text_contents()]
        text = await page.locator("body").inner_text()
        h5_note = ("网页版没有这个能力" in text) or ("网页版读不到手机上微信/QQ" in text)
        storage_ready = bool(info.get("storageReady"))
        shows_no_storage = "管理员还没给你分配存放位置" in text
        storage_ok = shows_no_storage != storage_ready
        session = await page.evaluate("() => ({seed: window.__readySeed, session: localStorage.getItem('nas.session.v1')})")
        return {"pass": options == expected and info.get("mode") == "guest" and info.get("member") is not None
                and tabs == ["本机", "传输", "云相册", "设置"] and session["session"] is None
                and session["seed"]["admin"] is False and h5_note and storage_ok,
                "options": options, "expectedOptions": expected, "tabs": tabs, "identity": info,
                "session": session, "h5CapabilityNote": h5_note, "storageReady": storage_ready,
                "showsNoStorageWarning": shows_no_storage}
    raise ValueError(key)


def format_count(value):
    return f"{int(value):,}"


TABS = [
    ("dashboard", "概览", "/pages/index/index", [STATS, PHOTOS, COLLECTIONS, STORAGE]),
    ("media", "相册", "/pages/nas-gallery/index", [PHOTOS]),
    ("files", "文件", "/pages/nas-files/index", [FILES]),
    ("inbox", "收件", "/pages/guest-inbox/index", [COLLECTIONS, STORAGE]),
    ("me", "我的", "/pages/me/index", [SETTINGS, TRASH]),
]


SECONDARY = [
    ("browse", "找文件", "/pages/browse/index?type=%E5%9B%BE%E7%89%87", [SEARCH]),
    ("family-config", "家庭配置", "/pages/family-config/index", []),
    ("stats", "统计", "/pages/stats/index", [STATS, TREND]),
    ("devices", "设备", "/pages/devices/index", [TOKENS, DEVICES, USERS]),
    ("members", "家庭成员", "/pages/members/index", [USERS]),
    ("duplicates", "重复文件", "/pages/duplicates/index", [DUPLICATES]),
    ("dirs", "存储文件夹", "/pages/dirs/index?id=family&name=%E5%AE%B6%E5%BA%AD", [MEMBER_DIRS, FILES]),
]


def unique_paths(paths):
    return list(dict.fromkeys(paths))


def stage_evidence(traffic, stage):
    return [row for row in traffic.summary() if row["stage"] == stage]


async def verify_page(page, traffic, results, case, key, paths, timeout_ms=10000):
    stage = traffic.stage
    required = unique_paths(STARTUP_PATHS + paths)
    arrived = await traffic.wait(stage, required, timeout_ms, allow_root_only=key in ("devices", "members"))
    results.check(case, "启动与页面真实 API 全部完成", arrived, stage_evidence(traffic, stage))
    dom = None
    if arrived:
        bodies = {path: traffic.complete(stage, path)["body"] for path in required}
        try:
            dom = await verify_dom(page, key, bodies)
            results.check(case, "页面 DOM 精确对应实际 API 数据", dom["pass"], dom)
        except Exception as error:
            results.check(case, "页面 DOM 精确对应实际 API 数据", False, str(error))
        # Allow queued lifecycle callbacks to run before counting duplicates.
        await asyncio.sleep(0.15)
    for path in required:
        rows = traffic.matching(stage, path)
        expected = 2 if key == "devices" and path == DEVICES and any(
            row.get("status") == 403 for row in traffic.matching(stage, TOKENS)
        ) else 1
        results.check(case, f"{path} 读取次数正确", len(rows) == expected,
                      {"requests": len(rows), "expected": expected})
    if key == "browse":
        queries = [parse_qs(row["query"]) for row in traffic.matching(stage, SEARCH)]
        results.check(case, "深链图片筛选原样传给真实搜索API", bool(queries) and all(
            query.get("type") == ["图片"] for query in queries), queries)
    if arrived:
        first_business = [row["requestedAtMs"] for path in paths if path not in STARTUP_PATHS
                          for row in traffic.matching(stage, path)]
        last_startup = traffic.success(stage, ADMIN_STATUS)["respondedAtMs"]
        results.check(case, "页面业务请求在启动配置完成后发出",
                      not first_business or min(first_business) >= last_startup,
                      {"startupCompletedAtMs": last_startup, "businessRequestedAtMs": first_business})
    state = await observer_check(page, results, case)
    results.check(case, "浏览器只读且无脚本异常", not traffic.errors, traffic.errors)
    return {"stage": stage, "dom": dom, "observer": state,
            "requests": stage_evidence(traffic, stage)}


async def normal_page(browser, args, results, tab):
    key, label, path, paths = tab
    print(f"\n{label}：cold + reload")
    context, page, traffic = await make_page(browser, args)
    record = {"name": key, "nas": args.nas_url, "runs": []}
    results.report["cases"].append(record)
    try:
        for phase in ("cold", "reload"):
            case = f"{label}/{phase}"
            traffic.stage = phase
            started = time.monotonic()
            if phase == "cold":
                await page.goto(results.report["h5"] + "#" + path, wait_until="load")
            else:
                await page.reload(wait_until="load")
            run = await verify_page(page, traffic, results, case, key, paths)
            run["elapsedMs"] = round((time.monotonic() - started) * 1000)
            record["runs"].append(run)
    except Exception as error:
        results.check(label, "冷启动及刷新用例完成", False, str(error))
        record["bodyOnFailure"] = (await page.locator("body").inner_text())[:3000]
    finally:
        record["traffic"] = traffic.summary()
        await close_page(context, traffic)


class DelayedResponse:
    """Delay delivery of an actual fetched response; never synthesize its body."""

    def __init__(self, delay_ms=0, hold=False):
        self.delay_ms = delay_ms
        self.hold = hold
        self.entered = asyncio.Event()
        self.fetched = asyncio.Event()
        self.allow = asyncio.Event()
        self.released = asyncio.Event()
        self.calls = 0
        self.statuses = []
        self.errors = []
        self.tasks = set()

    async def handle(self, route):
        if route.request.method != "GET":
            await route.continue_()
            return
        task = asyncio.current_task()
        self.tasks.add(task)
        self.calls += 1
        self.entered.set()
        try:
            response = await route.fetch()
            self.statuses.append(response.status)
            self.fetched.set()
            if self.hold:
                await self.allow.wait()
            if self.delay_ms:
                await asyncio.sleep(self.delay_ms / 1000)
            await route.fulfill(response=response)
        except Exception as error:
            self.errors.append(str(error))
            raise
        finally:
            self.released.set()
            self.tasks.discard(task)

    async def close(self):
        self.allow.set()
        pending = list(self.tasks)
        for task in pending:
            task.cancel()
        if pending:
            await asyncio.gather(*pending, return_exceptions=True)


def traffic_empty(traffic, stage, paths):
    return [row for row in traffic.summary() if row["stage"] == stage and row["path"] in paths]


async def slow_case(browser, args, results, tab, mode="recover"):
    key, label, path, paths = tab
    case = f"slow/{key}/{mode}"
    print(f"\n{case}")
    context, page, traffic = await make_page(browser, args)
    traffic.stage = "slow"
    delay = DelayedResponse(args.delay_ms)
    await context.route(args.nas_url + DIRS + "*", delay.handle)
    record = {"name": case, "delayMs": args.delay_ms, "nas": args.nas_url}
    results.report["cases"].append(record)
    try:
        await page.goto(results.report["h5"] + "#" + path, wait_until="load")
        await asyncio.wait_for(delay.fetched.wait(), timeout=8)
        if mode in ("recover", "switch-after-timeout"):
            await page.wait_for_function(
                "text => document.body?.innerText.includes(text)",
                arg=args.timeout_text, timeout=14500,
            )
            record["timeoutBody"] = (await page.locator("body").inner_text())[:3000]
            results.check(case, "超过12秒显示明确启动等待提示", not delay.released.is_set(),
                          {"body": record["timeoutBody"], "dirsStillPending": not delay.released.is_set()})
        premature = traffic_empty(traffic, "slow", paths)
        results.check(case, "目录配置就绪前没有提前发页面请求", not premature, premature)
        if mode.startswith("switch"):
            target = TABS[4] if key == "files" else TABS[2]
            target_key, target_label, target_path, target_paths = target
            # All source-page endpoints are disjoint from those of the target page.
            results.check(case, "目标页接口可区分旧页陈旧请求", not set(paths) & set(target_paths))
            await page.get_by_role("tab", name=target_label, exact=True).click()
            await page.wait_for_url("**#" + target_path)
            record["switchedAtMs"] = traffic.ms()
            await asyncio.wait_for(delay.released.wait(), timeout=args.delay_ms / 1000 + 8)
            record["page"] = await verify_page(page, traffic, results, case, target_key, target_paths)
            stale = traffic_empty(traffic, "slow", paths)
            results.check(case, "切走的旧页在晚开门后没有陈旧请求", not stale, stale)
            record["target"] = target_key
        else:
            await asyncio.wait_for(delay.released.wait(), timeout=args.delay_ms / 1000 + 8)
            record["page"] = await verify_page(page, traffic, results, case, key, paths)
            gone = not await page.evaluate("text => document.body.innerText.includes(text)", args.timeout_text)
            results.check(case, "晚完成后自动加载且等待提示消失", gone)
        results.check(case, "延迟的是单次真实成功目录响应",
                      delay.calls == 1 and delay.statuses == [200] and not delay.errors,
                      {"calls": delay.calls, "statuses": delay.statuses, "errors": delay.errors})
    except Exception as error:
        results.check(case, "慢启动场景完成", False, str(error))
        record["bodyOnFailure"] = (await page.locator("body").inner_text())[:3000]
    finally:
        await delay.close()
        record["traffic"] = traffic.summary()
        await close_page(context, traffic)


async def member_content_case(browser, args, results):
    case = "member/content"
    print(f"\n{case}: cold + reload, real member token, no admin session")
    context, page, traffic = await make_page(browser, args, admin=False)
    record = {"name": case, "nas": args.nas_url, "runs": []}
    results.report["cases"].append(record)
    try:
        for phase in ("cold", "reload"):
            traffic.stage = phase
            run_case = case + "/" + phase
            delay = DelayedResponse(hold=True)
            pattern = args.nas_url + FAMILY_CONFIG + "*"
            await context.route(pattern, delay.handle)
            try:
                if phase == "cold":
                    await page.goto(results.report["h5"] + "#/pages/content/index", wait_until="load")
                else:
                    await page.reload(wait_until="load")
                await asyncio.wait_for(delay.fetched.wait(), timeout=8)
                await page.get_by_text("正在读取家庭配置…", exact=True).wait_for()
                before = await page.evaluate("""() => ({state: window.__readyCheck,
                    sources: [...document.querySelectorAll('.seg .item')].map(e => e.textContent.trim()),
                    body: document.body.innerText, session: localStorage.getItem('nas.session.v1')})""")
                results.check(run_case, "真实家庭配置未送达时不提前展示或加载默认来源",
                              before["state"]["contentFirstAt"] is None and before["state"]["contentLoadedAt"] is None
                              and not before["sources"] and before["session"] is None, before)
                delay.allow.set()
                await asyncio.wait_for(delay.released.wait(), timeout=8)
                run = await verify_page(page, traffic, results, run_case, "content", [])
                timing = await page.evaluate(r"""() => ({
                    firstSourceAtMs: window.__readyCheck.contentFirstAt,
                    sourceLoadedAtMs: window.__readyCheck.contentLoadedAt,
                    startupResponses: performance.getEntriesByType('resource')
                      .filter(e => /\/api\/v1\/(dirs|family\/config|family\/info|admin\/status)(?:\?|$)/.test(e.name))
                      .map(e => ({url: e.name, responseEndMs: e.responseEnd}))
                })""")
                ends = [r["responseEndMs"] for r in timing["startupResponses"] if r["responseEndMs"] > 0]
                results.check(run_case, "来源DOM和H5能力说明均在整个启动配置响应后出现",
                              len(ends) == 4 and timing["firstSourceAtMs"] is not None
                              and timing["sourceLoadedAtMs"] is not None
                              and min(timing["firstSourceAtMs"], timing["sourceLoadedAtMs"]) >= max(ends) - 1,
                              timing)
                run["beforeConfigDelivery"] = before
                run["sourceTiming"] = timing
                record["runs"].append(run)
            finally:
                await delay.close()
                await context.unroute(pattern, delay.handle)
    except Exception as error:
        results.check(case, "家庭成员内容页完成", False, str(error))
        record["bodyOnFailure"] = (await page.locator("body").inner_text())[:3000]
    finally:
        record["traffic"] = traffic.summary()
        await close_page(context, traffic)


async def error_case(browser, args, results, kind):
    case = "error/" + kind
    context, page, traffic = await make_page(browser, args, admin=False,
                                           profile=kind != "no-profile",
                                           token=INVALID_TOKEN if kind == "bad-token" else None)
    record = {"name": case, "runs": []}
    results.report["cases"].append(record)
    try:
        for phase in ("cold", "reload"):
            traffic.stage = phase
            run_case = case + "/" + phase
            if phase == "cold":
                await page.goto(results.report["h5"] + "#/pages/nas-files/index", wait_until="load")
            else:
                await page.reload(wait_until="load")
            await page.locator(".state-desc").wait_for()
            error = (await page.locator(".state-desc").inner_text()).strip()
            body = await page.locator("body").inner_text()
            results.check(run_case, "真实失败有明确错误和重试入口",
                          bool(error) and await page.locator(".retry").is_visible(), error)
            results.check(run_case, "真实失败没有伪装成启动中或数据成功",
                          args.timeout_text not in body and "正在读取目录" not in body
                          and await page.locator(".set .flr").count() == 0, body)
            if kind == "no-profile":
                rows = stage_evidence(traffic, phase)
                results.check(run_case, "无profile明确未连接且未发NAS请求", "请先连接 NAS" in error and not rows, rows)
            else:
                await traffic.wait(phase, [PING], timeout_ms=4000)
                await asyncio.sleep(0.1)
                rejected = [traffic.complete(phase, path) for path in (DIRS, FILES)]
                results.check(run_case, "无鉴权ping成功而真实目录及文件鉴权均401 BAD_TOKEN",
                              traffic.success(phase, PING) is not None and all(
                                  row and row["status"] == 401 and row["body"].get("code") == "BAD_TOKEN"
                                  for row in rejected), rejected)
                message = rejected[-1]["body"].get("message", "") if rejected[-1] else ""
                results.check(run_case, "DOM原样对应实际鉴权失败", bool(message) and message in error,
                              {"actualError": error, "responseMessage": message})
            state = await observer_check(page, results, run_case, expect_offline=kind == "no-profile")
            results.check(run_case, "错误处理无浏览器异常", not traffic.errors, traffic.errors)
            record["runs"].append({"stage": phase, "error": error, "observer": state,
                                   "requests": stage_evidence(traffic, phase)})
    except Exception as error:
        results.check(case, "真实错误对照完成", False, str(error))
    finally:
        record["traffic"] = traffic.summary()
        await close_page(context, traffic)


async def offline_case(browser, args, results):
    case = "offline"
    print("\noffline：断网错误及联网刷新恢复")
    context, page, traffic = await make_page(browser, args)
    traffic.stage = "offline"
    record = {"name": case}
    results.report["cases"].append(record)

    async def abort_nas(route):
        await route.abort("internetdisconnected")

    pattern = args.nas_url + API + "**"
    await context.route(pattern, abort_nas)
    try:
        await page.goto(results.report["h5"] + "#/pages/nas-files/index", wait_until="load")
        await page.locator(".state-desc").filter(has_text="请先连接 NAS").wait_for()
        error = await page.locator(".state-desc").inner_text()
        loading = await page.locator(".state-card").all_text_contents()
        results.check(case, "明确显示未连接错误和重试入口",
                      "请先连接 NAS" in error and await page.locator(".retry").is_visible(), error)
        results.check(case, "错误状态不再转圈或显示文件行",
                      not any("正在读取目录" in text for text in loading)
                      and await page.locator(".set .flr").count() == 0, loading)
        results.check(case, "失败确实经过NAS探测", len(traffic.matching("offline", PING)) >= 1)
        record["offlineObserver"] = await observer_check(page, results, case, expect_offline=True)
        await context.unroute(pattern, abort_nas)
        traffic.stage = "online-reload"
        await page.reload(wait_until="load")
        record["recovered"] = await verify_page(
            page, traffic, results, "offline/online-reload", "files", [FILES]
        )
    except Exception as error:
        results.check(case, "离线与恢复场景完成", False, str(error))
    finally:
        record["traffic"] = traffic.summary()
        await close_page(context, traffic)


class FamilyFixture:
    """Own a disposable real NAS; never issue setup writes to args.nas_url."""

    def __init__(self, args):
        self.args = args
        self.temp = None
        self.process = None
        self.log = None
        self.url = None
        self.root_token = secrets.token_urlsafe(32)
        self.member_token = None
        self.config = None

    async def start(self, playwright, results):
        self.temp = tempfile.TemporaryDirectory(prefix="nas-readycheck-")
        root = Path(self.temp.name)
        storage = root / "storage"
        storage.mkdir()
        with socket.socket() as candidate:
            candidate.bind(("127.0.0.1", 0))
            port = candidate.getsockname()[1]
        self.url = f"http://127.0.0.1:{port}"
        env = {key: value for key, value in os.environ.items()
               if not key.startswith(("NAS_", "ENGINE_", "GUEST_INBOX_"))}
        env.update({
            "NAS_HOST": "127.0.0.1", "NAS_PORT": str(port), "NAS_TOKEN": self.root_token,
            "NAS_CONFIG": str(root / "absent-config.json"), "NAS_DATA_DIR": str(root / "data"),
            "NAS_ROOTS": json.dumps([{"virtual": "/fixture", "disk": str(storage)}]),
            "GUEST_INBOX_DATA_DIR": str(root / "guest-data"),
            "GUEST_INBOX_UPLOAD_DIR": str(root / "uploads"),
            "GUEST_INBOX_TMP_DIR": str(root / "upload-parts"),
            "GUEST_INBOX_ARCHIVE_DIR": str(root / "archive"),
        })
        self.log = (root / "server.log").open("wb")
        self.process = await asyncio.create_subprocess_exec(
            self.args.node, str(OUT.parents[2] / "server" / "src" / "index.js"),
            cwd=str(OUT.parents[2] / "server"), env=env,
            stdout=self.log, stderr=asyncio.subprocess.STDOUT,
        )
        request = await playwright.request.new_context(extra_http_headers={
            "Authorization": "Bearer " + self.root_token
        })
        try:
            until = time.monotonic() + 12
            ready = False
            while time.monotonic() < until:
                if self.process.returncode is not None:
                    self.log.flush()
                    raise RuntimeError("isolated NAS exited: " + (root / "server.log").read_text(encoding="utf-8", errors="replace")[-4000:])
                try:
                    response = await request.get(self.url + PING, timeout=750)
                    ready = response.status == 200
                    if ready:
                        break
                except Exception:
                    pass
                await asyncio.sleep(0.05)
            if not ready:
                raise RuntimeError("isolated NAS did not become ready within 12 seconds")
            patch = {
                "sources": {"album": False, "screenshot": False, "wechatPhoto": True,
                            "wechatFile": True, "qqPhoto": False, "qqFile": True},
                "targets": {key: {"virtual": "验收/" + key, "rule": "flat" if index % 2 else "album"}
                            for index, (key, _, _) in enumerate(SOURCE_META)},
                "policy": {"wifiOnly": False, "chargingOnly": False, "foregroundOnly": True,
                           "keepAlbumStructure": False, "mirrorDeletes": False, "uploadLimitKbps": 2048},
                "crypto": {"enabled": False},
            }
            # All fixture mutations are pinned to self.url, never the shared NAS.
            configured = await request.put(self.url + FAMILY_CONFIG, data=patch)
            self.config = await configured.json()
            token = await request.post(self.url + TOKENS, data={
                "name": "readiness-family", "scope": "read", "userId": "family", "platform": "web"
            })
            token_body = await token.json()
            if configured.status != 200 or token.status != 201 or not token_body.get("token"):
                raise RuntimeError(f"fixture setup failed: config={configured.status} token={token.status}")
            self.member_token = token_body["token"]
            member = await playwright.request.new_context(extra_http_headers={
                "Authorization": "Bearer " + self.member_token
            })
            try:
                identity_response = await member.get(self.url + FAMILY_INFO)
                identity = await identity_response.json()
                actual_response = await member.get(self.url + FAMILY_CONFIG)
                actual_config = await actual_response.json()
                results.check("fixture", "独立真实NAS的配置与初始草稿可区分",
                              actual_response.status == 200 and actual_config["version"] == 1
                              and actual_config["sources"] == patch["sources"]
                              and actual_config["sources"] != SOURCE_DEFAULTS
                              and actual_config["targets"] == patch["targets"], actual_config)
                results.check("fixture", "真实只读令牌归属家庭成员而非管理员",
                              identity_response.status == 200 and identity.get("mode") == "guest"
                              and identity.get("member", {}).get("id") == "family"
                              and token_body.get("scope") == "read", identity)
                results.report["fixture"] = {"nas": self.url, "ownedByScript": True,
                                              "sharedNasUnmodified": True,
                                              "config": actual_config, "identity": identity}
            finally:
                await member.dispose()
        finally:
            await request.dispose()

    def client_args(self, member=False):
        args = copy.copy(self.args)
        args.nas_url = self.url
        args.token = self.member_token if member else self.root_token
        return args

    async def close(self):
        if self.process is not None and self.process.returncode is None:
            self.process.terminate()
            try:
                await asyncio.wait_for(self.process.wait(), timeout=5)
            except asyncio.TimeoutError:
                self.process.kill()
                await self.process.wait()
        if self.log is not None:
            self.log.close()
        if self.temp is not None:
            self.temp.cleanup()


async def run_cases(browser, args, results, fixture):
    semaphore = asyncio.Semaphore(args.concurrency)
    jobs = []
    # The long waits overlap, while each case owns a separate storage/network context.
    for tab in TABS:
        jobs.append(("slow/" + tab[0], lambda tab=tab: slow_case(browser, args, results, tab)))
        jobs.append(("switch/" + tab[0], lambda tab=tab: slow_case(browser, args, results, tab, "switch-before-timeout")))
    jobs.append(("switch-after-timeout", lambda: slow_case(browser, args, results, TABS[2], "switch-after-timeout")))
    for tab in SECONDARY[:2]:
        case_args = fixture.client_args() if tab[0] == "family-config" else args
        jobs.append(("slow/" + tab[0], lambda tab=tab, case_args=case_args: slow_case(browser, case_args, results, tab)))
    for tab in TABS + SECONDARY:
        case_args = fixture.client_args() if tab[0] == "family-config" else args
        jobs.append((tab[0], lambda tab=tab, case_args=case_args: normal_page(browser, case_args, results, tab)))
    jobs.extend([
        ("member/content", lambda: member_content_case(browser, fixture.client_args(member=True), results)),
        ("no-profile", lambda: error_case(browser, args, results, "no-profile")),
        ("bad-token", lambda: error_case(browser, args, results, "bad-token")),
        ("offline", lambda: offline_case(browser, args, results)),
    ])

    async def run(name, job):
        async with semaphore:
            try:
                await job()
            except Exception as error:
                results.check(name, "隔离用例运行完成", False, str(error))

    results.report["concurrency"] = args.concurrency
    results.report["plannedCases"] = [name for name, _ in jobs]
    await asyncio.gather(*(run(name, job) for name, job in jobs))


async def main(args):
    results = Results(args)
    async with async_playwright() as playwright:
        # Read-only preflight establishes that these are the intended existing services.
        request = await playwright.request.new_context(extra_http_headers={
            "Authorization": "Bearer " + args.token
        })
        try:
            h5 = await request.get(results.report["h5"])
            ping = await request.get(args.nas_url + PING)
            ping_body = await ping.json()
            collections = await request.get(args.nas_url + COLLECTIONS)
            results.check("preflight", "既有H5服务返回页面", h5.status == 200 and "<html" in (await h5.text()).lower())
            results.check("preflight", "既有NAS服务正常", ping.status == 200 and ping_body.get("service") == "nas-sync", ping_body)
            results.check("preflight", "seed凭据可读取管理员收件接口", collections.status == 200,
                          {"status": collections.status})
            if not all(check["passed"] for check in results.report["checks"]):
                return results.save()
        except Exception as error:
            results.check("preflight", "现有服务可用", False, str(error))
            return results.save()
        finally:
            await request.dispose()
        fixture = FamilyFixture(args)
        browser = None
        try:
            await fixture.start(playwright, results)
            browser = await playwright.chromium.launch(executable_path=args.chromium)
            await run_cases(browser, args, results, fixture)
        except Exception as error:
            results.check("acceptance", "完整验收完成", False, str(error))
        finally:
            if browser is not None:
                await browser.close()
            await fixture.close()
    return results.save()


def parse_args():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("port", nargs="?", default="5199")
    parser.add_argument("nas_url", nargs="?", default="http://127.0.0.1:59766")
    parser.add_argument("token", nargs="?", default="test-token-do-not-reuse")
    parser.add_argument("--delay-ms", type=int, default=13200)
    parser.add_argument("--timeout-text", default="正在连接 NAS，请稍候…")
    parser.add_argument("--chromium", default=CHROME)
    parser.add_argument("--report", default=str(REPORT))
    parser.add_argument("--concurrency", type=int, default=6,
                        help="Maximum isolated browser contexts; long waits run concurrently")
    parser.add_argument("--node", default=shutil.which("node") or "node",
                        help="Node >=22.5 for the disposable real family fixture")
    args = parser.parse_args()
    args.nas_url = args.nas_url.rstrip("/")
    if args.delay_ms <= 12000:
        parser.error("--delay-ms must exceed the 12000ms startup deadline")
    if args.concurrency < 1 or args.concurrency > 16:
        parser.error("--concurrency must be between 1 and 16")
    return args


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main(parse_args())))
