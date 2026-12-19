# UI Prototype Implementation Plan

> **For agentic workers:** Execute inline, task by task. Keep the existing shared-backend and uncommitted client work intact. Use the reference prototype in `docs/ui-design/prototype.html` as the visual source of truth.

**Goal:** Implement the approved nas_app mobile UI system across administrator, family-member, media, file, settings, and visitor-inbox flows while preserving the Shiguang `/admin` desktop workbench and using the shared NAS admin session.

**Architecture:** Keep existing uni-app pages and stores as the behavior layer; migrate their presentation incrementally to the paper-style token system in `docs/ui-design/design-system.md`. Use already-installed Wot UI components for low-risk standard controls through `wot-bridge.css`; retain brand components such as the liquid-glass capsule navigation, `ChunkGrid`, and `PickGrid`. Add the media and file subviews within focused pages/stores, using existing NAS file/photo APIs and explicit unavailable states where APIs do not exist. Keep `/admin` geometry and share-page behavior, sharing only theme tokens and NAS session authentication.

**Tech Stack:** uni-app/Vue 3/TypeScript, Pinia, `@wot-ui/ui` 2.5.1, Sass, existing nas_app APIs and Node test runners.

## Global Constraints

- Treat `docs/ui-design/design-system.md`, `component-library.md`, and `prototype.html` as the canonical visual/interaction specification. Where the earlier short UI brief differs, follow the more detailed design-system and prototype.
- Administrator mobile navigation has five slots: 看板 / 媒体 / 文件 / 收件 / 我的. Media has photos/video/music segmented views. Family member navigation stays 备份 / 内容 / 我的.
- Use natural green as the initial theme; expose all four Shiguang theme families and shared light/dark/simple material states where the prototype specifies them.
- Do not change the NAS shared-admin architecture, invite business rules, authorization boundaries, or PiGallery2 read-only boundary.
- Preserve `/admin` workbench geometry and typography; only map its existing colors to the same theme state.
- Use existing Wot UI bridge and temporary `_libcheck` page for validation; remove `_libcheck` from production route registration after component checks.
- Keep meaningful changes already in the dirty worktree; do not reset, clean, or overwrite user work.

---

### Task 1: Align theme tokens and bridge common Wot UI controls

**Files:** `client/src/styles/tokens.css`, `client/src/styles/wot-bridge.css`, `client/src/App.vue`, `client/src/pages/_libcheck/index.vue`, `client/src/pages.json`, `client/src/components/ProgressBar.vue`, `client/src/components/PillSwitch.vue`, `client/src/components/PillSwitch.vue` callers, `.seg` callers.

- [ ] Add one pure theme helper test covering the four named palettes and persistence key if one does not already exist.
- [ ] Implement prototype token values as additive palette/material variables; do not change semantic meaning of existing data/status tokens.
- [ ] Import Wot bridge in the shared app style after base tokens and validate component rendering/skin in `_libcheck`.
- [ ] Migrate P0 controls exactly as `component-library.md` specifies: `ProgressBar` → `wd-progress` with explicit running/done color; `PillSwitch` → `wd-switch`; three `.seg` groups → `wd-segmented`.
- [ ] Run type-check, core client tests, H5 build, and `docs/ui-design/_shots/libbridge.py` against the H5 output.

### Task 2: Implement theme state and five-slot administrator navigation

**Files:** `client/src/shared/mainTabs.ts`, `client/src/stores/appearance.ts` or a focused theme store, `client/src/components/TabBar.vue`, `client/src/styles/glass.css`, `client/src/styles/tokens.css`, `client/src/pages.json`, related nav tests.

- [ ] Add failing tests for admin 5-slot nav and member 3-slot nav; tabs must be 看板/媒体/文件/收件/我的 and 备份/内容/我的.
- [ ] Add persistent shared palette selection with default 自然青绿 and paper/ink material modes; route `/admin` reads the same palette state.
- [ ] Implement fixed 64px liquid-glass capsule navigation with a measured active sliding capsule, 22px blur, top highlight, 44px hit targets, safe-area offset, and solid fallback for simple/reduced-transparency mode.
- [ ] Run navigation/theme tests and H5 build; verify 360px layout has no horizontal overflow and content clears the nav.

### Task 3: Rebuild dashboard and connection onboarding from prototype

**Files:** `client/src/pages/index/index.vue`, focused home helpers/tests, `docs/ui-design/_shots/w360-dash.png` comparison.

- [ ] Add render/state tests for admin online dashboard, admin offline dashboard, member not-joined, member online/in-progress, and unassigned-directory state. All unavailable values must remain honest placeholders.
- [ ] Implement the compact dark-ink hero with connection state, primary backup action, capacity/progress, and three-column metrics; remove the old floating metric/card hierarchy.
- [ ] Implement offline member welcome card with NAS/phone line illustration, scan invite primary action, manual address secondary action, and two-step join guidance. Keep the design inside the mobile page instead of a desktop shell.
- [ ] Run tests and H5 build; compare H5 render at 360×800 and 430×900 to prototype screen `dash-off`.

