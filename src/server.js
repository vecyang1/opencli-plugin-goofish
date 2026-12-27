/**
 * Production-Grade Web Operations Dashboard Server for Goofish Ops
 * 
 * Features:
 * - Native node:http architecture (zero external dependencies)
 * - Single source of truth backed by SQLite WAL mode
 * - Real-time Server-Sent Events (SSE) push streaming
 * - Complete REST API for tasks, candidates, price history, and Notion sync
 * - Interactive "能读·能试·能调" Diagnostic Engine (Inspector)
 * - Zero-Facade Invariant: all interactions execute real DB writes surviving page reloads
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { 
  getDb,
  getDbStats, 
  queryMonitoringTasks, 
  getMonitoringTask,
  saveMonitoringTask, 
  updateMonitoringTask, 
  deleteMonitoringTask,
  queryCandidates,
  queryPriceHistory,
  getPriceHistorySummary,
  getTaskEvidence,
  dbEmitter
} from '../clis/goofish/_db.js';

import { 
  PRODUCT_CATALOG,
  getProductSpec, 
  inferCategory, 
  isAccessoryTitle, 
  extractMultiImageDefects,
  assessLowPriceTrap,
  validateMonitoringTask,
  explainCandidateEvaluation
} from '../clis/goofish/_contract.js';

import { syncWithNotion } from './notion-sync.js';
import { createOfficialService, initOfficialSchema } from './official/index.js';
import { handleOfficialRequest } from './official/routes.js';
import { createTelemetryClient } from './telemetry.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const WEB_DIR = path.join(__dirname, '../web');
const PKG_VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(__dirname, '../package.json'), 'utf8')).version || '1.10.0';
  } catch {
    return '1.10.0';
  }
})();

function parseAllowedEmails(raw) {
  const set = new Set();
  if (!raw) return set;
  const items = Array.isArray(raw) ? raw : String(raw).split(',');
  for (const item of items) {
    const clean = String(item || '').trim().toLowerCase();
    if (clean) set.add(clean);
  }
  return set;
}

function isSameOriginRequest(req) {
  const sfs = req.headers['sec-fetch-site'];
  if (typeof sfs === 'string' && sfs.toLowerCase() === 'cross-site') return false;
  const origin = req.headers.origin;
  if (!origin) return true;
  const host = String(req.headers.host || '').toLowerCase();
  try {
    const parsed = new URL(String(origin));
    return parsed.host.toLowerCase() === host;
  } catch {
    return false;
  }
}

function sendJson(res, statusCode, data, { cors = true } = {}) {
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-cache, no-store, must-revalidate',
    'X-Content-Type-Options': 'nosniff',
  };
  if (cors) {
    headers['Access-Control-Allow-Origin'] = '*';
    headers['Access-Control-Allow-Methods'] = 'GET, POST, PATCH, DELETE, OPTIONS';
    headers['Access-Control-Allow-Headers'] = 'Content-Type, Authorization';
  }
  res.writeHead(statusCode, headers);
  res.end(JSON.stringify(data));
}

function parseJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => {
      body += chunk;
      if (body.length > 2 * 1024 * 1024) {
        reject(new Error('Payload too large'));
      }
    });
    req.on('end', () => {
      if (!body) return resolve({});
      try {
        resolve(JSON.parse(body));
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

export function createDashboardServer(options = {}) {
  const sseClients = new Set();
  const env = options.env || process.env;
  const telemetry = options.telemetry || createTelemetryClient({ env });
  const allowedEmails = parseAllowedEmails(options.allowedEmails ?? env.GOOFISH_ALLOWED_EMAILS ?? '');
  const allowWildcardCors = allowedEmails.size === 0;
  const startedAt = Date.now();
  const replyJson = (res, statusCode, data) => sendJson(res, statusCode, data, { cors: allowWildcardCors });

  // Official Channel Console: dependency-injectable service (fake fetch / env / clock)
  // so tests and E2E never touch open.goofish.pro. Credentials remain env-only.
  const officialService = options.officialService || createOfficialService({
    db: options.db,
    env: options.officialEnv || env,
    fetchImpl: options.officialFetchImpl,
    now: options.officialNow,
    timeoutMs: options.officialTimeoutMs,
    client: options.officialClient,
  });
  if (officialService && typeof officialService.init === 'function') {
    officialService.init();
  } else {
    initOfficialSchema();
  }

  // Wire SQLite DB mutations to SSE broadcast
  const onMutation = (evt) => {
    const dataStr = `data: ${JSON.stringify(evt)}\n\n`;
    for (const client of sseClients) {
      try {
        client.write(dataStr);
      } catch (e) {
        sseClients.delete(client);
      }
    }
  };
  dbEmitter.on('mutation', onMutation);

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = reqUrl.pathname;
    const method = req.method;

    // 0-DB Liveness Endpoint (safe for 24/7 health monitoring without touching SQLite)
    if ((pathname === '/health' || pathname === '/healthz') && (method === 'GET' || method === 'HEAD')) {
      const payload = {
        ok: true,
        status: 'ok',
        service: 'goofish-ops',
        version: PKG_VERSION,
        db_touched: false,
        uptime_sec: Math.floor((Date.now() - startedAt) / 1000),
        access_guard_enabled: allowedEmails.size > 0,
        telemetry: telemetry.status(),
        server_time: new Date().toISOString(),
      };
      if (method === 'HEAD') {
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-cache, no-store, must-revalidate',
        });
        return res.end();
      }
      return replyJson(res, 200, payload);
    }

    // Handle CORS preflight
    if (method === 'OPTIONS') {
      // Official channel API and guarded deployments are same-origin only.
      if (!allowWildcardCors || pathname === '/api/official' || pathname.startsWith('/api/official/')) {
        res.writeHead(204, { 'Cache-Control': 'no-store' });
        return res.end();
      }
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization',
      });
      return res.end();
    }

    // Optional App-Layer Identity Guard (defense-in-depth behind Cloudflare Access)
    if (allowedEmails.size > 0) {
      const cfEmail = String(req.headers['cf-access-authenticated-user-email'] || '').trim().toLowerCase();
      if (!cfEmail || !allowedEmails.has(cfEmail)) {
        telemetry.emitHyperdxLog(
          'access_denied',
          {
            category: 'security.authz',
            pathname,
            method,
            has_email_header: Boolean(cfEmail),
          },
          'WARN'
        ).catch(() => {});

        if (pathname.startsWith('/api/') || pathname === '/health/detailed') {
          return replyJson(res, 403, {
            ok: false,
            success: false,
            error: 'Forbidden: authorized operator email required',
          });
        }
        res.writeHead(403, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        return res.end(
          '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>403 Forbidden</title></head>' +
          '<body style="font-family:system-ui,-apple-system,sans-serif;background:#0b1120;color:#e2e8f0;display:grid;place-items:center;min-height:100vh;margin:0">' +
          '<div style="text-align:center;padding:32px;border:1px solid rgba(148,163,184,0.2);border-radius:12px;background:#111827">' +
          '<h1 style="margin:0 0 8px;font-size:20px">403 Forbidden</h1>' +
          '<p style="margin:0;color:#94a3b8;font-size:14px">仅授权账号可访问此控制台。</p></div></body></html>'
        );
      }
    }

    try {
      // Detailed Health Check (authenticated; DB check only on explicit ?check_db=1)
      if (pathname === '/health/detailed' && method === 'GET') {
        const checkDb = reqUrl.searchParams.get('check_db') === '1';
        let dbSummary = null;
        if (checkDb) {
          const dbStats = getDbStats();
          const tasks = queryMonitoringTasks();
          dbSummary = {
            ...dbStats,
            total_tasks: tasks.length,
          };
        }
        return replyJson(res, 200, {
          ok: true,
          status: 'ok',
          service: 'goofish-ops',
          version: PKG_VERSION,
          db_touched: checkDb,
          sse_clients: sseClients.size,
          db: dbSummary,
          telemetry: telemetry.status(),
          server_time: new Date().toISOString(),
        });
      }

      // Same-Origin Telemetry Ingest (keeps HyperDX/Sentry ingest keys server-side)
      if (pathname === '/api/telemetry/action' && method === 'POST') {
        if (!isSameOriginRequest(req)) {
          return replyJson(res, 403, { ok: false, error: 'Cross-origin telemetry rejected' });
        }
        const body = await parseJsonBody(req);
        const action = String(body.action || 'ui_action').slice(0, 120);
        const category = String(body.category || 'ui.action').slice(0, 80);
        const params = body.params && typeof body.params === 'object' ? body.params : {};
        await telemetry.trackAction(action, { ...params, source: 'browser' }, category);
        return replyJson(res, 200, { ok: true });
      }

      if (pathname === '/api/telemetry/error' && method === 'POST') {
        if (!isSameOriginRequest(req)) {
          return replyJson(res, 403, { ok: false, error: 'Cross-origin telemetry rejected' });
        }
        const body = await parseJsonBody(req);
        const errObj = new Error(String(body.message || 'Client runtime error').slice(0, 500));
        errObj.name = String(body.name || 'ClientError').slice(0, 80);
        const report = await telemetry.reportHandledError(errObj, {
          platform: 'javascript',
          source: String(body.source || 'browser').slice(0, 80),
          url: String(body.url || ''),
          stack: String(body.stack || ''),
          extra: body.extra && typeof body.extra === 'object' ? body.extra : {},
        });
        return replyJson(res, 200, {
          ok: true,
          event_id: report.sentry?.event_id || null,
          sentry_sent: Boolean(report.sentry?.sent),
          hyperdx_sent: Boolean(report.hyperdx?.sent),
        });
      }

      // 0. Official Channel Console API (/api/official/*): same-origin, envelope responses.
      //    Its handler owns its own error envelope and never emits wildcard CORS.
      if (pathname === '/api/official' || pathname.startsWith('/api/official/')) {
        await handleOfficialRequest({ req, res, url: reqUrl, method, service: officialService, pathname });
        return;
      }

      // 1. SSE Real-Time Event Stream
      if (pathname === '/api/events' && method === 'GET') {
        const sseHeaders = {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-store, no-transform',
          'Connection': 'keep-alive',
          'X-Accel-Buffering': 'no',
        };
        if (allowWildcardCors) {
          sseHeaders['Access-Control-Allow-Origin'] = '*';
        }
        res.writeHead(200, sseHeaders);
        res.write(`data: ${JSON.stringify({ type: 'connected', timestamp: new Date().toISOString() })}\n\n`);
        sseClients.add(res);

        const keepAlive = setInterval(() => {
          try {
            res.write(': ping\n\n');
          } catch (e) {
            clearInterval(keepAlive);
            sseClients.delete(res);
          }
        }, 15000);

        req.on('close', () => {
          clearInterval(keepAlive);
          sseClients.delete(res);
        });
        return;
      }

      // 2. REST API: Statistics
      if (pathname === '/api/stats' && method === 'GET') {
        const dbStats = getDbStats();
        const tasks = queryMonitoringTasks();
        const activeTasks = tasks.filter(t => t.status === 'active').length;
        const pausedTasks = tasks.filter(t => t.status === 'paused').length;
        const alertingTasks = tasks.filter(t => t.status === 'alerting').length;
        const staleAlertingTasks = tasks.filter(t => {
          if (t.status !== 'alerting') return false;
          const ev = getTaskEvidence(t, { limit: 1 });
          return ev?.evidence?.freshness === 'stale';
        }).length;
        const totalSpotted = tasks.reduce((sum, t) => sum + (t.total_spotted_count || 0), 0);
        const totalBelowTarget = tasks.reduce((sum, t) => sum + (t.below_target_count || 0), 0);

        return replyJson(res, 200, {
          success: true,
          stats: {
            ...dbStats,
            total_tasks: tasks.length,
            active_tasks: activeTasks,
            paused_tasks: pausedTasks,
            alerting_tasks: alertingTasks,
            stale_alerting_tasks: staleAlertingTasks,
            total_spotted: totalSpotted,
            total_below_target: totalBelowTarget,
            server_time: new Date().toISOString(),
          }
        });
      }

      // 3. REST API: Tasks (List & Create)
      if (pathname === '/api/tasks') {
        if (method === 'GET') {
          const status = reqUrl.searchParams.get('status') || null;
          const keyword = reqUrl.searchParams.get('keyword') || null;
          const category = reqUrl.searchParams.get('category') || null;
          const tasks = queryMonitoringTasks({ status, keyword, category }).map((task) => {
            const ev = getTaskEvidence(task, { limit: 1 });
            return { ...task, evidence: ev?.evidence || null };
          });
          return replyJson(res, 200, { success: true, count: tasks.length, tasks });
        }

        if (method === 'POST') {
          const body = await parseJsonBody(req);
          const rawKeyword = String(body.keyword || '').trim();
          if (!rawKeyword) {
            return replyJson(res, 400, { success: false, error: '关键词不能为空 (keyword is required)' });
          }

          const spec = getProductSpec(body.category || rawKeyword);
          const category = body.category ? String(body.category).trim() : (spec ? spec.category : inferCategory({ keyword: rawKeyword }));
          const targetPrice = parseFloat(body.target_price) || 0;
          const priceFloor = parseFloat(body.price_floor) || (spec ? spec.priceFloor : 0);
          const maxPrice = parseFloat(body.max_price) || 0;

          const taskData = {
            keyword: rawKeyword,
            category,
            target_price: targetPrice,
            price_floor: priceFloor,
            max_price: maxPrice,
            require_keywords: body.require_keywords ? String(body.require_keywords).trim() : '',
            exclude_keywords: body.exclude_keywords ? String(body.exclude_keywords).trim() : '',
            interval_sec: Math.max(60, Number(body.interval_sec) || 1800),
            webhook_url: body.webhook_url ? String(body.webhook_url).trim() : '',
            notes: body.notes ? String(body.notes).trim() : '',
            status: body.status || 'active',
          };

          const created = saveMonitoringTask(taskData);
          telemetry.trackAction('task_created', { task_id: created.task_id, category, target_price: targetPrice }, 'ops.task');
          return replyJson(res, 201, { success: true, task: created });
        }
      }

      // 4. REST API: Single Task Actions (Evidence, Read-only Local Reconcile, Update, Delete)
      const taskMatch = pathname.match(/^\/api\/tasks\/([^/]+)(?:\/([^/]+))?$/);
      if (taskMatch) {
        const taskId = decodeURIComponent(taskMatch[1]);
        const subAction = taskMatch[2];

        // Read-only alert evidence and observation timeline
        if (subAction === 'evidence' && method === 'GET') {
          const limit = Math.max(1, Math.min(Number(reqUrl.searchParams.get('limit')) || 500, 1000));
          const result = getTaskEvidence(taskId, { limit });
          if (!result) return replyJson(res, 404, { success: false, error: '任务不存在' });
          return replyJson(res, 200, {
            success: true,
            task: result.task,
            evidence: result.evidence,
            records: result.records,
            history_count: result.history_count,
            returned_history: result.returned_history,
            history_truncated: result.history_truncated,
          });
        }

        // Read-only local SQLite cache reconcile (never hits Goofish, never mutates history/counts/last_checked_at)
        if (subAction === 'scan' && method === 'POST') {
          const task = getMonitoringTask(taskId);
          if (!task) return replyJson(res, 404, { success: false, error: '任务不存在' });

          const candidates = queryCandidates({ category: task.category, keyword: task.keyword, limit: 50 });
          const customExclude = task.exclude_keywords
            ? String(task.exclude_keywords).split(/[,，]/).map(s => s.trim()).filter(Boolean)
            : [];
          const customRequire = task.require_keywords
            ? String(task.require_keywords).split(/[,，]/).map(s => s.trim()).filter(Boolean)
            : [];

          let qualifiedCount = 0;
          let matchedBelowTarget = 0;
          let lowestCached = null;
          const matches = [];

          for (const c of candidates) {
            const ev = explainCandidateEvaluation({
              title: c.title,
              price: c.price_num || c.price,
              description: c.defect_notes || '',
              category: task.category || c.category,
              customExclude,
              customRequire,
              targetPrice: task.target_price,
              priceFloor: task.price_floor,
            });
            if (ev.verdict === 'REJECT_ACCESSORY' || ev.verdict === 'REJECT_PRICE_FLOOR') continue;
            qualifiedCount++;
            const priceNum = Number(c.price_num) || 0;
            if (priceNum > 0 && (lowestCached === null || priceNum < lowestCached)) {
              lowestCached = priceNum;
            }
            if (ev.verdict === 'TRIGGER_ALERT') {
              matchedBelowTarget++;
              matches.push({
                item_id: c.item_id,
                title: c.title,
                price: c.price,
                price_num: priceNum,
                item_url: c.item_url,
                seller: c.seller,
                verdict: ev.verdict,
              });
            }
          }

          const taskEvidence = getTaskEvidence(task, { limit: 1 });
          telemetry.trackAction('task_local_reconciled', { task_id: taskId, candidates_checked: candidates.length, below_target_candidates: matchedBelowTarget, persisted: false }, 'ops.task');
          return replyJson(res, 200, {
            success: true,
            mode: 'local_cache_only',
            remote_scan: false,
            persisted: false,
            task: { ...task, evidence: taskEvidence?.evidence || null },
            scan_summary: {
              mode: 'local_cache_only',
              remote_scan: false,
              persisted: false,
              candidates_checked: candidates.length,
              qualified_candidates: qualifiedCount,
              matched_below_target: matchedBelowTarget,
              new_alerts: matchedBelowTarget,
              lowest_cached: lowestCached,
              lowest_spotted: lowestCached ?? (task.current_low_price || 0),
              checked_at: new Date().toISOString(),
              matches,
            },
          });
        }

        if (method === 'PATCH') {
          const updates = await parseJsonBody(req);
          const updated = updateMonitoringTask(taskId, updates);
          if (!updated) return replyJson(res, 404, { success: false, error: '任务不存在' });
          telemetry.trackAction('task_updated', { task_id: taskId, status: updated.status }, 'ops.task');
          return replyJson(res, 200, { success: true, task: updated });
        }

        if (method === 'DELETE') {
          const ok = deleteMonitoringTask(taskId);
          if (!ok) return replyJson(res, 404, { success: false, error: '任务不存在' });
          telemetry.trackAction('task_deleted', { task_id: taskId }, 'ops.task');
          return replyJson(res, 200, { success: true, task_id: taskId });
        }
      }

      // 5. REST API: Candidates
      if (pathname === '/api/candidates' && method === 'GET') {
        const category = reqUrl.searchParams.get('category') || '';
        const keyword = reqUrl.searchParams.get('keyword') || '';
        const minPrice = reqUrl.searchParams.get('min_price') || null;
        const maxPrice = reqUrl.searchParams.get('max_price') || null;
        const sort = reqUrl.searchParams.get('sort') || 'price_asc';
        const limit = Math.min(Number(reqUrl.searchParams.get('limit')) || 50, 200);

        const candidates = queryCandidates({ category, keyword, minPrice, maxPrice, sort, limit });
        return replyJson(res, 200, { success: true, count: candidates.length, candidates });
      }

      // 6. REST API: Price History & Summary Stats
      if (pathname === '/api/history' && method === 'GET') {
        const taskId = reqUrl.searchParams.get('task_id') || '';
        const keyword = reqUrl.searchParams.get('keyword') || '';
        const category = reqUrl.searchParams.get('category') || '';
        const targetPrice = parseFloat(reqUrl.searchParams.get('target_price')) || 0;
        const spikesOnly = reqUrl.searchParams.get('spikes_only') === 'true';
        const limit = Math.min(Number(reqUrl.searchParams.get('limit')) || 50, 200);

        const records = queryPriceHistory({
          task_id: taskId || null,
          keyword: keyword || null,
          category: category || null,
          is_below_target: spikesOnly ? true : null,
          limit,
        });

        const summary = getPriceHistorySummary({
          task_id: taskId || null,
          keyword,
          category,
          target_price: targetPrice,
        });

        return replyJson(res, 200, {
          success: true,
          count: records.length,
          summary,
          records,
        });
      }

      // 7. REST API: Rules ("能读")
      if (pathname === '/api/rules' && method === 'GET') {
        const catalogList = [];
        for (const [key, spec] of PRODUCT_CATALOG.entries()) {
          catalogList.push({
            id: key,
            category: spec.category,
            archetype: spec.archetype,
            default_query: spec.defaultQuery,
            price_floor: spec.priceFloor,
            description: spec.description || '',
            aliases: spec.aliases || [],
          });
        }
        return replyJson(res, 200, { success: true, catalog: catalogList });
      }

      // 8. REST API: Diagnostic Engine ("能试" - 统一 SSOT 契约调用)
      if (pathname === '/api/diagnose' && method === 'POST') {
        const body = await parseJsonBody(req);
        const evalResult = explainCandidateEvaluation({
          title: body.title,
          price: body.price,
          description: body.description,
          category: body.category,
          customExclude: body.exclude ? String(body.exclude).split(/[,，]/).map(s => s.trim()).filter(Boolean) : [],
          customRequire: body.require ? String(body.require).split(/[,，]/).map(s => s.trim()).filter(Boolean) : [],
          targetPrice: body.target_price || body.targetPrice,
          priceFloor: body.price_floor,
        });

        telemetry.trackAction('rule_diagnosed', { category: evalResult.category, verdict: evalResult.verdict, price: evalResult.price }, 'ops.inspector');
        return replyJson(res, 200, {
          success: true,
          input: {
            title: evalResult.title,
            price: evalResult.price,
            category: evalResult.category,
            target_price: parseFloat(body.target_price) || (body.targetPrice ? parseFloat(body.targetPrice) : 0),
            price_floor: evalResult.price_floor,
          },
          verdict: evalResult.verdict,
          verdict_badge: evalResult.verdict_badge,
          action: evalResult.action,
          trace: evalResult.trace,
          low_price_assessment: evalResult.low_price_assessment,
          explanation: evalResult.explanation,
        });
      }

      // 9. REST API: Notion Sync Bridge
      if (pathname === '/api/notion/sync' && method === 'POST') {
        const body = await parseJsonBody(req).catch(() => ({}));
        const syncResult = await syncWithNotion(body);
        telemetry.trackAction('notion_synced', {
          pulled: syncResult.pulled_from_notion || 0,
          pushed: syncResult.pushed_new_to_notion || 0,
          updated: syncResult.updated_in_notion || 0,
          duration_ms: syncResult.duration_ms || 0,
        }, 'ops.notion');
        return replyJson(res, 200, syncResult);
      }

      // 10. Static File Serving (Web UI)
      // /official serves the Official Channel Console SPA (web/official.html).
      let filePath;
      if (pathname === '/official' || pathname === '/official/') {
        filePath = path.join(WEB_DIR, 'official.html');
      } else {
        filePath = path.join(WEB_DIR, pathname === '/' ? 'index.html' : pathname);
      }
      
      // Prevent directory traversal
      if (!filePath.startsWith(WEB_DIR)) {
        res.writeHead(403);
        return res.end('Forbidden');
      }

      if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
        const ext = path.extname(filePath).toLowerCase();
        const mimeTypes = {
          '.html': 'text/html; charset=utf-8',
          '.css': 'text/css; charset=utf-8',
          '.js': 'application/javascript; charset=utf-8',
          '.json': 'application/json; charset=utf-8',
          '.png': 'image/png',
          '.svg': 'image/svg+xml',
          '.ico': 'image/x-icon',
        };
        const contentType = mimeTypes[ext] || 'application/octet-stream';
        res.writeHead(200, {
          'Content-Type': contentType,
          'Cache-Control': 'no-cache',
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'strict-origin-when-cross-origin',
        });
        fs.createReadStream(filePath).pipe(res);
        return;
      }

      // Fallback 404
      replyJson(res, 404, { success: false, error: `Route not found: ${method} ${pathname}` });
    } catch (err) {
      console.error('Dashboard Server Error:', err);
      telemetry.reportHandledError(err, { route: pathname, method, source: 'http.server' });
      replyJson(res, 500, { success: false, error: err.message });
    }
  });

  return {
    server,
    listen(port = 3838, host = '127.0.0.1') {
      return new Promise((resolve) => {
        server.listen(port, host, () => {
          const addr = server.address();
          resolve(addr);
        });
      });
    },
    close() {
      return new Promise((resolve) => {
        dbEmitter.removeListener('mutation', onMutation);
        for (const client of sseClients) {
          try { client.end(); } catch (e) {}
        }
        sseClients.clear();
        server.close(resolve);
      });
    }
  };
}

export async function startDashboardServer(options = {}) {
  const port = Number(options.port) || Number(process.env.PORT) || 3838;
  const host = options.host || '127.0.0.1';
  const dashboard = createDashboardServer(options);
  const addr = await dashboard.listen(port, host);
  const url = `http://${host}:${addr.port}`;
  console.log(`\n🚀 闲鱼生产级价格监控与捡漏管理平台已启动:`);
  console.log(`🌐 访问地址: ${url}`);
  console.log(`📊 离线知识库: SQLite WAL 模式 (本地单一事实来源)`);
  console.log(`📡 实时订阅: Server-Sent Events (SSE) 已挂载\n`);
  return { dashboard, url, port: addr.port };
}
