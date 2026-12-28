/**
 * Zero-Dependency Dual Telemetry Module (Sentry + HyperDX OTLP)
 *
 * Invariants:
 * - Console capture stays off in HyperDX (Sentry owns crash/error reporting).
 * - Never captures raw request bodies or secrets (recursive key redaction).
 * - Every HyperDX OTLP log includes non-empty service.name & scope.name + typed attributes.
 * - Non-blocking async dispatch isolated in try/catch; never breaks request paths.
 */

import crypto from 'node:crypto';
import os from 'node:os';

const SECRET_KEY_RE = /secret|token|password|passwd|cookie|authorization|api[_-]?key|dsn|card_pwd|app_secret|credential/i;

export function scrubTelemetryData(value, depth = 0) {
  if (depth > 5) return '[truncated]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    return value.length > 500 ? `${value.slice(0, 500)}…` : value;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => scrubTelemetryData(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (SECRET_KEY_RE.test(k)) {
        out[k] = '[redacted]';
      } else {
        out[k] = scrubTelemetryData(v, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}

export function parseSentryDsn(dsn) {
  if (!dsn || typeof dsn !== 'string') return null;
  try {
    const u = new URL(dsn.trim());
    const publicKey = u.username;
    const pathParts = u.pathname.replace(/^\/+|\/+$/g, '').split('/').filter(Boolean);
    const projectId = pathParts.pop();
    if (!publicKey || !projectId) return null;
    const prefix = pathParts.length > 0 ? `/${pathParts.join('/')}` : '';
    const envelopeUrl = `${u.protocol}//${u.host}${prefix}/api/${projectId}/envelope/`;
    return {
      dsn: dsn.trim(),
      publicKey,
      projectId,
      host: u.host,
      envelopeUrl,
    };
  } catch {
    return null;
  }
}

function parseStackFrames(stackStr) {
  if (!stackStr || typeof stackStr !== 'string') return [];
  const lines = stackStr.split('\n').slice(1, 25);
  const frames = [];
  for (const rawLine of lines) {
    const line = rawLine.trim();
    const match =
      line.match(/^at\s+(.*?)\s+\((.*?):(\d+):(\d+)\)$/) ||
      line.match(/^at\s+()(.*?):(\d+):(\d+)$/);
    if (match) {
      frames.push({
        function: match[1] || '<anonymous>',
        filename: match[2],
        lineno: Number(match[3]),
        colno: Number(match[4]),
        in_app: !match[2].includes('node:internal') && !match[2].includes('node_modules'),
      });
    }
  }
  return frames.reverse();
}

function toOtlpValue(val) {
  if (typeof val === 'boolean') return { boolValue: val };
  if (typeof val === 'number' && Number.isFinite(val)) {
    return Number.isInteger(val) ? { intValue: String(val) } : { doubleValue: val };
  }
  if (typeof val === 'string') return { stringValue: val };
  return { stringValue: JSON.stringify(val) };
}

function toOtlpAttributes(obj = {}) {
  const scrubbed = scrubTelemetryData(obj);
  const attrs = [];
  if (!scrubbed || typeof scrubbed !== 'object') return attrs;
  for (const [key, value] of Object.entries(scrubbed)) {
    if (value === undefined || value === null) continue;
    attrs.push({ key: String(key), value: toOtlpValue(value) });
  }
  return attrs;
}

export function createTelemetryClient(options = {}) {
  const env = options.env || process.env;
  const fetchImpl = options.fetchImpl || globalThis.fetch;

  const serviceName = (options.serviceName || env.TELEMETRY_SERVICE_NAME || 'goofish-ops').trim() || 'goofish-ops';
  const scopeName = (options.scopeName || env.TELEMETRY_SCOPE_NAME || 'goofish-ops-server').trim() || 'goofish-ops-server';
  const environment = (options.environment || env.SENTRY_ENVIRONMENT || env.NODE_ENV || 'production').trim();
  const release = (options.release || env.SENTRY_RELEASE || 'goofish-ops@1.10.0').trim();

  const sentryConfig = parseSentryDsn(options.sentryDsn ?? env.SENTRY_DSN ?? '');
  const hyperdxEndpoint = String(options.hyperdxEndpoint ?? env.HYPERDX_OTLP_ENDPOINT ?? '').trim();
  const hyperdxApiKey = String(options.hyperdxApiKey ?? env.HYPERDX_API_KEY ?? '').trim();

  function status() {
    return {
      service_name: serviceName,
      scope_name: scopeName,
      environment,
      release,
      sentry_configured: Boolean(sentryConfig),
      hyperdx_configured: Boolean(hyperdxEndpoint),
    };
  }

  async function sendSentryEvent(eventPayload) {
    if (!sentryConfig || typeof fetchImpl !== 'function') {
      return { sent: false, reason: 'not_configured' };
    }
    const eventId = crypto.randomBytes(16).toString('hex');
    const nowIso = new Date().toISOString();
    const fullEvent = {
      event_id: eventId,
      timestamp: nowIso,
      environment,
      release,
      server_name: os.hostname(),
      ...eventPayload,
      tags: {
        service: serviceName,
        ...(eventPayload.tags || {}),
      },
      extra: scrubTelemetryData(eventPayload.extra || {}),
    };

    const envelopeHeader = JSON.stringify({
      event_id: eventId,
      sent_at: nowIso,
      dsn: sentryConfig.dsn,
    });
    const itemHeader = JSON.stringify({ type: 'event', content_type: 'application/json' });
    const body = `${envelopeHeader}\n${itemHeader}\n${JSON.stringify(fullEvent)}\n`;

    const authHeader = `Sentry sentry_version=7, sentry_client=goofish-ops/1.0, sentry_key=${sentryConfig.publicKey}`;
    try {
      const res = await fetchImpl(sentryConfig.envelopeUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-sentry-envelope',
          'X-Sentry-Auth': authHeader,
        },
        body,
        signal: AbortSignal.timeout(4000),
      });
      return { sent: res.ok, status: res.status, event_id: eventId };
    } catch (err) {
      return { sent: false, error: err.message, event_id: eventId };
    }
  }

  async function captureException(err, context = {}) {
    const errorObj = err instanceof Error ? err : new Error(String(err || 'Unknown error'));
    const platform = context.platform || 'node';
    const frames = parseStackFrames(context.stack || errorObj.stack || '');
    return sendSentryEvent({
      platform,
      level: context.level || 'error',
      exception: {
        values: [
          {
            type: context.errorType || errorObj.name || 'Error',
            value: String(errorObj.message || 'Unhandled error').slice(0, 500),
            stacktrace: frames.length > 0 ? { frames } : undefined,
          },
        ],
      },
      request: context.url ? { url: String(context.url), method: context.method || 'GET' } : undefined,
      tags: {
        source: context.source || 'server',
        ...(context.tags || {}),
      },
      extra: context.extra || {},
    });
  }

  async function captureMessage(message, level = 'info', context = {}) {
    return sendSentryEvent({
      platform: context.platform || 'node',
      level,
      message: { formatted: String(message || '').slice(0, 500) },
      tags: {
        source: context.source || 'server',
        ...(context.tags || {}),
      },
      extra: context.extra || {},
    });
  }

  async function emitHyperdxLog(actionName, attributes = {}, severityText = 'INFO') {
    if (!hyperdxEndpoint || typeof fetchImpl !== 'function') {
      return { sent: false, reason: 'not_configured' };
    }
    const sevMap = { DEBUG: 5, INFO: 9, WARN: 13, ERROR: 17, FATAL: 21 };
    const sev = String(severityText || 'INFO').toUpperCase();
    const severityNumber = sevMap[sev] || 9;
    const nowNs = String(BigInt(Date.now()) * 1000000n);
    const scrubbedAttrs = scrubTelemetryData({
      action: String(actionName || 'event'),
      ...attributes,
    });

    const payload = {
      resourceLogs: [
        {
          resource: {
            attributes: toOtlpAttributes({
              'service.name': serviceName,
              'service.version': release,
              'deployment.environment': environment,
            }),
          },
          scopeLogs: [
            {
              scope: {
                name: scopeName,
                version: '1.0.0',
              },
              logRecords: [
                {
                  timeUnixNano: nowNs,
                  observedTimeUnixNano: nowNs,
                  severityNumber,
                  severityText: sev,
                  body: {
                    stringValue: JSON.stringify({
                      action: String(actionName || 'event'),
                      ...scrubbedAttrs,
                    }),
                  },
                  attributes: toOtlpAttributes(scrubbedAttrs),
                },
              ],
            },
          ],
        },
      ],
    };

    const headers = { 'Content-Type': 'application/json' };
    if (hyperdxApiKey) {
      headers.authorization = hyperdxApiKey;
    }

    try {
      const res = await fetchImpl(hyperdxEndpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(4000),
      });
      return { sent: res.ok, status: res.status };
    } catch (err) {
      return { sent: false, error: err.message };
    }
  }

  function trackAction(actionName, params = {}, category = 'user.action') {
    const p = emitHyperdxLog(actionName, { category, ...params }, 'INFO');
    p.catch(() => {});
    return p;
  }

  function trackSettingChange(setting, oldValue, newValue, extra = {}) {
    return trackAction(
      'setting_changed',
      { setting, oldValue, newValue, ...extra },
      'user.settings'
    );
  }

  function reportHandledError(err, context = {}) {
    const errorObj = err instanceof Error ? err : new Error(String(err || 'Unknown error'));
    const sentryPromise = captureException(errorObj, context).catch(() => ({ sent: false }));
    const hdxPromise = emitHyperdxLog(
      'handled_error',
      {
        category: context.category || 'error',
        source: context.source || 'server',
        error_name: errorObj.name || 'Error',
        error_message: String(errorObj.message || '').slice(0, 300),
        route: context.route || context.url || '',
        ...(context.extra || {}),
      },
      'ERROR'
    ).catch(() => ({ sent: false }));
    return Promise.all([sentryPromise, hdxPromise]).then(([sentry, hyperdx]) => ({
      sentry,
      hyperdx,
    }));
  }

  return {
    status,
    captureException,
    captureMessage,
    emitHyperdxLog,
    trackAction,
    trackSettingChange,
    reportHandledError,
  };
}
