#!/usr/bin/env node
/**
 * Standalone Production Entrypoint for Goofish Ops Dashboard Server.
 * Configured purely through environment variables:
 *   HOST, PORT, GOOFISH_DB, GOOFISH_DATA_DIR, GOOFISH_ALLOWED_EMAILS,
 *   SENTRY_DSN, SENTRY_ENVIRONMENT, SENTRY_RELEASE,
 *   HYPERDX_OTLP_ENDPOINT, HYPERDX_API_KEY, TELEMETRY_SERVICE_NAME, TELEMETRY_SCOPE_NAME,
 *   NOTION_TOKEN, NOTION_GOOFISH_DATABASE_ID, XIANGUANJIA_APP_KEY, XIANGUANJIA_APP_SECRET.
 */

import { startDashboardServer } from './server.js';
import { createTelemetryClient } from './telemetry.js';

const telemetry = createTelemetryClient();
const host = process.env.HOST || '127.0.0.1';
const port = Number(process.env.PORT || 3838);

const { dashboard } = await startDashboardServer({ host, port, telemetry });

telemetry.trackAction('server_started', {
  host,
  port,
  access_guard_enabled: Boolean(process.env.GOOFISH_ALLOWED_EMAILS),
}, 'system.lifecycle');

process.on('uncaughtException', async (err) => {
  console.error('[fatal] uncaughtException:', err);
  await telemetry.reportHandledError(err, { source: 'process.uncaughtException', level: 'fatal' });
  process.exit(1);
});

process.on('unhandledRejection', async (reason) => {
  console.error('[fatal] unhandledRejection:', reason);
  await telemetry.reportHandledError(
    reason instanceof Error ? reason : new Error(String(reason)),
    { source: 'process.unhandledRejection', level: 'error' }
  );
});

async function shutdown(signal) {
  console.log(`[shutdown] received ${signal}, closing server...`);
  try {
    await dashboard.close();
  } catch (err) {
    console.error('[shutdown] close error:', err);
  }
  process.exit(0);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
