/**
 * HTTP routing for the Official Channel Console API.
 *
 * - All responses use the envelope {ok:true,data} / {ok:false,error:{code,message,details?}}.
 * - No permissive CORS headers are ever emitted on /api/official/* (same-origin only).
 * - Every non-GET request (except OPTIONS preflight, which is answered without
 *   CORS headers) must carry `X-Official-Console: 1`.
 * - A cross-origin `Origin` header is rejected; `sec-fetch-site: cross-site` too.
 * - Exported `handleOfficialRequest` returns true when it handled the request.
 *   The caller (src/server.js) only routes /api/official* here, so old routes keep
 *   their existing behavior and wildcard CORS untouched.
 */

import { OfficialError } from './util.js';

const MAX_BODY_BYTES = 2 * 1024 * 1024;

function baseHeaders() {
  return {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store, no-cache, must-revalidate',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'same-origin',
  };
}

export function sendOfficialJson(res, status, payload) {
  if (res.headersSent) return;
  res.writeHead(status, baseHeaders());
  res.end(JSON.stringify(payload));
}

export function ok(res, status, data) {
  sendOfficialJson(res, status, { ok: true, data });
}

export function fail(res, status, code, message, details) {
  const error = { code, message };
  if (details !== undefined) error.details = details;
  sendOfficialJson(res, status, { ok: false, error });
}

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  try {
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > MAX_BODY_BYTES) {
        throw new OfficialError('PAYLOAD_TOO_LARGE', '请求体过大（上限 2MB）', { httpStatus: 400 });
      }
      chunks.push(buf);
    }
  } catch (err) {
    if (err instanceof OfficialError) throw err;
    throw new OfficialError('INVALID_BODY', '读取请求体失败', { httpStatus: 400 });
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text.trim()) return {};
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new OfficialError('INVALID_JSON', '请求体不是合法 JSON', { httpStatus: 400 });
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new OfficialError('INVALID_BODY', '请求体必须是 JSON 对象', { httpStatus: 400 });
  }
  return parsed;
}

function checkSameOrigin(req) {
  const sfs = req.headers['sec-fetch-site'];
  if (typeof sfs === 'string' && sfs.toLowerCase() === 'cross-site') return false;
  const origin = req.headers.origin;
  if (origin === undefined) return true;
  const host = String(req.headers.host || '').toLowerCase();
  try {
    const u = new URL(String(origin));
    if (!u.host) return false;
    return u.host.toLowerCase() === host;
  } catch {
    return false;
  }
}

function decodeParam(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new OfficialError('VALIDATION_ERROR', '路径参数编码不合法', { httpStatus: 400 });
  }
}

function isKnownPath(pathname) {
  const patterns = [
    /^\/api\/official$/,
    /^\/api\/official\/(overview|settings|risk|audit)$/,
    /^\/api\/official\/settings\/(arm|policy-ack|partner-ack)$/,
    /^\/api\/official\/connect\/test$/,
    /^\/api\/official\/skus$/,
    /^\/api\/official\/skus\/[^/]+$/,
    /^\/api\/official\/skus\/[^/]+\/(preflight|create-live|publish-live|reconcile)$/,
    /^\/api\/official\/orders$/,
    /^\/api\/official\/orders\/sync$/,
    /^\/api\/official\/orders\/[^/]+$/,
    /^\/api\/official\/orders\/[^/]+\/(preview|reconcile|send)$/,
    /^\/api\/official\/catalog\/(categories|attributes)$/,
  ];
  return patterns.some((re) => re.test(pathname));
}

/**
 * Handle a request whose pathname starts with /api/official.
 * @returns {Promise<boolean>} true when handled.
 */
