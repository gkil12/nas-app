# Unified Guest Inbox Implementation Plan

> **For agentic workers:** Execute inline, task by task. Every behavior change starts with a failing test and ends with the focused suite passing.

**Goal:** Fold Shiguang guest collection administration, public sharing, and upload handling into the nas_app server so NAS administrators use one address and one existing admin session.

**Architecture:** Keep the mature guest collection/upload domain code as an internal module, but initialize it from `server/src/index.js` and dispatch it through the NAS HTTP server. Admin routes trust only the already authenticated NAS root/admin principal; guest public routes continue to validate guest bearer sessions themselves. Reuse the existing Shiguang metadata volume and upload/archive paths during Compose migration. The mobile client calls the same NAS origin and uses its NAS admin token. H5 share links use `location.origin`; native links use configured WAN, then last-good, then LAN address.

**Tech Stack:** Node.js 22 built-in HTTP/SQLite modules, Vue 3 + uni-app, Pinia, Docker Compose, existing `node:test` suites.

## Global Constraints

- Only one NAS HTTP process and published NAS port serve app, admin, visitor sharing, and uploads.
- No independent guest admin password, login/logout, admin token, base URL, or client session slot remains.
- Guest access-code and guest-session security, upload quotas, resumable chunks, durable metadata, and safe paths continue to work.
- The existing `shiguang-state` volume and configured upload/archive host paths are reused; migration must not initialize an empty replacement store over existing data.
- PiGallery2 remains a separate read-only photo-index service.
- Preserve the `/admin` browser workbench; it authenticates through NAS admin login and uses the shared NAS admin bearer session.
- Admin and guest API identities remain isolated: NAS admin tokens authorize management only; guest tokens authorize only their own collection/upload operations.

---

### Task 1: Let the guest domain module use NAS admin authentication

**Files:**
- Modify: `guest-inbox/lib/routes.mjs`
- Modify: `guest-inbox/server.mjs`
- Test: `guest-inbox/test/` (new integrated authorization tests using `createHandler`)

**Interfaces:**
- `createHandler({ config, store, log, rateLimiter, locks, stateLock, security, authorizeAdmin })` accepts an optional async `authorizeAdmin(req)` callback. Standalone tests may keep the local implementation until the standalone server is removed in Task 4; the integrated NAS service supplies a callback requiring `req.principal.kind` to be `root` or `admin`.
- In integrated mode, `POST /api/admin/login` and `/api/admin/logout` are unavailable. The guest session API remains available only to guest sessions.

- [x] Add tests proving an integrated admin endpoint succeeds with a NAS admin principal, rejects a device principal, and does not issue a guest admin token.
- [x] Run the focused tests and confirm they fail because the handler only accepts private Shiguang sessions.
- [x] Inject `authorizeAdmin` into every admin handler (`collections`, `files`, `storage`, `archive`, `revoke`, `security`, `cleanup`) and disable private admin login/logout when the callback is supplied.
- [x] Run the guest-inbox suite and confirm existing standalone behavior remains intact until migration is complete.

### Task 2: Mount visitor API and share UI under the NAS server

**Files:**
- Modify: `server/src/index.js`
- Create: `server/src/guest-inbox.js`
- Modify: `server/test/e2e.mjs` and/or create `server/test/guest-inbox.mjs`
- Modify: `guest-inbox/public/app.js`, `guest-inbox/public/upload-manager.js`
- Modify: `server/Dockerfile`

**Interfaces:**
- `createGuestInbox({ nasConfig, logger })` initializes `guest-inbox` metadata at the existing `shiguang-state` mount, and returns `{ handle(req, res), close() }`.
- NAS paths `/api/v1/guest-inbox/*` are translated internally to the guest domain's existing `/api/*`; `/r/:slug` and its assets are served by that same handler.
- The public client prefixes API requests with `/api/v1/guest-inbox`; browser admin login routes are removed from the public page because administration is performed by the NAS mobile app.

