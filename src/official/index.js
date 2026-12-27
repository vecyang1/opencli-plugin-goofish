/**
 * Official Channel Console — public backend entry point.
 *
 * Quick integration:
 *   import { createDashboardServer } from './src/server.js';
 *   const dashboard = createDashboardServer({
 *     officialFetchImpl: fake.fetchImpl,   // optional; tests/E2E only (no network)
 *     officialEnv: { XIAN_GUANJIA_APP_KEY: '...', XIAN_GUANJIA_APP_SECRET: '...' },
 *     officialNow: () => Date.now(),       // optional clock injection (ms | Date | func)
 *   });
 *
 * Or build the service directly:
 *   import { createOfficialService, ensureOfficialReady } from './src/official/index.js';
 *   ensureOfficialReady();                       // create official_* tables before UI starts
 *   const svc = createOfficialService({ env, fetchImpl, now });
 *
 * Env-only credentials: XIAN_GUANJIA_APP_KEY, XIAN_GUANJIA_APP_SECRET.
 * Never real-network in tests: inject a fake fetch (see fake-upstream.js).
 */

import { getDb } from '../../clis/goofish/_db.js';
import { initOfficialSchema } from './store.js';

/** Ensure the official_* schema exists before the UI/API uses it. */
export function ensureOfficialReady(db) {
  return initOfficialSchema(db || getDb());
}

export { createOfficialService, OFFICIAL_AUDIT_ACTIONS } from './service.js';
export { handleOfficialRequest } from './routes.js';
export {
  createXianGuanjiaClient, signBody, redactForAudit, maskCards, maskCardNo,
  appCredentials, credentialStatus, XGJ_BASE_URL, CREDENTIAL_ENV_NAMES,
  SOLD_TYPE_LABELS, UpstreamError, UpstreamUnknownError, DEFAULT_TIMEOUT_MS,
} from './client.js';
export {
  validateDraft, normalizeDraftInput, buildPayload, validateSkuText, validateSourceUrl,
  BASELINE_BLOCKED_TERMS, EXTERNAL_CONTACT_BASELINE,
  ITEM_BIZ_TYPES, SP_BIZ_TYPES, STUFF_STATUSES, EXPRESS_WAYS, SERVICE_SUPPORTS,
  MAX_SOURCE_URL_LENGTH,
} from './validation.js';
export {
  initOfficialSchema, CURRENT_POLICY_VERSION, DRAFT_STATUS_LABELS,
  FULFILLMENT_STATE_LABELS, ORDER_STATUS_LABELS,
  SKU_EDITABLE_STATUSES, SKU_LIVE_STATUSES, SKU_ALL_STATUSES, FULFILLMENT_STATES_ALL,
} from './store.js';
export {
  evaluateGlobalGates, evaluateDraftGates, evaluateOrderGates,
  blockersFromGates, buildRisk, policyInfo,
} from './gates.js';
export {
  createOfficialFakeUpstream, FAKE_TEST_APP_KEY, FAKE_TEST_APP_SECRET,
} from './fake-upstream.js';
export { OfficialError, localDayBounds } from './util.js';