export async function handleOfficialRequest({ req, res, url, method, service, pathname: explicitPathname } = {}) {
  const pathnameRaw = explicitPathname || (url && url.pathname) || '/api/official';
  if (!(pathnameRaw === '/api/official' || pathnameRaw.startsWith('/api/official/'))) return false;
  // Normalize a trailing slash (except root) so /skus/ === /skus.
  const pathname = pathnameRaw.length > 1 ? pathnameRaw.replace(/\/+$/, '') : pathnameRaw;
  const m = method || req.method || 'GET';

  try {
    // Same-origin security: reject cross-origin callers; never emit wildcard CORS.
    if (m === 'OPTIONS') {
      res.writeHead(204, { 'Cache-Control': 'no-store' });
      res.end();
      return true;
    }
    if (!checkSameOrigin(req)) {
      fail(res, 403, 'FORBIDDEN_ORIGIN', '跨源请求被拒绝：官方通道 API 仅允许同源访问');
      return true;
    }
    if (m !== 'GET' && req.headers['x-official-console'] !== '1') {
      fail(res, 403, 'FORBIDDEN_HEADER', '缺少请求头 X-Official-Console: 1（非 GET 官方通道请求必须携带）');
      return true;
    }
    const query = url ? Object.fromEntries(url.searchParams.entries()) : {};

    /* ---------------------------- static routes ---------------------------- */
    if (m === 'GET' && pathname === '/api/official/overview') {
      return ok(res, 200, service.getOverview()), true;
    }
    if (m === 'GET' && pathname === '/api/official/settings') {
      return ok(res, 200, service.getSettings()), true;
    }
    if (m === 'PATCH' && pathname === '/api/official/settings') {
      const body = await readJsonBody(req);
      return ok(res, 200, service.patchSettings(body)), true;
    }
    if (m === 'POST' && pathname === '/api/official/settings/arm') {
      const body = await readJsonBody(req);
      return ok(res, 200, service.armWrites(body)), true;
    }
    if (m === 'POST' && pathname === '/api/official/settings/policy-ack') {
      const body = await readJsonBody(req);
      return ok(res, 200, service.acknowledgePolicy(body)), true;
    }
    if (m === 'POST' && pathname === '/api/official/settings/partner-ack') {
      const body = await readJsonBody(req);
      return ok(res, 200, service.acknowledgePartner(body)), true;
    }
    if (m === 'POST' && pathname === '/api/official/connect/test') {
      await readJsonBody(req).catch(() => ({}));
      return ok(res, 200, await service.connectTest()), true;
    }
    if (m === 'GET' && pathname === '/api/official/risk') {
      return ok(res, 200, service.getRisk()), true;
    }
    if (m === 'GET' && pathname === '/api/official/audit') {
      return ok(res, 200, service.auditList(query)), true;
    }
    if (m === 'GET' && pathname === '/api/official/catalog/categories') {
      return ok(res, 200, await service.catalogCategories(query)), true;
    }
    if (m === 'GET' && pathname === '/api/official/catalog/attributes') {
      return ok(res, 200, await service.catalogAttributes(query)), true;
    }

    /* ------------------------------- SKUs ------------------------------- */
    if (pathname === '/api/official/skus') {
      if (m === 'GET') return ok(res, 200, service.listSkus(query)), true;
      if (m === 'POST') {
        const body = await readJsonBody(req);
        return ok(res, 201, service.createSku(body)), true;
      }
    }
    let match = pathname.match(/^\/api\/official\/skus\/([^/]+)$/);
    if (match) {
      const id = decodeParam(match[1]);
      if (m === 'GET') return ok(res, 200, service.getSku(id)), true;
      if (m === 'PATCH') {
        const body = await readJsonBody(req);
        return ok(res, 200, service.updateSku(id, body)), true;
      }
      if (m === 'DELETE') {
        return ok(res, 200, service.deleteSku(id)), true;
      }
    }
    match = pathname.match(/^\/api\/official\/skus\/([^/]+)\/(preflight|create-live|publish-live|reconcile)$/);
    if (match) {
      const id = decodeParam(match[1]);
      const action = match[2];
      if (m === 'POST') {
        if (action === 'preflight') {
          await readJsonBody(req).catch(() => ({}));
          return ok(res, 200, service.preflightSku(id)), true;
        }
        const body = await readJsonBody(req);
        if (action === 'create-live') return ok(res, 200, await service.createSkuLive(id, body)), true;
        if (action === 'publish-live') return ok(res, 200, await service.publishSkuLive(id, body)), true;
        if (action === 'reconcile') return ok(res, 200, await service.reconcileSku(id)), true;
      }
    }

    /* ------------------------------ Orders ------------------------------ */
    if (pathname === '/api/official/orders') {
      if (m === 'GET') return ok(res, 200, service.listOrders(query)), true;
    }
    if (m === 'POST' && pathname === '/api/official/orders/sync') {
      const body = await readJsonBody(req).catch(() => ({}));
      return ok(res, 200, await service.syncOrders(body)), true;
    }
    match = pathname.match(/^\/api\/official\/orders\/([^/]+)$/);
    if (match && m === 'GET') {
      return ok(res, 200, service.getOrderDetail(decodeParam(match[1]))), true;
    }
    match = pathname.match(/^\/api\/official\/orders\/([^/]+)\/(preview|reconcile|send)$/);
    if (match && m === 'POST') {
      const orderNo = decodeParam(match[1]);
      const action = match[2];
      const body = await readJsonBody(req).catch(() => ({}));
      if (action === 'preview') return ok(res, 200, service.previewOrder(orderNo, body)), true;
      if (action === 'reconcile') return ok(res, 200, await service.reconcileOrder(orderNo)), true;
      if (action === 'send') return ok(res, 200, await service.sendOrder(orderNo, body)), true;
    }

    /* ------------------------------ fallback ------------------------------ */
    if (isKnownPath(pathname)) {
      fail(res, 405, 'METHOD_NOT_ALLOWED', `不支持的请求方法：${m} ${pathname}`);
    } else {
      fail(res, 404, 'NOT_FOUND', `未知的官方通道接口：${m} ${pathname}`);
    }
    return true;
  } catch (err) {
    if (err instanceof OfficialError) {
      fail(res, err.httpStatus || 400, err.code || 'ERROR', err.message, err.details);
      return true;
    }
    // Never log request bodies/headers here: only the error message.
    console.error('[official] unexpected error:', err && err.message ? err.message : String(err));
    fail(res, 500, 'INTERNAL_ERROR', '服务器内部错误');
    return true;
  }
}