- [x] Write integration tests for unauthenticated public collection read, access-code exchange, guest upload/session API, NAS admin collection API, device-token rejection, `/r/:slug` static delivery, and unknown path safety.
- [x] Run focused tests and confirm NAS currently returns 404 or denies those paths.
- [x] Add the guest module and public assets to the NAS image; mount the handler in the NAS request lifecycle with distinct auth paths for NAS admin versus guest session routes.
- [x] Make the public app call only the namespaced API and remove the separate browser admin UI and login/logout calls.
- [x] Run `node test/guest-inbox.mjs`, `node test/e2e.mjs`, and `node --check` for changed public scripts.

### Task 3: Reuse NAS session, origin, and native share-address selection in mobile client

**Files:**
- Modify: `client/src/api/guestInbox.ts`
- Modify: `client/src/stores/guestInbox.ts`
- Modify: `client/src/pages/guest-inbox/index.vue`
- Modify: `client/src/platform/storage.ts`
- Modify: `client/src/shared/mainTabs.ts` only if admin visibility needs adjustment
- Modify: `client/test/guest-inbox.mjs`

**Interfaces:**
- `GuestInboxClient` receives `{ baseUrl, http, token }`, with `baseUrl` equal to the active NAS origin and `token` from `session.adminClient`; it has no login/logout/private token methods.
- `guestShareOrigin({ isH5, browserOrigin, wanUrl, lastGoodUrl, lanUrl })` returns the browser origin on H5; on native it returns the first configured address in WAN → last-good → LAN order, normalized without path/query/hash.
- `shareUrl(slug)` appends `/r/<encoded slug>` to the selected origin.

- [x] Add tests that NAS admin token accesses inbox APIs directly, device token gets 403, no guest-specific storage key is read/written, and H5/native share origin follows the rules.
- [x] Run tests and confirm current standalone login/session and port derivation violate the expected behavior.
- [x] Remove independent guest session persistence and login form; construct the inbox client from `session.adminClient` and `connection.activeUrl`.
- [x] Replace service/share URL fields with a read-only share-domain indicator derived from runtime context.
- [x] Run `npm run verify` in `client`.

### Task 4: Merge deployment and deliver the unified modern mobile UI

**Files:**
- Modify: `docker-compose.yml`, `.env.example`, `README.md`, `deploy/DEPLOY-STACK.md`
- Modify: `client/src/components/TabBar.vue`, `client/src/styles/tokens.css`, `client/src/styles/glass.css`, `client/src/pages/guest-inbox/index.vue`
- Modify: deployment/config tests if present

- [x] Add Compose assertions: `nas-sync` mounts the existing `shiguang-state` volume at the guest metadata path, and the existing upload/archive paths at their configured paths; no standalone `shiguang` service or guest port is published.
- [x] Run Compose/config tests and verify they fail against the current two-server stack.
- [x] Remove the standalone service and guest admin environment settings while preserving the old volume name and bind mounts so current data survives a controlled upgrade.
- [x] Update deployment steps: stop the old Shiguang container before starting unified nas_app; back up its metadata/upload/archive paths; verify records and files after startup; keep a rollback path to the backup.
- [x] Restyle the guest page with Shiguang's teal/neutral visual language and modern hierarchy; style the bottom bar as a translucent, floating capsule with clear active state, dark-mode colors, and a low-transparency fallback.
- [x] Run client type/tests/H5 build, all server tests with existing OpenSSL available on PATH, guest tests, Compose validation, and `git diff --check`.

## Self-review

- Spec coverage: single process and address (Tasks 2 and 4); shared NAS admin session (Tasks 1 and 3); H5/native share origin (Task 3); Shiguang-inspired guest page and glass capsule (Task 4); data-preserving deployment and visitor-session security (Tasks 1, 2, and 4).
- No placeholder steps remain; each task names concrete files, interfaces, tests, and expected outcomes.
- The mount keeps the existing `shiguang-state` volume name to prevent Docker Compose from creating a blank metadata store during the service transition.

- Docker image build could not be run because the local Docker Desktop Linux engine is unavailable; docker compose config and all local integration suites pass.
