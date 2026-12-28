---
verified_commit: 5de355e
verified_date: 2026-12-27
covers: [src, scripts, web, clis, bin]
ttl_days: 30
---
# System Architecture Map - opencli-plugin-goofish

> One-page system map. Read before schema spelunking, API tracing, or architecture edits; refresh `verified_commit` and `verified_date` whenever `covers` paths change materially.

## App Summary
- **Purpose**: Goofish (闲鱼) buyer intelligence CLI (`xy-chat` / `opencli xianyu`), zero-dependency read-only MCP server (`xy-chat-mcp`), SQLite WAL price-tracking & rule-diagnostic operations console (`/`), and official XianGuanjia seller channel console (`/official`).
- **Primary users**: Single-operator workbench owner (local CLI + optional authenticated web dashboard).
- **Core jobs**: Extract and index buyer orders/favorites/candidates into SQLite SSOT, evaluate hardware archetype & price-floor rules (`能读·能试·能调`), sync monitoring tasks bidirectionally with Notion, serve read-only SQLite/rule tools over stdio MCP, and manage official seller SKU drafts / order fulfillment via documented XianGuanjia Open API (`open.goofish.pro`) with server-side write gates.
- **Out of scope**: Multi-tenant customer SaaS billing, unlicensed RPA auto-delivery, and automated IM chat writes.
- **Current phase**: v1.10.0 (read-only MCP + evidence-backed monitoring + sanitized `/official` seller channel console with 0-DB health checks, optional edge identity guard, SSE unbuffered streaming, and dual Sentry/HyperDX telemetry).

## System Diagram
```mermaid
flowchart LR
  User["Operator Browser / CLI"] --> Edge["Reverse Proxy + Optional Edge Auth"]
  Edge --> Server["Node 22 HTTP Server (src/server.js)"]
  MCP["AI Client (stdio)"] --> McpSrv["Read-only MCP (src/mcp-server.js)"]
  McpSrv --> DB
  McpSrv --> Core
  Server --> Core["Domain Contracts & Rules (clis/goofish/_contract.js)"]
  Server --> Official["Official Seller Channel (src/official/*)"]
  Server --> DB["SQLite WAL SSOT (data/goofish.db)"]
  Server --> Notion["Notion API (src/notion-sync.js)"]
  Server --> Telemetry["Dual Telemetry (src/telemetry.js -> Sentry + HyperDX OTLP)"]
  Official --> XGJ["XianGuanjia Open API (open.goofish.pro)"]
```

## Module Map
| Module / Area | Owns | Reads | Writes | Public Contract | Source Paths |
| --- | --- | --- | --- | --- | --- |
| `web-server` | HTTP routing, 0-DB `/health`, optional `GOOFISH_ALLOWED_EMAILS` guard, SSE `/api/events`, task evidence/reconciliation APIs, static UI | SQLite SSOT, env config | `monitoring_tasks`, `price_history`, telemetry | `createDashboardServer()`, `startDashboardServer()`, task evidence APIs | `src/server.js`, `src/start-server.js` |
| `mcp-server` | Zero-dependency stdio MCP exposing 10 read-only local SQLite & rule tools | SQLite SSOT, domain rules | None (read-only) | `xy-chat-mcp` (`xy_stats`, `xy_orders`, `xy_favorites`, `xy_candidates`, `xy_reviews`, `xy_pick`, `xy_explain`, `xy_tasks`, `xy_watch_evidence`, `xy_rules`) | `bin/xy-chat-mcp.js`, `src/mcp-server.js` |
| `telemetry` | Zero-dependency Sentry Envelope + HyperDX OTLP log emission & secret scrubbing | Runtime env (`SENTRY_DSN`, `HYPERDX_OTLP_ENDPOINT`, `HYPERDX_API_KEY`) | Sentry / OTLP HTTP endpoints | `createTelemetryClient()`, `window.goofishTelemetry` | `src/telemetry.js`, `web/telemetry.js` |
| `official-channel` | Official seller SKU drafts, preflight, write gates, order fulfillment & audit log | SQLite `official_*`, env `XIAN_GUANJIA_*` | SQLite `official_*`, `open.goofish.pro` (armed only) | `createOfficialService()`, `handleOfficialRequest()` | `src/official/*`, `web/official.*` |
| `ssot-db` | SQLite WAL schema, FTS5 search, live mutation emitter, evidence aggregation over `price_history` | `GOOFISH_DB` / `~/data/goofish.db` | `orders`, `candidates`, `monitoring_tasks`, `price_history`, `system_config` | `getDb()`, `queryMonitoringTasks()`, `getTaskEvidence()`, `dbEmitter` | `clis/goofish/_db.js`, `src/db.js` |
| `domain-contract` | Hardware archetypes, accessory/noise filtering, 4-stage rule diagnostic trace | Product catalog & item metadata | Pure validation/evaluation | `explainCandidateEvaluation()`, `auditSellerCopy()` | `clis/goofish/_contract.js`, `src/contract.js` |
| `notion-sync` | Bidirectional Notion database reconciliation | SQLite `monitoring_tasks`, Notion API | Notion pages & local `monitoring_tasks` | `syncWithNotion()` | `src/notion-sync.js` |
| `web-ui` | 5-tab buyer monitoring console (`?tab=` URL-synced, evidence drawer) & 4-page official channel SPA | `/api/*`, `/api/official/*`, `/api/events` | REST mutations, same-origin telemetry | `/`, `/?tab=*`, `/official` | `web/index.html`, `web/app.js`, `web/styles.css`, `web/official.*` |

