# Changelog - OpenCLI Plugin Goofish

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [2026-12-28] - 2026-12-28

### Features
- Add read-only MCP, alert evidence drawer, non-login PATH fixes, and compliance docs (#3) (`5de355e`)

### Fixes
- Support dynamic OpenCLI profiles and v2.x JSON envelopes (#2) (`d017b99`)

## [Unreleased]

### Fixed
- **Sanitized `checkAuth` Diagnostics & `defaultContextId` Profile Resolution (`clis/goofish/_shared.js`, `src/bridge.js`, `tests/auth_guard.test.js`, `tests/bridge_and_output.test.js`)**:
  - Updated `checkAuth(page)` in `clis/goofish/_shared.js` to emit a single sanitized stderr diagnostic (`reason`, origin+pathname URL without query/hash, attempt count, and elapsed wait time) when failing closed with `AUTH_REQUIRED` (exit 77), leaving stdout JSON untouched so cold-wake races on `/personal` and `/search` can be distinguished by evidence (`auth_redirect`, `login_iframe`, `login_button`, `missing_markers`).
  - Updated `findConnectedProfile()` in `src/bridge.js` to read OpenCLI's `defaultContextId` from `~/.opencli/browser-profiles.json` when `opencli daemon status` omits `default: true` across multiple connected browser profiles (injectable `profileConfigPath` option for pure tests), eliminating array-order dependence.
- **Progressive Cold-Wake Hydration Polling & Watch Retry Stdout Purity (`clis/goofish/_shared.js`, `bin/xy-chat.js`, `tests/auth_guard.test.js`)**:
  - Updated `checkAuth(page)` in `clis/goofish/_shared.js` from a single fixed 2.5s retry to a bounded progressive wait schedule (`[1.5s, 2.5s]`, up to 4.0s total) while preserving `hydrationWaitSec` override compatibility and strict fail-closed `AUTH_REQUIRED` behavior.
  - Buffered non-`--daemon` `xy-chat watch` attempts in `bin/xy-chat.js` so a retried exit `69`/`77` discards the stale attempt-1 error JSON instead of concatenating two JSON envelopes onto stdout; verified `whoami` probe returns non-empty rows via `extractOpenCliRows` before retrying exit `77`, and bumped retry settle delay from 2.0s to 2.5s.
  - Added progressive hydration and subprocess retry output-purity regression tests in `tests/auth_guard.test.js`.

### Added
- **Official Seller Channel Console (`/official`, `src/official/*`, `web/official.*`, `tests/official_channel.test.js`)**:
  - Four-page operator SPA (`#sku`, `#fulfillment`, `#risk`, `#audit`) built with Node built-ins only, targeting documented XianGuanjia Open API endpoints (`https://open.goofish.pro`) with default dry-run, env-only credentials (`XIAN_GUANJIA_APP_KEY`, `XIAN_GUANJIA_APP_SECRET`), server-side write gates, SQLite CAS/locking, readback reconciliation (no auto-retry on unknown outcomes), masked card summaries, secret/PII audit redaction, optional SKU `source_url`, and order `item_id` links.
  - Added fake upstream (`src/official/fake-upstream.js`) and temp-DB E2E harness (`src/official/e2e-server.js`) so tests never touch live APIs.
- **0-DB Health, Optional Email Guard & Dual Telemetry (`src/server.js`, `src/start-server.js`, `src/telemetry.js`, `web/telemetry.js`, `tests/production_server.test.js`)**:
  - Added zero-DB-query `GET /health` / `HEAD /healthz` (`db_touched: false`), authenticated `GET /health/detailed?check_db=1`, standalone env-driven `src/start-server.js` entrypoint, optional `GOOFISH_ALLOWED_EMAILS` identity guard checking `Cf-Access-Authenticated-User-Email`, and zero-dependency Sentry Envelope / HyperDX OTLP telemetry via same-origin `/api/telemetry/{action,error}` with recursive secret scrubbing.
- **UI & Docs (`web/index.html`, `web/app.js`, `web/styles.css`, `docs/architecture.md`, `README.md`, `.env.example`)**:
  - Added `/official` navigation link, inline SVG favicon, `?tab=` URL sync with `popstate`, mobile SSE status pill wrapping fix, and scrubbed static credential label from Notion sync view.
  - Added sanitized `docs/architecture.md` covering buyer console, read-only MCP, alert evidence contract, official seller channel, and dual telemetry.
  - Sanitized documentation example literals in `src/official/client.js`, `src/official/validation.js`, and `tests/official_channel.test.js`.

## [2026-11-19] - 2026-11-19

### Fixed & Resilient Evolution
- **Cold-Wake Hydration Grace Window & Probe-Guarded Watch Retry (`_shared.js`, `bin/xy-chat.js`, `tests/auth_guard.test.js`)**:
  - Updated `checkAuth(page)` in `clis/goofish/_shared.js` with a single 2.5s SPA hydration confirmation wait when `!isAuthed` outside test environments, preventing transient false `AUTH_REQUIRED` (exit 77) on dormant Chrome Profile 38 tabs while `xdomain-storage` hydrates.
  - Updated `xy-chat watch` in `bin/xy-chat.js` to probe `whoami` before retrying once when `watch` exits `77`, healing cold-wake session hydration races without masking genuine logouts.
  - Added regression test in `tests/auth_guard.test.js` (98/98 tests passing).

## [2026-11-18] - 2026-11-18

### Fixed & Resilient Evolution
- **Split-Brain Auth & Cold-Start Bridge Readiness (`bin/xy-chat.js`, `tests/auth_guard.test.js`)**:
  - Updated `ensureProfile38Connected()` to poll `opencli daemon status` up to 10s (5 x 2s) after cold-launching Chrome Profile 38 instead of a blind 3s sleep, eliminating premature `whoami` exit 77 races on cold start.
  - Updated `xy-chat doctor` to probe `/search` (`runOpenCli('search', ['吉他', '--limit', '1', '-f', 'json'])`) whenever `/personal` (`whoami`) is authenticated (`--quick` skips probe). Prevents false-green `exit 0` diagnostics when `Vector_Y` is logged in on `/personal` while `/search` MTOP is gated by `baxia-dialog-content` (`passport.goofish.com/mini_login.htm?appEntrance=baxia`, exit 77).
  - Added regression contract gate test in `tests/auth_guard.test.js` (97/97 tests passing).

## [2026-11-17] - 2026-11-17

### Fixed & Resilient Evolution
- **Unconditional Search/Watch Auth Gate & Login-Iframe Guard (`_shared.js`, `watch.js`, `search.js`, `tests/auth_guard.test.js`)**:
  - Added embedded login iframe detection (`passport.goofish.com`, `login.m.taobao.com`) inside `checkAuth(page)` so unauthenticated `/search` pages rendering background homepage recommendation cards (`a[href*="item?id="]`) are caught and fail loudly with `AUTH_REQUIRED` (exit code 77).
  - Updated `dismissBaxiaDialog(page)` to skip `passport.goofish.com`, `login.m.taobao.com`, and `xdomain-storage` iframes instead of mistaking the login modal for a Baxia slider.
  - Enforced unconditional `await checkAuth(page)` in both `watch.js` and `search.js` before extracting items, writing to SQLite SSOT, or updating `last_checked_at`, preventing false-green `no_change` exits and SSOT pollution.
  - Added explicit `150000ms` process timeout on `spawnSync` in `bin/xy-chat.js` (`runOpenCli`, `spawnOpenCli`) to prevent indefinite runner stalls on dead CDP sockets.
  - Added 3 regression and contract-gate tests in `tests/auth_guard.test.js` (96/96 tests passing).

## [2026-11-14] - 2026-11-14

### Fixed & Resilient Evolution
- **Strict Goofish Auth Guard (`_shared.js`, `whoami.js`, `watch.js`, `bin/xy-chat.js`)**: Excluded logged-out `<a href="/personal">登录</a>` links and login labels from `checkAuth(page)`, added explicit login-label rejection in `whoami.js`, and invoked `checkAuth(page)` in `watch.js` when zero cards are extracted so expired sessions fail loudly with `AUTH_REQUIRED` (exit code 77) instead of silently reporting `no_change`.
- **Multi-Profile Bridge Preflight (`bin/xy-chat.js`)**: Fixed `ensureProfile38Connected()` to inspect `profiles` (`wg7phej7` / `chrome`) rather than top-level `extensionConnected` (which is `false` under `profileRequired: true`), and raised the `opencli daemon status` timeout from 3s to 8s to eliminate spurious Chrome Profile 38 relaunches.

## [2026-11-13] - 2026-11-13

### Fixed & Resilient Evolution
- **Chrome Profile 38 Auto-Launch & Pre-flight**: Added `ensureProfile38Connected()` in `bin/xy-chat.js` for `doctor` and `watch` commands. Proactively detects disconnected bridge status and automatically wakes Chrome Profile 38 via macOS `open` before dispatching OpenCLI commands, preventing transport timeout hangs when the background browser profile is dormant.

### Maintenance
- Daily routine execution run 2026-11-13 for goofish-nexg2n-watch (No price change, Notion sync 6/6 updated).

## [2026-11-10] - 2026-11-10

### Features
- **Automatic Alibaba slider solving**: `safeGoto` / `assertGoofishPageUsable` now drag `#nc_1_n1z` on `#nc_1_n1t` with trusted CDP mouse events, retry the "验证失败，点击框体重试" reset prompt, and give up after three attempts with the existing `SECURITY_BLOCK` error.
- **Cross-origin punish iframe support**: challenge geometry is read via `page.frames()` / `evaluateInFrame()` and offset into page coordinates, covering Goofish MTOP detail responses that render the slider in `h5api.m.goofish.com/.../_____tmd_____/punish`.
- Added best-effort one-tap smart verification and scratch-captcha handling in `clis/goofish/_captcha.js`.
- Added `OPENCLI_SOLVE_CAPTCHA=0` kill switch.
- After a failed slider attempt, if the tab is hidden, try `Page.bringToFront` (with tab-selection and one refresh fallback) before retrying; stop instead of hanging when it remains hidden. Normal attempts no longer change foreground/background state.

## [2026-11-09] - 2026-11-09

### Fixed & Resilient Evolution
- Hardened `src/notion-sync.js` `notionFetch` with fast-fail timeout (15s on initial attempt) and fast jitter recovery backoff (800ms base) to mitigate cold-socket `ECONNRESET` delays and prevent 20s+ stalls.

### Maintenance
- Record morning cadence for CAD-20260913-goofish-nexg2n-watch on 2026-11-09 (421 spotted, low ¥2699, Notion sync 6 tasks in 9998ms, 0 below target).

## [2026-11-08] - 2026-11-08

### Fixed & Resilient Evolution
- Hardened `bin/xy-chat.js` watch execution with automatic retry & 2.5s backoff on exit code 69 (`BROWSER_CONNECT` Browser Bridge cold-start reconnection).

### Maintenance
- Record evening cadence for CAD-20260913-goofish-nexg2n-watch on 2026-11-08 (421 spotted, low ¥2699, Notion sync 6 tasks, 0 below target).
- Record morning cadence for CAD-20260913-goofish-nexg2n-watch on 2026-11-08 (411 spotted, low ¥2699, Notion sync auto-healed after ECONNRESET).

## [2026-11-07] - 2026-11-07

### Maintenance
- Record morning run for CAD-20260913-goofish-nexg2n-watch on 2026-11-07 (401 spotted, low ¥2699, Notion sync 6 tasks)
- Record evening run for CAD-20260913-goofish-nexg2n-watch on 2026-11-06 (`0f6767f`)

## [2026-11-06] - 2026-11-06

### Maintenance
- Record morning run for CAD-20260913-goofish-nexg2n-watch on 2026-11-06 (391 spotted, low ¥2699, Notion sync 6 tasks)

## [2026-11-05] - 2026-11-05

### Maintenance
- Record morning run for CAD-20260913-goofish-nexg2n-watch on 2026-11-05

## [2026-11-04] - 2026-11-04

### Features
- Enhance XPPen drawing tablet catalog, aliases, and accessory filters (`745cffb`)

### Maintenance
- Record evening run for CAD-20260913-goofish-nexg2n-watch on 2026-11-04
- Record morning run for CAD-20260913-goofish-nexg2n-watch on 2026-11-04
- Record evening run for CAD-20260913-goofish-nexg2n-watch on 2026-11-03 (`e0c3887`)
- Log 2026-11-01 evening run for goofish-nexg2n-watch (`db9b3ac`)

## [1.9.4] - 2026-10-30

### Operations
- **Cadence Execution (`CAD-20260913-goofish-nexg2n-watch`)**:
  - Executed periodic watch for NEXG 2N Smart Guitar (`task_1791773688487_v4pnsy`) with `--diff-only` and webhook notification (Round 1 morning check).
  - Snapshot state verified: 331 total spotted candidates in SQLite SSOT (`data/goofish.db`), current low price ¥2699, historical low ¥2699 (steady state / no below-target spike).
  - Notion bidirectional sync completed in 5.056s (4 tasks pulled, 4 tasks updated with latest metrics at `https://notion.so/3f7e1b43239381f7bc8ee3131a3534be`).
  - Emitted dated execution receipt `reports/runs/2026-10-30.md` and checkpoint `.run/cadence/CAD-20260913-goofish-nexg2n-watch/2026-10-30.success`.

## [1.9.4] - 2026-10-29

### Operations
- **Cadence Execution (`CAD-20260913-goofish-nexg2n-watch`)**:
  - Executed periodic watch for NEXG 2N Smart Guitar (`task_1791773688487_v4pnsy`) with `--diff-only` and webhook notification (Round 1-4 checks).
  - Snapshot state verified: 326 total spotted candidates in SQLite SSOT (`data/goofish.db`), current low price ¥2699, historical low ¥2699 (steady state / no below-target spike).
  - Notion bidirectional sync completed in 8.144s (4 tasks pulled, 4 tasks updated with latest metrics).
  - Emitted dated execution receipt `reports/runs/2026-10-29.md` and checkpoint `.run/cadence/CAD-20260913-goofish-nexg2n-watch/2026-10-29.success`.

## [1.9.4] - 2026-10-28

### Fixed & Hardened
- **Notion Sync Stale Socket Pool Isolation & Retry Resilience (`src/notion-sync.js`)**:
  - Injected `'Connection': 'close'` header during retry rounds or following `ECONNRESET` / network errors to force immediate teardown of dead Keep-Alive connections and bypass Undici's stale socket reuse.
  - Increased `notionFetch` maximum retry limit from 5 to 6 attempts and extended request timeout from 20s to 25s.
  - Hardened `ensureNotionDatabase` error handling to distinguish true HTTP 404/`object_not_found` from transient network socket errors (`ECONNRESET`, `ETIMEDOUT`), eliminating false fallback searches and cascaded network exhaustion.
  - Re-executed live Notion sync verifying latency dropped from 44s (4 resets) to 5.59s with zero connection resets.
  - Validated 100% test suite pass rate (91/91 tests passing in 4230ms).

### Operations
- **Cadence Execution (`CAD-20260913-goofish-nexg2n-watch`)**:
  - Executed periodic watch for NEXG 2N Smart Guitar (`task_1791773688487_v4pnsy`) with `--diff-only` and webhook notification (Round 1 morning, Round 2 afternoon, Round 3 evening, Round 4 night checks).
  - Snapshot state verified: 326 total spotted candidates in SQLite SSOT (`data/goofish.db`), current low price ¥2699, historical low ¥2699 (steady state / no below-target spike).
  - Notion bidirectional sync completed in 5.59s (4 tasks pulled, 4 tasks updated with latest metrics at `https://notion.so/3f7e1b43239381f7bc8ee3131a3534be`).
  - Emitted dated execution receipt `reports/runs/2026-10-28.md` and checkpoint `.run/cadence/CAD-20260913-goofish-nexg2n-watch/2026-10-28.success`.

## [1.9.4] - 2026-10-27

### Operations
- **Cadence Execution (`CAD-20260913-goofish-nexg2n-watch`)**:
  - Executed periodic watch for NEXG 2N Smart Guitar (`task_1791773688487_v4pnsy`) with `--diff-only` and webhook notification (Round 1 morning, Round 2 afternoon, Round 3 evening, Round 4 night checks).
  - Snapshot state verified: 321 total spotted candidates in SQLite SSOT (`data/goofish.db`), current low price ¥2699, historical low ¥2699 (steady state / no below-target spike).
  - Notion bidirectional sync completed in 6.08s (4 tasks pulled, 4 tasks updated with latest metrics at `https://notion.so/3f7e1b43239381f7bc8ee3131a3534be`).
  - Emitted dated execution receipt `reports/runs/2026-10-27.md` and checkpoint `.run/cadence/CAD-20260913-goofish-nexg2n-watch/2026-10-27.success`.

## [1.9.4] - 2026-10-26

### Operations
- **Cadence Execution (`CAD-20260913-goofish-nexg2n-watch`)**:
  - Executed periodic watch for NEXG 2N Smart Guitar (`task_1791773688487_v4pnsy`) with `--diff-only` and webhook notification (Round 1 morning, Round 2 afternoon, Round 3 evening checks).
  - Snapshot state verified: 291 total spotted candidates in SQLite SSOT (`data/goofish.db`), current low price ¥2699, historical low ¥2699 (steady state / no below-target spike).
  - Notion bidirectional sync completed in 6.12s (4 tasks pulled, 4 tasks updated with latest metrics at `https://notion.so/3f7e1b43239381f7bc8ee3131a3534be`).
  - Emitted dated execution receipt `reports/runs/2026-10-26.md` and checkpoint `.run/cadence/CAD-20260913-goofish-nexg2n-watch/2026-10-26.success`.

## [1.9.4] - 2026-10-25

### Fixed & Hardened
- **Test Sandbox SQLite Isolation**:
  - Isolated SQLite test databases across `tests/dashboard_server.test.js`, `tests/sku_options.test.js`, and `tests/price_tracking.test.js` using `fs.mkdtempSync` and `process.env.GOOFISH_DB = testDbPath`.
  - Eliminated parallel test runner race condition where `initSchema(db)` in one test dropped `candidates_view` concurrently while another test was querying it.
  - Verified 100% pass rate across entire test suite (91/91 tests passing).

### Operations
- **Cadence Execution (`CAD-20260913-goofish-nexg2n-watch`)**:
  - Executed periodic watch for NEXG 2N Smart Guitar (`task_1791773688487_v4pnsy`) with `--diff-only` and webhook notification (Round 1 morning, Round 2 afternoon, Round 3 evening checks).
  - Snapshot state verified: 286 total spotted candidates in SQLite SSOT (`data/goofish.db`), current low price ¥2699, historical low ¥2699 (steady state / no below-target spike).
  - Notion bidirectional sync completed in 7.32s (4 tasks pulled, 4 tasks updated with latest metrics at `https://notion.so/3f7e1b43239381f7bc8ee3131a3534be`).
  - Emitted dated execution receipt `reports/runs/2026-10-25.md` and checkpoint `.run/cadence/CAD-20260913-goofish-nexg2n-watch/2026-10-25.success`.

## [1.9.4] - 2026-10-24

### Operations
- **Cadence Execution (`CAD-20260913-goofish-nexg2n-watch`)**:
  - Executed periodic watch for NEXG 2N Smart Guitar (`task_1791773688487_v4pnsy`) with `--diff-only` and webhook notification (Round 1 morning, Round 2 afternoon, Round 3 evening checks).
  - Snapshot state verified: 266 total spotted candidates in SQLite SSOT (`data/goofish.db`), current low price ¥2699, historical low ¥2699 (no change / steady state).
  - Notion bidirectional sync completed in 6.33s (4 tasks pulled, 4 tasks updated with latest metrics at `https://notion.so/3f7e1b43239381f7bc8ee3131a3534be`).
  - Emitted dated execution receipt `reports/runs/2026-10-24.md` and checkpoint `.run/cadence/CAD-20260913-goofish-nexg2n-watch/2026-10-24.success`.

## [1.9.4] - 2026-10-23

### Operations
- **Cadence Execution (`CAD-20260913-goofish-nexg2n-watch`)**:
  - Executed periodic watch for NEXG 2N Smart Guitar (`task_1791773688487_v4pnsy`) with `--diff-only` and webhook notification.
  - Snapshot state verified: 246 total spotted candidates in SQLite SSOT (`data/goofish.db`), current low price ¥2699, historical low ¥2699 (no change / steady state).
  - Notion bidirectional sync completed in 5.39s (4 tasks pulled, 4 tasks updated with latest metrics at `https://notion.so/3f7e1b43239381f7bc8ee3131a3534be`).
  - Emitted dated execution receipt `reports/runs/2026-10-23.md` and checkpoint `.run/cadence/CAD-20260913-goofish-nexg2n-watch/2026-10-23.success`.

## [1.9.4] - 2026-10-22

### Operations
- **Cadence Execution (`CAD-20260913-goofish-nexg2n-watch`)**:
  - Executed periodic watch for NEXG 2N Smart Guitar (`task_1791773688487_v4pnsy`) with `--diff-only` and webhook notification (Round 1 morning check, Round 2 afternoon check & Round 3 evening check).
  - Snapshot state verified: 236 total spotted candidates in SQLite SSOT (`data/goofish.db`), current low price ¥2699, historical low ¥2699 (no change).
  - Notion bidirectional sync completed in 5.77s (4 tasks pulled, 4 tasks updated with latest metrics at `https://notion.so/3f7e1b43239381f7bc8ee3131a3534be`).
  - Emitted dated execution receipt `reports/runs/2026-10-22.md` and checkpoint `.run/cadence/CAD-20260913-goofish-nexg2n-watch/2026-10-22.success`.

## [1.9.4] - 2026-10-21

### Operations
- **Cadence Execution (`CAD-20260913-goofish-nexg2n-watch`)**:
  - Executed periodic watch for NEXG 2N Smart Guitar (`task_1791773688487_v4pnsy`) with `--diff-only` and webhook notification (Round 1 morning check, Round 2 afternoon check & Round 3 evening check).
  - Snapshot state verified: 216 total spotted candidates in SQLite SSOT (`data/goofish.db`), current low price ¥2699, historical low ¥2699 (no change).
  - Notion bidirectional sync completed in 6.51s (4 tasks pulled, 4 tasks updated with latest metrics at `https://notion.so/3f7e1b43239381f7bc8ee3131a3534be`).
  - Emitted dated execution receipt `reports/runs/2026-10-21.md` and checkpoint `.run/cadence/CAD-20260913-goofish-nexg2n-watch/2026-10-21.success`.

## [1.9.4] - 2026-10-20

### Operations
- **Cadence Execution (`CAD-20260913-goofish-nexg2n-watch`)**:
  - Executed periodic watch for NEXG 2N Smart Guitar (`task_1791773688487_v4pnsy`) with `--diff-only` and webhook notification (Round 1 morning check & Round 2 afternoon check).
  - Snapshot state verified: 191 total spotted candidates in SQLite SSOT (`data/goofish.db`), current low price ¥2699, historical low ¥2699 (no change).
  - Notion bidirectional sync completed in 33.74s (4 tasks pulled, 4 tasks updated with latest metrics at `https://notion.so/3f7e1b43239381f7bc8ee3131a3534be`).
  - Emitted dated execution receipt `reports/runs/2026-10-20.md` and checkpoint `.run/cadence/CAD-20260913-goofish-nexg2n-watch/2026-10-20.success`.

## [1.9.4] - 2026-10-19

### Operations
- **Cadence Execution (`CAD-20260913-goofish-nexg2n-watch`)**:
  - Executed periodic watch for NEXG 2N Smart Guitar (`task_1791773688487_v4pnsy`) with `--diff-only` and webhook notification (Round 4 night check).
  - Snapshot state verified: 191 total spotted candidates in SQLite SSOT (`data/goofish.db`), current low price ¥2699, historical low ¥2699.
  - Notion bidirectional sync completed in 6.11s (4 tasks pulled, 4 tasks updated with latest metrics at `https://notion.so/3f7e1b43239381f7bc8ee3131a3534be`).
  - Emitted dated execution receipt `reports/runs/2026-10-19.md` and checkpoint `.run/cadence/CAD-20260913-goofish-nexg2n-watch/2026-10-19.success`.

## [1.9.4] - 2026-10-18

### Operations
- **Cadence Execution (`CAD-20260913-goofish-nexg2n-watch`)**:
  - Executed periodic watch for NEXG 2N Smart Guitar (`task_1791773688487_v4pnsy`) with `--diff-only` and webhook notification (Round 4 night check).
  - Snapshot state verified: 171 total spotted candidates in SQLite SSOT (`data/goofish.db`), current low price ¥2699, historical low ¥2699.
  - Notion bidirectional sync completed in 6.49s (4 tasks pulled, 4 tasks updated with latest metrics at `https://notion.so/3f7e1b43239381f7bc8ee3131a3534be`).
  - Emitted dated execution receipt `reports/runs/2026-10-18.md` and checkpoint `.run/cadence/CAD-20260913-goofish-nexg2n-watch/2026-10-18.success`.

## [1.9.3] - 2026-10-17

### Fixed & Hardened
- **Test Suite Ephemeral Port Dynamic Binding (`tests/dashboard_server.test.js`)**:
  - Replaced hardcoded listening port 3999 with dynamic ephemeral port allocation (`dashboard.listen(0, '127.0.0.1')`).
  - Completely resolved `EADDRINUSE: address already in use 127.0.0.1:3999` conflict caused by concurrent local background services (e.g. `ego Headless`).
  - Guaranteed 100% green test execution (91/91 passing) in both CI and unattended cadence environments.

### Operations
- **Cadence Execution (`CAD-20260913-goofish-nexg2n-watch`)**:
  - Executed periodic watch for NEXG 2N Smart Guitar (`task_1791773688487_v4pnsy`) with `--diff-only` and webhook notification.
  - Snapshot state verified: 151 total spotted candidates in SQLite SSOT (`data/goofish.db`), current low price ¥2699, historical low ¥2699.
  - Notion bidirectional sync completed in 7.04s (4 tasks pulled, 4 tasks updated with latest metrics at `https://notion.so/3f7e1b43239381f7bc8ee3131a3534be`).
  - Emitted dated execution receipt `reports/runs/2026-10-17.md` and checkpoint `.run/cadence/CAD-20260913-goofish-nexg2n-watch/2026-10-17.success`.

## [1.9.2] - 2026-10-14

### Added & Hardened
- **Power Bank & Multi-functional 3-in-1 Charging Archetype (`power_bank`, `baseus_picogo_67w`)**:
  - Registered `power_bank` as the 10th hardware archetype in `inferArchetype`, `ARCHETYPE_ACCESSORY_PATTERNS`, and `getProductSpec`.
  - Implemented `POWER_BANK_ACCESSORY_REGEX` catching cases, protective boxes, and bare shells (`收纳包|收纳盒|保护套|硅胶套|保护盒|外壳|套料|DIY套料|空壳|空盒|仅外壳`).
  - Added `baseus_picogo_67w` catalog entry in `PRODUCT_CATALOG` (aliases: `picogo`, `picogo_67w`, `倍思67w`, `超能充pro`, `倍思三合一`), default query `倍思 PicoGo 67W`, price floor ¥220, target price ¥310, description `倍思 PicoGo 超能充 Pro 67W 三合一移动电源 (10000mAh 带伸缩线)`.
  - Enforced negative exclusion `/(?:灵动充|35w|单充头|仅充电头|纯充电器)/i` eliminating the silent failure mode where pure wall chargers (灵动充 ¥59-¥130) or older 35W models (NT11) are mistaken for 3-in-1 power banks.
  - Hardened `goofish-ops` canonical skill with **Agent 决策核心守卫 3** (多合一移动电源 vs 纯充电插头防混淆宪法).
  - All 91 automated tests passing green across contract, adapter drift guard, and test suites.

## [2026-10-13] - 2026-10-13

### Fixed & Hardened
- **Watch Engine SPA Hydration & State Hardening (`clis/goofish/watch.js`)**:
  - Added SPA dynamic hydration retry loop (5 retries with `window.scrollBy(0, 600)`) preventing early DOM evaluation on fast browser navigations.
  - Added authoritative `updateMonitoringTask(taskId, { last_checked_at })` call ensuring tasks always log their latest verification timestamp regardless of diff presence.
  - Redeployed adapters via `scripts/install-adapters.sh` and verified 91/91 test suite passing.

### Operations
- **Cadence Execution (`CAD-20260913-goofish-nexg2n-watch`)**:
  - Performed price watch scan & Notion bidirectional reconciliation across morning, noon, and evening rounds.
  - Verified 76 spotted candidates in SQLite SSOT (`data/goofish.db`), current low price ¥2699, historical low ¥2699 (no alert spike below ¥1600).
  - Reconciled 3 tasks with Notion database (`https://notion.so/3f7e1b43239381f7bc8ee3131a3534be`) in 5.14s.

### Documentation
- Establish project-local DESIGN.md for dark luxury operations dashboard (`98ddf84`)

## [1.9.1] - 2026-10-12

### Added
- **Air Drum & PocketDrum Archetype Support (`air_drum`, `aeroband_pocketdrum`)**:
  - Registered `air_drum` hardware archetype in `inferArchetype`, `ARCHETYPE_ACCESSORY_PATTERNS`, and `getProductSpec`.
  - Added `aeroband_pocketdrum` catalog entry in `PRODUCT_CATALOG` with aliases (`pocketdrum2_ultra`, `pocketdrum2_max`, `空气鼓`, `体感鼓`), default query `aeroband pocketdrum 2`, price floor ¥400, target price ¥750.
  - Implemented `AIR_DRUM_ACCESSORY_REGEX` intercepting single sticks, foot pedal-only teasers, stand-alone Bluetooth receivers/adapters, and wanted posts, while cleanly preserving authentic full sets (e.g. `双鼓棒双脚擦全套`).
  - Enhanced `assessLowPriceTrap` with `deposit_teaser` tier classification when listed price falls below category floor (e.g. ¥88 deposit teasers).
- **Unified Diagnostic & Reconcile Engine (`explainCandidateEvaluation` & `opencli xianyu explain`)**:
  - Implemented 4-step diagnostic pipeline (`clis/goofish/_contract.js`) as the Single Source of Truth (SSOT): (1) Accessory & Noise Filter, (2) Category & Archetype Inference, (3) Price Floor Gate, (4) Bargain Spike & Low-Price Trap Tier.
  - Added CLI command `clis/goofish/explain.js` (`xy-chat explain` / `opencli xianyu explain`) for instant sub-millisecond evaluation of raw titles, prices, descriptions, or existing SQLite candidate IDs.
  - Refactored Web Dashboard REST endpoint `POST /api/diagnose` in `src/server.js` to delegate 100% to `explainCandidateEvaluation`, eliminating duplicate inline rules and guaranteeing zero rule drift between UI and CLI.
- **SSOT Auto-Category Normalization on Ingestion (`clis/goofish/_db.js`)**:
  - `saveCandidates` now automatically runs `inferCategory` before accessory checking and candidate validation, preventing empty categories from entering `candidates` table.

### Tested & Verified
- 91/91 automated tests green (`npm test`), including new `tests/air_drum_and_explain.test.js` validating archetype classification, noise interception, low price trap detection, and 4-step diagnostic trace.
- 34 CLI adapters synchronized across `~/.opencli/clis/goofish` and `~/.opencli/clis/xianyu`.

## [1.9.0] - 2026-10-12

### Added
- **Price Monitoring Queue & Low-Price Snipe Engine (`clis/goofish/_contract.js`, `clis/goofish/_db.js`, `clis/goofish/watch.js`, `clis/goofish/track.js`, `clis/goofish/history.js`)**:
  - SQLite SSOT table `monitoring_tasks` with strict contract validation (`validateMonitoringTask`), priority, status (`active`, `paused`), alert threshold (`target_price`), price floor anti-accessory filter (`price_floor`), regex include/exclude rules, and auto-updated low-price candidate counters.
  - Time-series table `price_history` with contract validation (`validatePriceHistoryRecord`) recording every observed SKU price, spotting timestamp, seller ID, and deviation from target.
  - Statistical floor analyzer (`computePriceHistoryStats`, `getPriceHistorySummary`) calculating historical floor, market median, price distribution percentiles, and below-market bargain spikes (e.g. 恩雅 NEXG 2N typically ~¥1900 with transient appearances below ¥1600).
  - CLI adapters `opencli xianyu track` and `opencli xianyu history` for complete queue and pricing distribution inspection.
- **Human-Editable Operations Web Dashboard (`src/server.js`, `web/index.html`, `web/styles.css`, `web/app.js`, `clis/goofish/ui.js`)**:
  - Built according to `/designing-human-editable-ops-apps` and `/design-md` styling principles with Dark Luxury / Editorial aesthetics.
  - 5 operational workspaces:
    1. **🎯 监控任务队列 (Task Queue)**: Live table with pause/resume, one-click scan, delete, and task creation modal with real DB persistence.
    2. **🚨 捡漏发现雷达 (Bargain Feed)**: Real-time list of items below target price with seller metrics and direct links.
    3. **📈 历史底价走势 (Price History)**: Distribution cards, floor/median stats, and recent price listings.
    4. **🔍 规则对账诊断器 (Rule Inspector "能读·能试·能调")**: Interactive tester explaining why an item or link is accepted or rejected across 4 filter gates (Positive Keywords, Negative Keywords, Price Floor, Target Price).
    5. **🔄 Notion 双向同步 (Notion Bridge)**: Manual/scheduled sync triggering and status view.
  - Zero-Facade Invariant: 0 simulated network calls, 0 dead clicks, 0 mock arrays; 100% real SQLite round-trip surviving page refresh.
  - Real-time Server-Sent Events (SSE) via `dbEmitter` pushing instant updates to UI.
- **Notion Database Bidirectional Reconciliation Bridge (`src/notion-sync.js`, `scripts/notion-sync.js`)**:
  - Connects local SQLite SSOT with Notion database `https://notion.so/3f7e1b43239381f7bc8ee3131a3534be` under Dash collection (`12be1b43-2393-8064-a99f-eb2a407187fe`).
  - Caches database ID in `system_config` table to eliminate duplicate creation.
  - Pushes task metrics, statuses, and links; pulls operator edits (target price, pause/resume) back into SQLite SSOT.
- **Scheduled Cadence & Antigravity Automations Sidecar (`cadence-records.md`, `cadence-commands.md`, `sidecars/goofish-nexg2n-watch/sidecar.json`)**:
  - Registered and activated `CAD-20260913-goofish-nexg2n-watch` in cadence registries and local repo `cadence-records.md`.
  - Provisioned and auto-tuned Antigravity 2.0 Automations sidecar `goofish-nexg2n-watch` with autopoietic self-healing directives, daytime 4-times daily window (`30 9,13,18,21 * * *`), and project binding `goofish-nexg2n-watch`.
  - Unified scheduled execution pipeline chaining task-bound scanning with Notion dual-sync: `./bin/xy-chat.js watch --task-id task_1791773688487_v4pnsy --iterations 1 --diff-only --webhook http://127.0.0.1:9423/webhook/goofish --notify && ./bin/xy-chat.js notion-sync`.
  - Passed live E2E dry-run (`cadence_ctl test-sidecar goofish-nexg2n-watch --execute`) in 7.46s (exit code 0).
  - Validated machine-wide fleet with `cadence_ctl doctor` (115 cards, 0 errors, 0 warnings).

### Tested & Verified
- **Automated Tests**: 81/81 automated tests green (`npm test`), including `tests/price_tracking.test.js`, `tests/dashboard_server.test.js`, and `tests/install_contract.test.js`.
- **E2E Real Browser Verification (`/ego-browser`)**: Executed `tests/e2e_verify.mjs` with `ego-browser nodejs`. Verified Desktop (1280x800) and Mobile (390x844) responsiveness, 0 console errors, tab navigation, task creation, state toggling, positive and negative diagnostic pipeline execution, and page reload persistence.
- **Adapter Registration**: All 33 CLI adapters installed and synchronized across `~/.opencli/clis/goofish` and `~/.opencli/clis/xianyu`.

## [2026-10-04] - 2026-10-04

### Features
- Add seller copy audit contract and pre-line formatting verification (v1.8.8) (`8d17eff`)

### Documentation
- Add .env.example configuration template (`12826ed`)

## [1.8.8] - 2026-10-02

### Added
- **Seller Copywriting Compliance Contract (`auditSellerCopy`)**:
  - Implemented Rung 3 static guard in `clis/goofish/_contract.js` to eliminate silent failures and high-cost dispute risks in Xianyu listings:
    1. **Absolute Zero-Flaw Ban**: Automatically flags absolute phrases ("无任何划痕", "毫无磕碰", "绝无瑕疵") that expose sellers to malicious returns and buyer dispute claims on microscopic marks.
    2. **Subjective Overpromising Ban**: Blocks informal overstatements ("99新", "充新成色"), enforcing objective descriptions of authentic wear and flawless motor/key functionality.
    3. **Accessory Hallucination Guard**: Warns against unqualified "全套配件齐全" when photos only show bare units ("所见即所得，无未出镜配件").
    4. **`white-space: pre-line` Health Check**: Verifies raw newline `\n` preservation and double newline `\n\n` section spacing to prevent text collapse on the buyer detail page.
- **Execution Mode Status Disambiguation (`edit.js`)**:
  - Disambiguated dry-run/preview vs `--submit`: When run without `--submit`, status explicitly returns `preview` with `[本地预览未保存，需加 --submit 正式提交]`, completely eliminating the illusion of server changes without submission.
  - Automatically appends copy audit compliance warnings and flags to the CLI response.

### Tested & Verified
- Added automated unit test suite in `tests/contract.test.js` validating all 4 audit dimensions.
- 65/65 tests green (`npm test`).
- Re-installed and synced all 30 adapters via `npm run install-adapters` to `~/.opencli/clis/goofish/` and `~/.opencli/clis/xianyu/`.
- Visually verified live rendered buyer page on item `1089657928967` with all sections and bullets cleanly broken onto separate lines.

## [1.8.7] - 2026-10-02

### Added (Full Seller Management Suite & Line-Break Preservation Engine)
- **Full Seller Command Suite (`offline.js`, `relist.js`, `delete.js`, `sold.js`)**:
  - `opencli xianyu offline <itemId> [--submit]`: Safe listing delisting (转为暂不售卖状态).
  - `opencli xianyu relist <itemId> [--submit]`: Re-list off-shelf items (重新上架).
  - `opencli xianyu delete <itemId> [--submit]`: Permanent deletion of off-shelf listings (防误触保护，仅下架状态可删).
  - `opencli xianyu sold [--limit 30] [--query <key>]`: Query sold orders and historical transaction prices (我卖出的).
- **Line Break & Rich-Text Preservation Engine (`edit.js`)**:
  - Added `--description_file <file_path>` parameter to load multiline description text directly from UTF-8 files, completely bypassing shell escape and newline flattening.
  - Implemented Xianyu contenteditable editor line splitting algorithm (`lines.map(line => line.length === 0 ? '<br>' : escapeHtml(line)).join('<br>')`), preserving visual spacing between section headers `【...】` and individual bullet points `•`.
  - Added `--screenshot <path>` flag across all execution modes (`--diagnose`, dry run, and `--submit`) to allow visual audit of live editor and item details.
- **Anti-Bot Baxia Modal & CDP Interaction (`_shared.js`, `detail.js`)**:
  - Enhanced `dismissBaxiaDialog` with iframe detection and native Chrome DevTools Protocol (`tryNativeDrag` / `tryNativeClick`) to traverse cross-origin security boundaries and automatically slide verification sliders or click `✕` dismiss buttons.
- **Seller Copywriting Defense Rules**:
  - Enforced zero overpromising ("机身无任何磕碰划痕" / "99新" prohibited; strictly objective condition statements).
  - Enforced zero accessory hallucination (bare unit explicit disclosure: "所见即所得，无原包装盒及未出镜配件").
  - Verbatim authentic pledge: `"直接拍, 链接在产品在, 看到了当天或次日我会发"`.
- **Comprehensive Automated Test Suite (`tests/seller_suite.test.js`)**:
  - Added 6 new automated tests verifying seller CLI contracts, parameters, guards, and multiline newline-to-`<br>` HTML conversions. Total test count increased from 58 to 64.

### Tested & Verified
- Verified 64/64 tests passing (`npm test`).
- Verified live visual screenshot evidence with clean, distinct paragraph lines and bullet spacing.
- Synchronized all 30 adapter files across `goofish` and `xianyu` sites in `~/.opencli/clis/`.

## [1.8.7] - 2026-10-02

### Added
- **Variant-Level Anti-Trap System (SKU Price Resolver)**:
  - Addressed the "Multi-SKU Teaser Price Trap" where search results display a misleadingly low base price (e.g., ¥25) for high-value items (e.g., ¥55 variant).
  - Enhanced `pick.js` to dynamically invoke MTOP (`mtop.taobao.idle.pc.detail`) to fetch and parse accurate `skus_json` variant tables for top candidates directly in the pipeline before filtering and evaluating.
  - Upgraded `isAccessoryTitle` logic to decouple strict Title matching from SKU variant matching: if the target `require` (e.g., "UKA03") is found within the SKU names, the item passes the filter, and its authoritative variant price is injected downstream.
  - Ensured `queryCandidates` queries fetch a wider net of results to account for false-positive low teaser prices that exceed `maxPrice` once real variant prices are resolved.

## [1.8.5] - 2026-10-01

### Added (Seller Listing Editor & Programmatic Feed Optimization)
- **Seller Listing Editor Command (`clis/goofish/edit.js`)**:
  - Implemented `opencli xianyu edit <itemId>` (`opencli goofish edit <itemId>`) supporting title, description, price, original price, condition, diagnostic inspection, and live submission.
  - Automatically bridges Ant Design React Fiber form state (`props.form.setFieldsValue`) and DOM contenteditable nodes (`document.execCommand('insertText')`) to ensure framework state and rendered DOM stay in sync.
- **Media Schema Normalization & Video Blocker Resolution (`clis/goofish/edit.js`)**:
  - Resolved Alibaba MTOP error `FAIL_BIZ_VIDEO_NO_ID_OR_OSSOBJECT::视频信息缺失` when editing listings originally posted with mobile short videos: automatically normalizes media item types (`imageInfoDOList[].type: 10000 -> 0`) so high-resolution photo covers submit cleanly without requiring re-encoding of missing video assets.
- **Diagnostic Network Interception (`clis/goofish/edit.js`)**:
  - Added non-invasive XMLHttpRequest / Fetch listener hook during submission to capture exact MTOP business responses (`ret[0]`) and display typed error explanations (e.g. market activity locks).

### Fixed (Published Listings ID Resolution)
- **ID & URL Extraction in Published Feed (`clis/goofish/published.js`)**:
  - Fixed bug where `item_id` and `item_url` were omitted from `opencli xianyu published` output due to missing detail link extraction; now reliably extracts real numeric item IDs from item card anchors.

### Tested & Verified
- Verified 58/58 tests passing (`npm test`).
- Verified live production mutation on Insta360 Flow Pro listing (`1089657928967`), successfully updating title and professional conversion description on Xianyu.

## [1.8.4] - 2026-09-29

### Added (Authoritative Multi-SKU & Variant Option Resolution)
- **Authoritative MTOP SKU Resolution Engine (`clis/goofish/_contract.js`)**:
  - Implemented `parseItemSkus(mtopData)` function to extract all product SKU variants, specifications, individual prices (in yuan/cents), stock quantities, and SKU IDs directly from Goofish MTOP server payload (`mtop.taobao.idle.pc.detail`).
  - Added multi-SKU price range calculation (`minPrice`, `maxPrice`) and automatic range labeling (`¥min - ¥max (多规格)`).
- **SQLite SSOT Schema Migration & Persistence (`clis/goofish/_contract.js`, `clis/goofish/_db.js`)**:
  - Added `specs`, `min_price`, `max_price`, and `skus_json` columns to `SCHEMA_CONTRACT.tables.candidates` and `candidates_view`.
  - Added non-destructive database migrations in `initSchema` with zero downtime.
  - Enhanced `saveCandidates` to persist complete multi-SKU variant breakdown into SQLite SSOT.
- **Dedicated Observability & Diagnostic Command (`bin/xy-chat.js`)**:
  - Added `xy-chat sku <itemId>` command to print a structured diagnostic table displaying each variant's name, real price, available stock, and SKU ID.
  - Added `规格/选项(SKU)` column to `xy-chat candidates` output for immediate visibility.

### Fixed (Concatenated String Pricing & Masked Accessory Pricing Defect)
- **Resolved Number Concatenation Bug (`clis/goofish/detail.js`)**:
  - Fixed issue where adjacent price spans rendered in Goofish DOM caused values like `158` and `278` to concatenate into `158278`.
- **Eliminated Fake Low-Price Placeholder Traps**:
  - When a seller lists an expensive item (e.g. Anker 140W "全新" at ¥278) with a cheap accessory or long-standby prototype (e.g. "待机时间长样机" at ¥158) under the same listing, the tool now highlights the range (`¥158 - ¥278 (多规格)`) and lists the actual prices for each option rather than misrepresenting the entire product as ¥158.

### Tested & Verified
- Added `tests/sku_options.test.js` covering MTOP parsing, single-price edge cases, candidate validation, and SQLite SSOT persistence.
- Verified 58/58 tests passing (`npm test`).
- Verified real-world runtime receipt on Anker 140W listing (`1075633915367`).

## [1.8.3] - 2026-09-16

### Added (Anti-Absolute-Low-Price Trap & Condition Review Governance)
- **Low-Price Trap Audit Contract (`clis/goofish/_contract.js`)**:
  - Implemented `assessLowPriceTrap({ title, description, price, condition, defect_notes, images, category })` contract function.
  - Automatically assesses whether an enticingly low nominal price masks severe cosmetic degradation (<95新 like 7新, 85新, 有磕碰, 掉漆, 划痕, 暗病), missing critical accessories (naked/bare unit missing charger, stylus, case), or unverified single-image risk.
  - Generates typed tier classification: `absolute_low_trap` (high risk), `budget_utility` (disclosed minor wear), `sweet_spot` (95~99新 with complete accessories, optimal value), and `pristine` (sealed/unopened).
  - Flags hidden Total Cost of Ownership (TCO) accessories traps where purchasing missing parts inflates actual landed cost beyond complete units.
- **Smart Decision Engine Enhancement (`clis/goofish/pick.js`)**:
  - Automatically tags `⚠️ [低价成色风险]` in candidate `defect_notes` when low-price trap risks are detected.
  - Expanded defect display width to prevent truncation of critical inspection warnings.
- **Hardened Agent Governance & Constitution (`SKILL.md`, `AGENTS.md`)**:
  - Established top-level caution alert and Section 6.4 mandating visual review of actual photos (all carousel images, angles, corners, back, ports, accessories) rather than blindly trusting `--sort 价格升序` or seller self-praise ("99新/几乎全新").
  - Formulated Section 9.4 requiring structured 3-tier matrix delivery: `[工装实用底价档]` vs `[甜点性价比推荐档]` vs `[极品准新未拆档]` with explicit defect disclosures and TCO comparisons.
- **Two-Sided Verification & Tests (`tests/contract.test.js`)**:
  - Added test suite verifying detection of severe wear, missing accessories, utility tiers, sweet-spot tiers, and pristine listings.
  - Expanded automated test suite to **53/53 tests passing 100%**.

## [1.8.2] - 2026-09-16

### Fixed (Multi-Token Search Ingestion)
- **Robust Positional Query Resolution (`clis/goofish/search.js`)**:
  - Automatically joins `kwargs._` array tokens when multiple search keywords are supplied without single-argument quotes (e.g. `opencli xianyu search 阳朔 门票`), preventing Commander.js / kwargs parser from silently dropping subsequent terms.

## [1.8.1] - 2026-09-16

### Added (Remote Work Rental Housing Contract & Aesthetic Grading)
- **Rental Housing Audit Contract (`clis/goofish/_contract.js`)**:
  - Implemented `auditRentalListing({ title, description, price, images })` contract function for remote work and long-stay housing evaluation.
  - Enforces strict rejection of deceptive listings (`非照片上的房间`, `非实拍照片`) and mandatory long-term commitments (`半年起租`, `一年起租`, `年租起`, `仅支持年付`).
  - Enforces rejection of unfurnished rooms (`毛坯`, `自备家具`, `自备床`, `无空调`, `无热水器`) and tacky slum conditions (`裸床垫`, `红塑料脸盆`, `老旧招待所`).
  - Enforces aesthetic tier grading: evaluates natural wood/wabi-sabi/minimalist style (`原木`, `侘寂`, `极简`), floor-to-ceiling panoramic windows (`落地窗`, `观景阳台`, `喀斯特峰林`), dedicated workspaces (`书桌`, `工作台`, `高速宽带`), and utilities inclusion.
  - Two-sided verification added to `tests/contract.test.js` (52/52 tests passing).

### Fixed (IM Inbox Parsing & Asynchronous Skeleton Race Condition)
- **Eliminated Skeleton Race Condition & Misattribution (`clis/goofish/inbox.js`)**:
  - Added robust skeleton detection waiting loop (`!hasSkeleton && (hasName || lines.length >= 3)`) ensuring DOM elements finish rendering before parsing.
  - Upgraded contact name extraction using precise inline CSS font-size selectors (`div[style*="font-size: 14px"]`), message selectors (`div[style*="font-size: 12px"]`), and timestamp selectors (`div[style*="font-size: 10px"]`).
  - Fixed misattribution where unread badge counts (`1`, `6`) or trade statuses were incorrectly captured as contact nicknames.

## [1.8.0] - 2026-09-14

### Added & Generalize (Universal Product Archetypes & Extensible Second-Hand Rule Engine)
- **Universal Hardware Archetypes Engine (`clis/goofish/_contract.js`)**:
  - Generalized product handling beyond guitars and single docks to support 8 major consumer hardware archetypes:
    1. `guitar`: Acoustics, electrics, silent guitars, carbon fiber (strings, capos, gigbags, pedals filtered).
    2. `digital_hub`: Multi-function docking stations, converters, hubs (cables, silicone sleeves, mismatch port counts filtered).
    3. `camera`: Mirrorless & DSLR bodies, action cams (cages, dummy batteries, chargers, lens caps, UV filters filtered).
    4. `gaming_console`: Handheld & home consoles (game cards, crystal cases, silicone covers, thumb grips, standalone docks filtered).
    5. `phone_tablet`: Smartphones and tablets (protective cases, tempered films, stylus tips, stands filtered).
    6. `audio_headphone`: Over-ear and in-ear wireless headphones (single earbud, empty charging case, ear tips filtered).
    7. `pc_hardware`: GPUs, motherboards, CPUs, RAM (empty packaging boxes, cooler fans, thermal paste, brackets filtered).
    8. `drawing_tablet`: Digital pen displays and graphics tablets (replacement nibs, pens, 3-in-1 cables, films filtered).
  - Implemented `inferArchetype(text)` for heuristic archetype classification and direct archetype name recognition.
- **Universal Product Catalog & Dynamic Runtime Registration (`clis/goofish/_contract.js`)**:
  - Established `PRODUCT_CATALOG` registry mapping product models to archetypes, default search queries, aliases, price floors, and spec constraints.
  - Implemented `registerProductSpec(spec)` for zero-code, runtime registration of new product categories.
  - Implemented `getProductSpec(nameOrQuery)` with alias, defaultQuery, and substring matching plus dynamic generic archetype fallback.
  - Implemented `getPriceFloor(categoryOrQuery)` providing authoritative price sanity thresholds across catalog items and archetypes.
- **Positive Filtering (`--require`) & Price Floor Guard (`--price-floor`)**:
  - Added `--require` flag to `clis/goofish/pick.js` and `clis/goofish/watch.js` to enforce mandatory positive keywords (e.g. `--require 尼龙,2N` or `--require 4K60,千兆`) without modifying code.
  - Added `--price-floor` flag to `clis/goofish/watch.js` allowing custom price floors to reject spurious low-price accessory listings.
- **SSOT Database Generalization (`clis/goofish/_db.js`)**:
  - Removed rigid hardcoded guitar category lists (`['nexg2_nylon', 'lava_me_air', 'lava_me_4']`) in `saveCandidates()` and `purgeJunkCandidates()`.
  - Unified price sanity validation through `getPriceFloor(candidate.category || options.category)`.
- **CLI Ergonomics & Anti-Fragmentation (`bin/xy-chat.js`, `clis/goofish/pick.js`)**:
  - Harmonized category inference and search config dispatch across all commands.
  - Enabled multi-category queries and customizable exclusions via unified interfaces.
- **Exhaustive Two-Sided Verification (`tests/contract.test.js`, `tests/adversarial_and_negative.test.js`)**:
  - Added test cases validating all 8 archetypes, dynamic catalog registration, positive `--require` filtering, and price floor guards.
  - Total test suite expanded to **51 tests, 100% passing green**.

## [1.7.4] - 2026-09-14

### Changed & Hardened (Upstream Anti-Ban Protection & Zero-Token Cadence Alignment)
- **Low-Frequency Upstream Protection Schedule (`cadence-records.md`)**:
  - Replaced aggressive 15-minute polling with a human-like, daytime-only schedule (4 times daily: 09:30, 13:00, 18:30, 21:30 via `launchd`), completely eliminating risk of triggering Xianyu anti-scraping / bot defenses.
  - Aligned primary runtime to `launchd` and strictly enforced `Credit Policy: no_ai_credit` (100% local Node.js + Chrome CDP + SQLite execution, **0 AI Tokens consumed**).
  - Validated with `validate_cadence_card.py` (1 card, 0 errors, 0 warnings).
- **Default Polling Interval Hardening (`clis/goofish/watch.js`)**:
  - Increased default daemon polling interval from 15s to 3600s (1 hour) with a strict `Math.max(60, ...)` guard to prevent any accidental rapid requests to Xianyu servers.
- **Immediate Abort on Risk Challenge**:
  - Enforced `Stop Condition: sec_captcha_detected` across watcher tasks — immediately aborts on slider verification challenge to protect account integrity.

## [1.7.3] - 2026-09-14

### Added & Hardened (E2E Multi-Generation Hardware Inspection & High-Precision Visual Pipeline)
- **Multi-Generation Second-Hand Hardware Inspection Protocol**:
  - Validated against live market search on Xianyu for high-precision digital drawing displays (XPPen Artist Pro 16 Gen 2 2.5K vs. Gen 1 1080P).
  - Codified the three-tier hardware verification protocol:
    1. Title & spec filtering: Eliminates Gen 1 1080P listings falsely labeled or ambiguous in second-hand titles.
    2. Dead-link & placeholder purging: Instantly rejects invalid listings (`price === '¥0' || title.includes('闲鱼 - 闲不住') || description.includes('已经卖了')`).
    3. Multi-angle ground-truth visual confirmation: Cross-checks front shell (Gen 2 has no physical dial/side buttons; Gen 1 has physical red dial + 8 buttons), driver screen (X3 Pro chip / 16,384 levels vs 8,192), and critical accessories (ACK05 wireless shortcut remote valued at ~¥160).
- **Zero-Dependency High-Resolution Image Pipeline**:
  - Established CDN thumbnail stripper (`url.replace(/_[0-9]+x[0-9]+.*$/, '')`) to retrieve original lossless camera images (HEIC/JPEG) directly from Alibaba CDN.
  - Leveraged macOS native `sips -s format jpeg` for instant local format conversion without external heavy imaging dependencies.
- **Canonical Skill Alignment (`goofish-ops`)**:
  - Hardened Section 8 in `goofish-ops` following the Choosing the Rung framework: Rung 1 (prose trade-offs) for negotiation and bundling decisions vs. Rung 2 (decidable code predicates) for dead-link rejection, image cleanup, and physical hardware invariant checks.

## [1.7.2] - 2026-09-13

### Fixed & Hardened (Adversarial Negation Disambiguation, Wear Preservation & False Defect Elimination)
- **Casing Wear vs. Dummy Shell Disambiguation (`clis/goofish/_contract.js`)**:
  - Replaced overly restrictive negative lookahead whitelist in `DIGITAL_NOISE_REGEX` with a comprehensive character lookahead covering all real-world cosmetic wear descriptors (`有`, `微`, `细`, `轻`, `磨损`, `划痕`, `划伤`, `磕碰`, `磕伤`, `掉漆`, `完好`, `正常`, `成色`, `全新`, `9\\d新`, `良好`, `氧化`, `保护`).
  - Genuine second-hand listings describing honest casing wear (`外壳有划痕 功能正常`, `外壳有些许划痕`, `外壳有轻微磕碰`, `外壳磨损`) are now preserved 100%, while empty/dummy shells (`拓展坞外壳 出售`, `纯外壳`, `空壳`, `单卖外壳`, `外壳配件`) are strictly rejected.
- **Negation Leaks in Refresh Rate (30Hz) & Ethernet (100M) (`clis/goofish/_contract.js`)**:
  - Added negative lookbehind `(?<!(?:非|不是|不支持|无|并非|绝非))` to `REFRESH_RATE_30HZ_REGEX` and replaced JS ASCII word boundary `\\b` with Unicode-safe `(?<![\\w])`, preventing Chinese negation words (`非30Hz`, `不是30Hz`) from falsely matching 30Hz downgrade patterns.
  - Added negative lookbehind `(?<!(?:非|不是|并非|绝非|无|不带))` to `ETHERNET_100M_REGEX`, preventing `非百兆网口 4K60Hz` from false rejection.
  - Aligned `UGREEN_15375_MISMATCH_REGEX` and port count mismatch lookbehinds (`(?<!(?:非|不是|并非|绝非|比|吊打|秒杀|胜过|远超))`) to allow superiority comparisons (`吊打5合1`, `秒杀6合1`).
- **Defect Extraction Engine False Penalty Elimination (`clis/goofish/_contract.js`)**:
  - Expanded negative lookbehinds in both `extractDefectNotes` and `extractMultiImageDefects` for scratches and bumps to cover two-character compound negations (`无明显`, `没有明显`, `没明显`, `无任何`, `没有任何`, `基本无`, `几乎无`, `未见`, `防`).
  - Fixed critical bug where sellers describing pristine condition as `"无明显划痕，无明显磕碰，从没修过，箱说齐全"` were previously penalized with `85新(有磕碰)` and flagged with defect warnings.
  - Added `箱说齐全` / `原包装齐全` to box and manual indicators in both single-text and multi-image inspection routines.
- **Nylon vs. Steel String Negation Guard (`clis/goofish/_contract.js`)**:
  - Added `无|没有|不带` to negative lookbehind before `尼龙|2N|古典`, ensuring steel string models stating `不带尼龙弦` or `没有尼龙弦` are strictly rejected from `nexg2_nylon`.
- **Wanted Posts Buyer Noise Rejection (`clis/goofish/_contract.js`)**:
  - Expanded `UNIVERSAL_JUNK_REGEX` to cover acquisition and wanted prefixes (`收购`, `回收`, `求收`, `带价收`, `只收不卖`), while preserving genuine recent purchase statements (`刚收到拆封自用出`).
- **Seller Communication Affirmation Expansion (`clis/goofish/_contract.js`)**:
  - Expanded `RESPONSIVE_SELLER_REGEX` to include `可拍`, `随时可拍`, `随时可发`, `都在`, `东西都在`, preventing responsive sellers using concise affirmative speech from falling into `unknown`.
- **Default Category Query in Watch Engine (`clis/goofish/watch.js`)**:
  - Added `defaultQueryMap` so `--category ugreen_hub` defaults search query to `'绿联 15375'` instead of guitar default `'nexg 2n'`.
- **Zero-Price Candidate Leak Guard in Queries (`clis/goofish/_db.js`)**:
  - Enforced `price_num > 0` on all candidate queries when `minPrice` is unspecified, preventing unpriced or display placeholder listings from leaking through `price_desc` or `updated` sorts.

## [1.7.1] - 2026-09-13

### Fixed & Hardened (Cross-Domain Noise Disambiguation, Mismatch Precision & Transaction Atomicity)
- **Cross-Domain Noise Disambiguation (`clis/goofish/_contract.js`)**:
  - Resolved false rejection bug where items with empty category `""` or `'other'` defaulted to `isGuitarCategory = true`, previously rejecting legitimate UGREEN docks that mentioned `网线`, `连接线`, `充电线`, or `插头`.
  - Added smart category disambiguation based on title keywords when category is unspecified.
  - Refined `DIGITAL_NOISE_REGEX` to permit metal and aluminum alloy casing (`铝合金外壳`, `金属外壳`) while strictly rejecting standalone dummy shells (`单机壳`, `纯外壳`, `替换壳`, `拓展坞外壳`).
  - Allowed docking station converter synonyms (`Type-C 转换器`) for multi-function hubs while rejecting standalone dongles.
- **Exhaustive Mismatch Detection for UGREEN 15375 (`clis/goofish/_contract.js`)**:
  - Expanded port count mismatch rejection to cover Chinese numerals (`5合一`, `6合一`, `7合一`, `8合一`, `10合一`, `五合一`, `六合一`, `七合一`, `八合一`, `十合一`) and English notation (`6 in 1`, `5 in 1`).
  - Added refresh rate downgrade detection (`4K@30Hz`, `4K/30Hz`, `4K 30帧`) while preserving legitimate listings with 60Hz and backward compatibility (`4K60Hz向下兼容1080P`, `兼容2K`).
  - Added Ethernet downgrade detection (`100兆网口`, `100M网口`, `百兆`) without falsely matching high-speed card readers (`100MB/s`).
- **Category-Aware Defect Inspection & Condition Normalization (`clis/goofish/_contract.js`, `detail.js`, `watch.js`)**:
  - Upgraded `extractMultiImageDefects` with category awareness: 3C digital products now receive `'功能全好无暗病'` instead of instrument-specific `'琴颈笔直无暗病'`.
  - Added pristine condition extraction (`全新未拆封`, `99新(准新仅拆)`) to prevent downgrading brand new sealed items to `'95新'`.
  - Wired `condition`, `category`, and `defect_notes` into `detail.js` output and SQLite SSOT write-back.
- **Seller Communication Intelligence (`clis/goofish/_contract.js`)**:
  - Expanded `RESPONSIVE_SELLER_REGEX` to recognize sub-4-digit digital price quotes (`110出`, `120包邮`, `109元`) and active stock confirmations (`在的，可以拍`, `能发`, `随时发`).
  - Expanded `UNFIT_SELLER_REGEX` to catch common Xianyu seller sold-out idioms (`不好意思，刚卖掉了`, `被人拍了`, `出给别人了`).
- **SQLite SSOT ACID Transactions (`clis/goofish/_db.js`)**:
  - Wrapped batch operations (`saveOrders`, `saveCandidates`, `purgeJunkCandidates`) inside atomic `BEGIN TRANSACTION` / `COMMIT` blocks with rollback protection.
  - Hardened `queryCandidates` numeric price parsing to handle string prices, currency symbols (`¥120`), and numbers uniformly.
- **Pick Engine & CLI Enhancements (`clis/goofish/pick.js`, `bin/xy-chat.js`)**:
  - Fixed issue where default `target = 'all'` hijacked explicit `--category ugreen_hub`.
  - Propagated category-specific `minPrice` and `maxPrice` to `queryCandidates` on authoritative read-back.
  - Added `xy-chat purge` / `xy-chat clean` command to prune accessories and invalid low-price items.
  - Expanded test suite from 46 to 48 passing tests (100% pass rate).

## [1.7.0] - 2026-09-13

### Added & Hardened (Digital Spec Hardening, Defect Extraction, & Watch Push Engine)
- **3C Digital Specification & UGREEN 15375 Guard (`_contract.js`, `_db.js`)**:
  - Expanded `DIGITAL_NOISE_REGEX` to filter cases, sleeves, dust plugs, bags, and dongles (`收纳袋`, `保护壳`, `硅胶套`, `防尘塞`, `外壳`, `转接头`, `延长线`).
  - Added `UGREEN_15375_MISMATCH_REGEX` to automatically reject downgraded models (5合1, 6合1, 7合1, 10合1, 4K30Hz, 百兆网口).
  - Added category-specific price floor in `saveCandidates` and `purgeJunkCandidates` (rejecting spurious digital accessories under ¥60).
  - Fixed category check in `purgeJunkCandidates` by removing the empty string entry that previously risked purging uncategorized products under ¥400.
- **Objective Condition & Defect Notes Inspection Engine (`_contract.js`, `detail.js`)**:
  - Implemented `extractDefectNotes(title, description)` extracting scratches, bumps, repair history, and missing parts vs. certifying pristine condition (`全新未拆封`, `箱说配件全`).
  - Integrated `extractDefectNotes` into `detail.js` so live item fetches automatically populate `defect_notes` in both CLI output and SQLite SSOT.
- **Dynamic Sort & Filter Alignment in Pick Engine (`clis/goofish/pick.js`)**:
  - Resolved bug where `--sort` was previously ignored; now maps user sort input (`价格降序`, `price_desc`, `updated`) directly into authoritative query.
  - Enforced `filterAccessories: true` during write-back in `pick.js` to trigger database-level contract and price floor guards.
- **Toolchain Alignment (`bin/xy-chat.js`)**:
  - Aligned `knownCats` and category normalization with `inferCategory`, adding `ugreen_hub`, `15375`, `hub`, `dock`.
  - Added `--sync` option to `xy-chat reviews` for on-demand seller review synchronization.
- **Periodic Monitoring & Watch Push Architecture (`clis/goofish/watch.js`, `tests/watch_and_monitoring.test.js`)**:
  - Enhanced `watch.js` with HTTP Webhook notification dispatch (`sendWebhookNotification`) supporting Bearer authentication (`--webhook-token` / `WEBHOOK_BEARER_TOKEN`) and 4s timeout protection.
  - Added native macOS desktop alert banner integration (`sendDesktopNotification`) via `osascript`.
  - Hardened steel-vs-nylon string discrimination in `isAccessoryTitle` for `nexg2_nylon` (`非尼龙|钢弦|民谣|电吉他` strictly blocked; `尼龙|2N|古典` preserved).
  - Added anti-bot risk challenge detection (`sec.taobao.com`, `login.m.taobao.com`) with graceful cooldown and Gaussian jittered polling intervals.
  - Registered durable Cadence card `CAD-20260913-goofish-nexg2n-watch` in `cadence-records.md` (validated with 0 errors via `validate_cadence_card.py`).
  - Successfully verified live E2E probe against Xianyu for `"nexg 2n 尼龙"` (capturing authentic listings at ¥2699/¥2999 with zero steel string/accessory leakage).
  - Full test suite expanded to 46 automated tests with 100% pass rate and 0 install drift across 50 served files.

## [1.6.0] - 2026-09-13

### Added & Hardened (SSOT Hardening, Adversarial Verification & Write-Back Automation)
- **SSOT Resolution Precedence & Schema Auto-Migration (`clis/goofish/_db.js`)**:
  - Unified database path resolution across all commands and tools: `GOOFISH_DB` > `GOOFISH_DATA_DIR` > `~/data/goofish.db` (Primary User SSOT) > `<cwd>/data/goofish.db` (Workspace fallback).
  - Implemented automatic schema migrations in `initSchema` for `candidates` (`images`, `defect_notes` columns) and `seller_reviews` (`seller_user_id`).
  - Added conditional `CASE WHEN` conflict guards in `saveCandidates` to prevent unhydrated or placeholder entries (`'闲鱼商品'`, `'¥0'`) from overwriting valid candidate data.
- **Unidirectional Write-Back Across All Live Adapters**:
  - `search.js`: Automatically persists deduplicated search results to SQLite SSOT via `saveCandidates(..., { filterAccessories: true })`.
  - `detail.js`: Automatically persists rich candidate data into SQLite SSOT when valid item data is extracted.
  - `inbox.js`: Synchronizes contacts into the `sessions` table in SQLite SSOT.
  - `orders.js`: Persists deduplicated historical orders into SQLite SSOT.
  - `favorites.js`: Persists deduplicated favorites into SQLite SSOT.
  - `messages.js`: Persists extracted conversation messages into SQLite SSOT and triggers `syncSellerReviewsFromSessionsAndMessages()`.
- **Universal Category Inference & Alias Normalization (`_contract.js`, `candidates.js`)**:
  - Added positional category mapping in `candidates.js` via `inferCategory` to support queries like `opencli xianyu candidates ugreen_hub` or `xy-chat candidates ugreen_hub`.
  - Extended accessory exclusion rules and unfit seller regex to capture `出掉了`, `出完了`, `无货`, `暂时没货` without false positives on buyer queries.
- **Ant Design Virtual List Scrolling Fix (`inbox.js`)**:
  - Fixed virtual list unmounting bug by dispatching synthetic `scroll` events after stepping `scrollTop += 350`, ensuring React virtualized lists trigger re-renders.
- **Adversarial & Negative Edge-Case Test Suite (`tests/adversarial_and_negative.test.js`)**:
  - Added 5 exhaustive adversarial test scenarios covering malformed input objects, boundary prices, digital accessory noise rejection, buyer/seller dialogue attribution under adversarial phrasing, and idempotent multi-write synchronization (38/38 tests passing across 8 suites).

## [1.5.0] - 2026-09-13

### Added & Generalised (Universal Category Generalization & Zero-Hang Architecture)
- **Universal Multi-Category Support (`_contract.js`, `clis/goofish/pick.js`)**:
  - Modularized noise filtering into `UNIVERSAL_JUNK_REGEX`, `GUITAR_ACCESSORY_REGEX`, and `DIGITAL_NOISE_REGEX`.
  - Upgraded `isAccessoryTitle(title, category, customExclude)` with category awareness, eliminating false positives on 3C digital terms (e.g., "千兆网口", "拓展坞", "转接器").
  - Generalised `pick.js` to accept arbitrary product keywords (e.g., `opencli goofish pick "绿联 15375"`) alongside preset guitar queries, with support for `--category`, `--min-price`, `--max-price`, `--exclude`, `--sort`, and `--limit`.
- **Navigation Resilience & CDP Hang Elimination (`_shared.js`)**:
  - Implemented a 6000ms `Promise.race` timeout guard in `safeGoto`.
  - Eliminates 60s CDP hangs caused by Alibaba's long-polling websockets/trackers by falling back instantly to client-side `window.location.href = url` and DOM content load verification.
- **Unified Toolchain Harmonization & Zero Snippet Rot (`bin/xy-chat.js`)**:
  - Harmonized `bin/xy-chat.js` `case 'pick':` to delegate directly to `opencli xianyu pick`, eliminating duplicated scratch logic and unifying CLI entry points.
  - Removed deprecated one-off scratch scripts.
- **Contract & Type Safety Expansion (`tests/contract.test.js`)**:
  - Added unit tests for 3C hub accessories, packaging junk detection, custom exclusion lists, and dynamic category inference (32/32 tests passing with zero install drift).

## [1.4.2] - 2026-09-11

### Added & Hardened (Anti-Ban & Human Behavior Simulation)
- **Code-Level Rate Limiter & Navigation Cooldown (`_shared.js`, Rung 3 Architectural Guard)**:
  - Enforced `enforceRateLimit(url)` before all page navigations via `safeGoto`.
  - Defined sensitive endpoint cooldowns: Web IM (`/im`, `/chat`) >= 5500ms + 1500~3500ms jitter, item details (`/item?id=`) >= 3500ms + 1000~2500ms jitter, search >= 2500ms + 1000~2000ms jitter.
  - Implemented `humanDelay(minMs, maxMs)` providing stochastic human pauses between sequential operations.
- **Throttled Batch Ingestion (`bin/xy-chat.js`)**:
  - Inserted mandatory `await humanDelay(3500, 6500)` inside `sync-chats` seller loop to prevent burst navigations against `/im`.
- **Automated Rate Limiter Testing (`tests/rate_limiter.test.js`)**:
  - Added unit test suite covering endpoint classification, test-environment auto-bypass, and cooldown logic (32/32 tests passing).
- **Operational Risk Governance (`SKILL.md`)**:
  - Documented 2026-09-11 01:32 violation incident root cause analysis, Alibaba anti-bot mechanics, and the immediate mobile app face-scan unban pathway.

## [1.4.1] - 2026-09-11

### Fixed & Hardened
- **SQLite WAL Mode & Concurrency Resilience (`_db.js`, `src/db.js`)**:
  - Initialized `PRAGMA journal_mode = WAL;`, `PRAGMA busy_timeout = 5000;`, and `PRAGMA synchronous = NORMAL;` to prevent SQLite lock contention under concurrent adapter runs.
- **Centralized Accessory Filtering & Ingestion Guard (`_contract.js`, `_db.js`, `watch.js`, `pick.js`)**:
  - Centralized `isAccessoryTitle(title, category)` and `ACCESSORY_REGEX` in `_contract.js` to eliminate duplicated snippet rot.
  - Implemented `purgeJunkCandidates()` removing cables, pedals, and sub-¥400 accessories from `candidates` table.
  - Guarded `saveCandidates` with automatic accessory rejection and baseline guitar price checks (default min ¥400 for guitar queries).
- **Dual-Key Identity in `candidates_view` (`_contract.js`)**:
  - Added `seller_user_id` to `seller_reviews`. Upgraded `candidates_view` to join on `(c.seller = r.seller OR (c.seller_user_id != '' AND c.seller_user_id != '-' AND r.seller_user_id != '' AND c.seller_user_id = r.seller_user_id))`, ensuring risk status persists across seller nickname changes.
- **Zero-Browser Overhead on Local CLI Adapters (`candidates.js`, `reviews.js`)**:
  - Reconfigured `candidates.js` and `reviews.js` with `browser: false` and `strategy: Strategy.LOCAL` for instant sub-10ms response times without launching Chromium.
- **Context-Aware Seller Chat Classification (`_contract.js`)**:
  - Upgraded `classifySellerCommunication` with negative lookbehinds/lookaheads `(?<!有)没有(?!问题|毛病|瑕疵|损坏)` to ensure buyer questions like "请问有没有现货" never misclassify a seller as `unfit`.
  - Added intelligent fallback to check `session.last_message` when detailed messages are not yet synchronized.
- **Flaky Search Navigation Auth Check Removed (`watch.js`, `pick.js`)**:
  - Removed `checkAuth` from search page navigation routines where account header DOM selectors are intermittently absent.
- **Candidate Cross-Referencing in `sync-chats` (`bin/xy-chat.js`)**:
  - `xy-chat sync-chats` now automatically cross-references and synchronizes chat logs for sellers discovered in the candidate database.

## [1.4.0] - 2026-09-11

### Added
- **Contract-First Architecture & End-to-End Type Safety (`src/contract.js`, `clis/goofish/_contract.js`)**:
  - Authoritative `SCHEMA_CONTRACT` specifying table schemas, constraints, and column definitions.
  - Dynamic DDL generator (`generateDdl()`) replacing brittle hardcoded SQL strings.
  - Runtime object validators (`validateCandidate`, `validateSellerReview`, `validateOrder`) enforcing typed integrity before database persistence.
- **Zero Redundant State & Dynamic SSOT Projection (`candidates_view`)**:
  - Eliminated duplicated `seller_status` and `seller_note` columns in candidates; `candidates_view` executes dynamic `LEFT JOIN seller_reviews ON candidates.seller = seller_reviews.seller`.
  - When seller reputation changes (e.g. seller goes unresponsive or confirms stock), all past and future candidates for that seller automatically project the updated status with zero redundant table writes.
- **Push-Style Real-Time Sync & Reactive Live Queries (`src/db.js`, `clis/goofish/_db.js`)**:
  - Integrated `dbEmitter` and `subscribeLiveQuery` engine.
  - Writes to SQLite automatically trigger typed mutation events, pushing fresh query snapshots to live subscribers in sub-millisecond latency.
- **Native OpenCLI Adapters & Unified Entrypoint**:
  - Implemented `candidates.js`, `reviews.js`, `pick.js`, and `watch.js` inside `clis/goofish/`, fully deployable to `~/.opencli/clis/goofish/` and `~/.opencli/clis/xianyu/`.
  - Both `xy-chat` and `opencli xianyu` share the exact same underlying logic, contracts, and SQLite SSOT database.
- **Push-Style Real-Time Watch (`opencli xianyu watch` / `xy-chat watch`)**:
  - Continuous or iterative background polling with reactive live query subscription.
  - Real-time event notifications (`🆕 新上架`, `📉 降价通知`, `🔍 实时对齐`) emitted as items appear.
- **Comprehensive Two-Sided Verification & Test Suite**:
  - Added `tests/contract.test.js`, `tests/ssot_unidirectional.test.js`, and `tests/live_query.test.js`.
  - 22/22 tests passing green across contract, database CRUD, install drift, live queries, smoke guards, and SSOT views.
- **Cross-Agent Discoverability**:
  - Updated `goofish-ops` canonical skill and project capabilities registry.

## [1.3.0] - 2026-09-11

### Added
- **Multi-Category Candidate Pipeline & SQLite SSOT (`src/db.js`, `bin/xy-chat.js`)**:
  - `candidates` SQLite table with FTS5 search, `price_num` indexing, category tagging (`nexg2_nylon`, `lava_me_air`, `lava_me_4`), real item image URL capture, and seller vetting notes.
  - `seller_reviews` SQLite table tracking seller risk status (`responsive`, `ghosted`, `unfit`, `pending`) and evaluation notes.
  - `xy-chat candidates`: Fast querying, category filtering, and status updates for evaluated second-hand listings.
  - `xy-chat reviews`: Multi-seller credibility and interaction assessment management.
  - `xy-chat sync-chats`: Automated scanner linking all active IM sessions and recent message interactions to identify unresponsive bot sellers vs verified responsive sellers.
  - `xy-chat pick`: Unified intelligent deal picker executing multi-keyword search, live detail extraction, seller risk screening, and candidate scoring.
- **Search & Detail Adapter Enhancements (`clis/goofish/search.js`, `clis/goofish/detail.js`)**:
  - Added in-page defensive JavaScript price boundary checks (`minPrice`/`maxPrice`) and numerical price sorting to prevent accessory noise.
  - Added `image_url` and `seller` extraction to search results for instant visual appraisal.
  - Added high-resolution `images` extraction (filtering out Alibaba `-tps-` sprite icons) and `seller_user_id` to detail adapter.

### Fixed
- **React Input Value Setter Fix (`clis/goofish/search.js`)**: Fixed React synthetic state bypass where direct `.value = min` assignment was ignored upon submission; implemented prototype property descriptor setter (`Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set`) and explicit confirm button click.
- **Accessory Keyword Filtering (`clis/goofish/search.js`, `bin/xy-chat.js`)**: Added `--exclude` flag and regex filtering (filtering out pedals, wireless mics, headsets, repair motherboards, and stickers) to eliminate non-guitar noise from skewing candidate rankings.
- **Avatar Photo Exclusion in Detail Adapter (`clis/goofish/detail.js`)**: Filtered out 110px seller avatar thumbnails (`0-mytaobao`, `0-mtopupload`, `TB1`, `TB2`, `110x10000`) so the primary item photo is always an authentic product photo.
- **Offline-First SSOT Retrieval for Chat & Orders (`bin/xy-chat.js`)**: Enabled instant local SQLite SSOT retrieval for `inbox`, `messages`, `orders`, and `favorites`, with `--live` flag for forced remote fetching.
- **CLI Argument Parsing Robustness (`bin/xy-chat.js`)**: Implemented `parseCliArgs` separating options with values (`--limit`, `--min-price`, `--max-price`, etc.) from positional arguments, preventing option values (e.g. `--limit 5`) from being mistaken for search queries or category filters.
- **Polymorphic `queryMessages` & Category Alias Mapping (`src/db.js`)**: Allowed `queryMessages` to accept either `(contact, limit)` or options object `{ contactName, limit, query }`, and mapped colloquial category aliases (`me4`, `air`, `nexg`, `2n`) to authoritative canonical keys.
- **Regex-Based Seller Risk Scoring (`src/db.js`)**: Replaced brittle substring matching with regexes classifying active seller quotes, stock confirmations, bot auto-replies, and closed trades.

## [1.2.0] - 2026-09-11

### Added
- **Global Standalone CLI (`bin/xy-chat.js` / `xy-chat`)**: Unified entrypoint supporting `doctor`, `whoami`, `personal`, `account`, `orders`, `favorites`, `inbox`, `messages`, `chat`, `search`, `sync`, `stats`, and `export`.
- **Single Source of Truth (SSOT) SQLite Storage (`src/db.js`)**: Built-in persistence via Node.js native `node:sqlite` (`DatabaseSync`), storing orders, favorites, sessions, and messages with FTS5 millisecond full-text retrieval.
- **Shared Resilience Module (`clis/goofish/_shared.js`)**: Introduced `safeGoto` with automatic retry and `location.href` fallback to permanently eliminate transient `Navigation rejected.` CDP errors.
- **Global Skill Registration**: Created `goofish-ops` in global skills directory for immediate multi-agent discoverability.

### Fixed
- **Ghost Logic Elimination**: Completely eradicated hardcoded nicknames (`Vector_Y`), hardcoded cities, and job titles across all 18 adapters. Now dynamically extracts exact live profile data (location: 日本, published items: 36, followers: 16, following: 11, reviews: 213).
- **Virtual List Async Scroll Synchronization**: Implemented smooth in-page async scrolling loop in `chat.js` and `messages.js` to reliably resolve asynchronous Ant Design contact rendering.
- **Two-Sided Testing Verified**: Full E2E tests against real live Goofish pages and adversarial rejection tests (clean `AUTH_REQUIRED` and `ARGUMENT` exits).

## [1.1.3] - 2026-09-10

### Changed
- Migrated default browser context to dedicated lightweight Chrome Profile 38 (`wg7phej7`, `profile38`) at `~/Library/Application Support/Google/Chrome/Profile 38` to resolve cross-extension iframe injection and Chrome CDP debugger boundary collisions.
- Added operational policy for automatic Profile 38 launching and proactive interactive authentication prompting on `AUTH_REQUIRED`.

## [1.1.2] - 2026-09-03

### Changed
- Documented OpenCLI dual command-timeout architecture and Chrome Manifest V3 service worker lifecycle mitigation.

## [1.1.1] - 2026-09-02

### Fixed
- Replaced directory symlinks with direct file copying in `install-adapters.sh` to resolve adapter loader bypass in OpenCLI.
- Added drift guard validation script preventing unsynchronized local modifications.

## [1.1.0] - 2026-08-29

### Added
- **Seller Intelligence & Product Discovery**:
  - `seller` command: Profiles seller activity, analyzes reviews, and generates automated bargain feasibility scores.
  - `recommend` command: Extracts contextual SKU recommendations from feed carousels.
  - `search`: Added regional geo-filtering, price drop tags, publish timestamps, and search suggestions.
- **IM Messaging & Orders Suite**:
  - Full bidirectional chat messaging, backward message list scrolling, and virtual list handling.
  - Historical multi-year order timeline pagination and order status filtering.
  - Comprehensive automated test suite with 14/14 passing E2E tests.

### Changed
- Defaulted product searches to nationwide scope with 3.4-second response time and deduplication.

## [1.0.0] - 2026-08-29

### Added
- Initial release of OpenCLI plugin for Goofish (闲鱼).
- Zero-captcha browser session reuse for identity, order histories, favorites, and seller interactions.
