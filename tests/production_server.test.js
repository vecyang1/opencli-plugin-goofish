import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'goofish-prod-test-'));
const testDbPath = path.join(tmpDir, 'test_prod.db');
process.env.GOOFISH_DB = testDbPath;

import { createDashboardServer } from '../src/server.js';
import { createTelemetryClient, parseSentryDsn, scrubTelemetryData } from '../src/telemetry.js';

test('Production Hardening, 0-DB Health, Email Guard & Dual Telemetry Suite', async (t) => {
  const capturedRequests = [];
  const fakeFetch = async (url, init) => {
    capturedRequests.push({
      url: String(url),
      method: init?.method || 'GET',
      headers: init?.headers || {},
      body: init?.body || '',
    });
    return { ok: true, status: 200, text: async () => '{}' };
  };

  const telemetry = createTelemetryClient({
    sentryDsn: 'https://abc123key@o123456.ingest.sentry.io/987654',
    hyperdxEndpoint: 'http://127.0.0.1:19503/v1/logs',
    hyperdxApiKey: 'test-hdx-secret-key',
    serviceName: 'goofish-ops-test',
    scopeName: 'goofish-test-scope',
    environment: 'test',
    fetchImpl: fakeFetch,
  });

  const dashboard = createDashboardServer({
    allowedEmails: 'owner@example.com',
    telemetry,
  });
  const addr = await dashboard.listen(0, '127.0.0.1');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  t.after(async () => {
    await dashboard.close();
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  });

  await t.test('1. parseSentryDsn & scrubTelemetryData protect sensitive fields', () => {
    const parsed = parseSentryDsn('https://abc123key@o123456.ingest.sentry.io/987654');
    assert.equal(parsed.envelopeUrl, 'https://o123456.ingest.sentry.io/api/987654/envelope/');
    assert.equal(parsed.publicKey, 'abc123key');
    assert.equal(parsed.projectId, '987654');
    assert.equal(parseSentryDsn('not-a-dsn'), null);

    const scrubbed = scrubTelemetryData({
      action: 'test',
      api_key: 'super-secret',
      nested: { authorization: 'Bearer 123', app_secret: 'xyz', ok: 42 },
    });
    assert.equal(scrubbed.api_key, '[redacted]');
    assert.equal(scrubbed.nested.authorization, '[redacted]');
    assert.equal(scrubbed.nested.app_secret, '[redacted]');
    assert.equal(scrubbed.nested.ok, 42);
  });

  await t.test('2. GET /health and /healthz return 0-DB liveness without human email header', async () => {
    const res = await fetch(`${baseUrl}/health`);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.ok, true);
    assert.equal(data.status, 'ok');
    assert.equal(data.service, 'goofish-ops');
    assert.equal(data.db_touched, false);
    assert.equal(data.access_guard_enabled, true);
    assert.equal(data.telemetry.sentry_configured, true);
    assert.equal(data.telemetry.hyperdx_configured, true);

    const headRes = await fetch(`${baseUrl}/healthz`, { method: 'HEAD' });
    assert.equal(headRes.status, 200);
  });

  await t.test('3. Email Guard rejects missing or unauthorized email with 403 across UI and API', async () => {
    const noHdrHtml = await fetch(`${baseUrl}/`);
    assert.equal(noHdrHtml.status, 403);

    const wrongEmailApi = await fetch(`${baseUrl}/api/tasks`, {
      headers: { 'Cf-Access-Authenticated-User-Email': 'stranger@example.com' },
    });
    assert.equal(wrongEmailApi.status, 403);
    const wrongJson = await wrongEmailApi.json();
    assert.equal(wrongJson.ok, false);

    const wrongOfficial = await fetch(`${baseUrl}/api/official/overview`, {
      headers: { 'Cf-Access-Authenticated-User-Email': 'stranger@example.com' },
    });
    assert.equal(wrongOfficial.status, 403);
  });

  await t.test('4. Email Guard allows authorized email (case-insensitive) and serves /health/detailed', async () => {
    const okHeaders = { 'Cf-Access-Authenticated-User-Email': 'OWNER@Example.com' };

    const resHtml = await fetch(`${baseUrl}/`, { headers: okHeaders });
    assert.equal(resHtml.status, 200);
    const html = await resHtml.text();
    assert.ok(html.includes('/telemetry.js'));

    const resTelJs = await fetch(`${baseUrl}/telemetry.js`, { headers: okHeaders });
    assert.equal(resTelJs.status, 200);

    const resDetail = await fetch(`${baseUrl}/health/detailed?check_db=1`, { headers: okHeaders });
    assert.equal(resDetail.status, 200);
    const detail = await resDetail.json();
    assert.equal(detail.ok, true);
    assert.equal(detail.db_touched, true);
    assert.equal(typeof detail.db.total_tasks, 'number');
  });

  await t.test('5. SSE /api/events sends X-Accel-Buffering: no for reverse proxies', async () => {
    const ctrl = new AbortController();
    const res = await fetch(`${baseUrl}/api/events`, {
      headers: { 'Cf-Access-Authenticated-User-Email': 'owner@example.com' },
      signal: ctrl.signal,
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-accel-buffering'), 'no');
    assert.ok((res.headers.get('content-type') || '').includes('text/event-stream'));
    ctrl.abort();
  });

  await t.test('6. Same-origin telemetry routes emit valid OTLP and Sentry envelopes', async () => {
    capturedRequests.length = 0;
    const okHeaders = {
      'Cf-Access-Authenticated-User-Email': 'owner@example.com',
      'Content-Type': 'application/json',
    };

    const actRes = await fetch(`${baseUrl}/api/telemetry/action`, {
      method: 'POST',
      headers: okHeaders,
      body: JSON.stringify({
        action: 'tab_switched',
        category: 'ui.navigation',
        params: { to: 'tab-inspector', api_key: 'should-redact' },
      }),
    });
    assert.equal(actRes.status, 200);

    const hdxReq = capturedRequests.find((r) => r.url === 'http://127.0.0.1:19503/v1/logs');
    assert.ok(hdxReq, 'HyperDX OTLP request should be sent');
    assert.equal(hdxReq.headers.authorization, 'test-hdx-secret-key');
    const otlp = JSON.parse(hdxReq.body);
    const resAttrs = otlp.resourceLogs[0].resource.attributes;
    assert.ok(resAttrs.some((a) => a.key === 'service.name' && a.value.stringValue === 'goofish-ops-test'));
    assert.equal(otlp.resourceLogs[0].scopeLogs[0].scope.name, 'goofish-test-scope');
    assert.ok(!hdxReq.body.includes('should-redact'));

    const errRes = await fetch(`${baseUrl}/api/telemetry/error`, {
      method: 'POST',
      headers: okHeaders,
      body: JSON.stringify({
        name: 'TestClientError',
        message: 'Synthetic verification error',
        source: 'unit-test',
        url: 'http://localhost/',
      }),
    });
    assert.equal(errRes.status, 200);
    const errData = await errRes.json();
    assert.equal(errData.ok, true);
    assert.equal(errData.sentry_sent, true);
    assert.equal(errData.hyperdx_sent, true);
    assert.ok(errData.event_id);

    const sentryReq = capturedRequests.find((r) => r.url.includes('/api/987654/envelope/'));
    assert.ok(sentryReq, 'Sentry envelope request should be sent');
    assert.ok(sentryReq.body.includes('Synthetic verification error'));
  });
});