## Data And Storage
| Store / Table / Bucket | Owns | Key Entities | Producer | Consumer | Source Of Truth |
| --- | --- | --- | --- | --- | --- |
| `sqlite:goofish.db` | All buyer/monitoring & official seller state (WAL mode) | `monitoring_tasks`, `candidates`, `price_history`, `orders`, `favorites`, `official_*`, `system_config` | `xy-chat` CLI & `src/server.js` | Web UI, REST API, MCP, Notion sync | SQLite WAL file |

## Official Channel Contract Notes
- **Single gate owner**: `src/official/gates.js` computes readiness from credentials, write-arming state, policy/partner acknowledgements, allowed categories/shops, pending unknown fulfillments, and local daily caps. UI pages only render it; every live mutation re-checks all gates server-side.
- **Durable states**: SKU and fulfillment state machines are persisted in `official_sku_drafts` / `official_fulfillments`; write attempts create an audit `unknown` intent before the upstream call. Unclear outcomes are reconciled by readback (`/reconcile`) and never auto-retried.
- **Data minimization**: `official_order_cards_cache` holds masked summaries only; audit details pass a field allowlist and never keep app secrets, card plaintext, or buyer PII. Image hosts, card pools, no-card delivery notes, and auto-reply are configured in XianGuanjia (not exposed by this console).
- **Operator links**: `official_sku_drafts.draft_json.source_url` is an optional operator-entered http(s) URL (<=2048 chars), server-validated in `src/official/validation.js`, never included in the XianGuanjia payload, and rendered in the SKU queue / editor / detail drawer. Synced orders persist the upstream goods `item_id` in `official_orders.item_id` (additive migration for legacy DBs); the UI derives `https://www.goofish.com/item?id=<item_id>` for the order list and detail drawer. These links are navigational references only: they can be stale, may not identify the sold SKU, and are omitted when no id/source URL exists (re-sync old cached orders to populate `item_id`).
- **Evidence boundary**: automated verification for the official channel uses a local fake upstream and temporary SQLite DB (`src/official/e2e-server.js`); no real XianGuanjia credential or live order/SKU write is executed by tests. Operator-specific deployment receipts, live URLs, host aliases, and backup paths are maintained in private operational archives outside the public repository.

## Monitoring Alert Evidence Contract
- **Single evidence source**: `getTaskEvidence()` in `clis/goofish/_db.js` derives every alert evidence summary and timeline from `price_history` rows for `task_id` (returning `{ task, evidence, records, history_count, returned_history, history_truncated }`); cached `monitoring_tasks` counts are display counters, not proof of what/when/where something was observed. `GET /api/tasks` embeds `task.evidence`; `GET /api/tasks/:taskId/evidence?limit=500` returns the full evidence envelope; `GET /api/history?task_id=...` filters history.
- **Time semantics**: `spotted_at` is stored in UTC; the UI formats it in `Asia/Shanghai`. First/last seen are the earliest/latest history records. Records are grouped by minute bucket into `observation_batches`; simultaneous hits from one sweep are not independent sightings. When `observation_batches === 1`, `is_single_snapshot` is `true` and `monitoring_span_seconds` / `low_span_seconds` are `null` so a single snapshot is never misrepresented as a proven low-price duration.
- **Freshness**: `freshness = never | fresh | stale`; `data_age_seconds` is derived from `max(task.last_checked_at, latest price_history.spotted_at)`; stale when age exceeds `max(2 x interval_sec, 26h)`. `GET /api/stats` exposes `stale_alerting_tasks`.
- **Read-only local reconciliation**: `POST /api/tasks/:taskId/scan` is not an external scan. It compares only the local SQLite candidate cache and returns `mode: "local_cache_only"`, `remote_scan: false`, `persisted: false`; it does not append `price_history`, increment cached counts, or update `last_checked_at`.

## Integrations And External Services
| Service | Purpose | Secret / Auth Route | Owner Module | Failure Mode |
| --- | --- | --- | --- | --- |
| Notion API | Bidirectional task monitoring table | `NOTION_TOKEN` env / SQLite `system_config` | `src/notion-sync.js` | Retried with exponential backoff |
| XianGuanjia Open API | Official seller SKU & order fulfillment | `XIAN_GUANJIA_APP_KEY`, `XIAN_GUANJIA_APP_SECRET` (env-only) | `src/official/client.js` | Defaults dry-run; timeout -> `unknown` until reconcile |
| Sentry | Server & browser crash/error capture | `SENTRY_DSN` (env-only) | `src/telemetry.js` | Non-blocking `try/catch`, never fails requests |
| HyperDX OTLP | Structured action/parameter log ingest | `HYPERDX_OTLP_ENDPOINT`, `HYPERDX_API_KEY` (env-only) | `src/telemetry.js` | Non-blocking `try/catch`, `consoleCapture: false` |

## Runtime And Deployment
| Surface | Runtime | Entry Command / URL | Config Source | Health Check |
| --- | --- | --- | --- | --- |
| Local CLI / Dev | Node >= 22.5 (`node:sqlite`) | `xy-chat ui --port 3838` | `.env` (secret names in `.env.example`) | `GET /health` (0-DB) |
| Read-only MCP | Node >= 22.5 (`node:sqlite`) | `xy-chat-mcp` (stdio) | `GOOFISH_DB` / `~/data/goofish.db` | MCP tool `xy_stats` |
| Production Web | Node >= 22.5 + Reverse Proxy / Edge Auth | `node src/start-server.js` | Server env (`GOOFISH_ALLOWED_EMAILS`, telemetry & channel keys) | `GET /health` (0-DB, `"service":"goofish-ops"`) |

## Update Triggers
Update this file and bump `verified_commit` / `verified_date` in the same work block when:
- Module boundaries, exported APIs, or shared contracts change.
- Database tables, migrations, or backup schedules change.
- External providers, auth/access routes, deployment targets, or health checks change.