### Task 4: Complete media navigation, photo hierarchy, album view, and preview

**Files:** `client/src/pages/nas-gallery/index.vue`, `client/src/pages/gallery/index.vue` or a focused media view, `client/src/pages/album/index.vue`, `client/src/components/TabBar.vue`, existing photo tests.

- [ ] Add tests for media segment selection, directory stack, pagination, thumbnail release, and preview return destination.
- [ ] Implement Photos / Videos / Music as a shared segmented header under the single 媒体 tab; photo view has event albums, two-column directory cards, and two-column 4:3 photos; album view is date-grouped three-column thumbnails.
- [ ] Keep photo preview full-screen dark, with 44px close, position count, left/right paging, filmstrip selection, metadata, and return-to-source-page behavior.
- [ ] Retain the 60-thumbnail page bound and explicitly show engine-off, directory-empty, connection-failure, and per-thumbnail failure states.
- [ ] Run focused photo tests, client verify, H5 build, and visual check at 360px.

### Task 5: Add video and music media screens using the shared media index

**Files:** Create/reuse `client/src/pages/media/index.vue` or focused `video`/`music` child views, `client/src/pages.json`, `client/src/api/client.ts` only if needed, focused media presentation tests.

- [ ] Add pure tests for MIME/extension grouping and media source selection from the existing directory media DTO.
- [ ] Implement video screen with continue-watching rail, 16:9 cards, resolution/duration markers, and honest playback capability states.
- [ ] Implement music screen with playlist/track list and a non-photo record placeholder when no embedded album art exists; implement the player sheet/page only to the level backed by actual media URLs.
- [ ] Do not invent media metadata or convert unsupported streams; explain unavailable playback actions rather than showing fake working controls.
- [ ] Run focused tests, type-check, H5 build, and 360px visual check.

### Task 6: Add file library and file detail view

**Files:** `client/src/pages/files/index.vue`, `client/src/pages/detail/index.vue`, `client/src/api/client.ts`, tests for API-backed file list/detail actions.

- [ ] Add tests for list grouping, type icon/color mapping, path navigation, search/filter, and safe handling of unavailable detail actions.
- [ ] Implement list-only file library with search, four type counts, directory breadcrumbs, modification-time sort, metadata rows, and bottom transfer progress when real tasks exist.
- [ ] Implement type-specific detail presentation using existing API support; only expose actions that are actually authorized and implemented. Do not create fake download/share/restore actions.
- [ ] Run client verify, existing file API tests, H5 build, and 360px visual check.

### Task 7: Reconcile visitor inbox mobile page with the prototype

**Files:** `client/src/pages/guest-inbox/index.vue`, shared guest store/API only where necessary, focused inbox tests.

- [ ] Add tests for empty/list/create/edit/expanded-management/error states and verify the mobile page never asks for a second password or address.
- [ ] Align the inbox screen with the dashboard-card blueprint: compact 2×2 storage summary, page-head plus icon action, invitation card hierarchy, one primary copy action and one manage/files action, 48px expanded rows, and sticky save action while the keyboard is visible.
- [ ] Preserve H5 current-origin/native WAN→last-good→LAN share links and NAS session reuse.
- [ ] Run client verify and guest-inbox backend tests.

### Task 8: Reorganize My page and preserve admin web workbench theme/session

**Files:** `client/src/pages/me/index.vue`, settings/appearance stores, `guest-inbox/public/app.js`, `guest-inbox/public/styles.css`, theme integration tests, `server/test/e2e.mjs`.

- [ ] Add tests for theme selection persistence, same-origin `/admin` route, NAS admin login/logout endpoints, and unauthorized session expiry.
- [ ] Implement My page groups for connection card, profile/address, admin session state, household/devices/security, and collapsed diagnostics; member sees only applicable actions.
- [ ] Keep `/admin` desktop layout and type scale; map its existing color variables to the selected mobile palette, and maintain compact sidebar behavior at the existing mobile breakpoint.
- [ ] Ensure share pages keep their per-invitation visual theme, independent of admin palette changes.
- [ ] Run guest web script checks and integrated NAS e2e tests.

### Task 9: Remove validation-only routes and run prototype-wide verification

**Files:** `client/src/pages.json`, `client/src/pages/_libcheck/index.vue`, deployment/README only if needed.

- [ ] Remove `_libcheck` from production routes after it has served as a bridge check; keep only tests/docs if useful.
- [ ] Run all client tests, all NAS server suites, all guest-inbox suites, H5 build, Compose config validation, and `git diff --check`.
- [ ] Capture desktop and 360/390/430px screenshots for every prototype screen and state listed in `docs/ui-design/design-system.md`; run screenshot geometry checks in `docs/ui-design/_shots/verify.py` and `navcheck.py`.
- [ ] Record real-device-only gaps (native safe-area, video playback support, PiGallery2 data) separately; do not treat H5 success as native acceptance.
