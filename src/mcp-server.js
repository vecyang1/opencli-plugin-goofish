/**
 * Zero-dependency read-only MCP (Model Context Protocol) server over stdio.
 *
 * Exposes the differentiated buyer-intelligence and evidence-audit capabilities
 * of opencli-plugin-goofish (local SQLite SSOT + contract rule engine) without
 * launching Chrome, mutating the database, or invoking any browser write actions.
 */

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

import {
  resolveDbPath,
  getDbStats,
  queryOrders,
  queryFavorites,
  queryCandidates,
  getSellerReview,
  querySellerReviews,
  queryMonitoringTasks,
  queryPriceHistory,
  getPriceHistorySummary,
  getTaskEvidence,
} from './db.js';
import {
  PRODUCT_CATALOG,
  getProductSpec,
  inferCategory,
  explainCandidateEvaluation,
} from './contract.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgVersion = (() => {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../package.json'), 'utf-8'));
    return pkg.version || '1.10.0';
  } catch {
    return '1.10.0';
  }
})();

export const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

function clampLimit(val, fallback = 50, max = 500) {
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(Math.floor(n), max);
}

function splitList(val) {
  if (Array.isArray(val)) return val.map((s) => String(s).trim()).filter(Boolean);
  if (!val) return [];
  return String(val).split(/[,，]/).map((s) => s.trim()).filter(Boolean);
}

function okResult(payload) {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
  };
}

function errResult(message) {
  return {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify({ ok: false, error: String(message) }) }],
  };
}

export const TOOLS = [
  {
    name: 'xy_stats',
    description: 'Read-only SQLite SSOT summary (orders, favorites, candidates, reviews, monitoring tasks, stale_alerting_tasks, and DB path).',
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'xy_orders',
    description: 'Query local SQLite SSOT buyer order history (offline, read-only).',
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Optional keyword filter matching title/seller/order_id.' },
        status: { type: 'string', description: 'Optional order status filter.' },
        limit: { type: 'integer', minimum: 1, maximum: 500, default: 50 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'xy_favorites',
    description: 'Query local SQLite SSOT saved favorites and recorded price drops (offline, read-only).',
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Optional keyword filter.' },
        limit: { type: 'integer', minimum: 1, maximum: 500, default: 50 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'xy_candidates',
    description: 'Query local SQLite SSOT candidate pool joined with seller_reviews status and multi-image defect notes (offline, read-only).',
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        keyword: { type: 'string', description: 'Optional keyword filter.' },
        category: { type: 'string', description: 'Optional normalized category (e.g. nexg2_nylon, ugreen_hub).' },
        min_price: { type: 'number', description: 'Minimum price filter (CNY).' },
        max_price: { type: 'number', description: 'Maximum price filter (CNY).' },
        exclude_ghosted: { type: 'boolean', default: false, description: 'Exclude ghosted/unfit sellers.' },
        exclude_accessories: { type: 'boolean', default: true, description: 'Filter out accessory/noise titles.' },
        sort: { type: 'string', enum: ['price_asc', 'price_desc', 'time_desc'], default: 'price_asc' },
        limit: { type: 'integer', minimum: 1, maximum: 200, default: 50 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'xy_reviews',
    description: 'Query seller communication review records from SQLite SSOT (responsive / ghosted / unfit / unknown).',
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        seller: { type: 'string', description: 'Exact seller nickname lookup.' },
        status: { type: 'string', enum: ['responsive', 'ghosted', 'unfit', 'unknown'] },
        limit: { type: 'integer', minimum: 1, maximum: 200, default: 50 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'xy_pick',
    description: 'Read-only local candidate selection and rule-filtered ranking from SQLite SSOT (never opens Chrome).',
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', description: 'Product keyword or preset slug (e.g. nexg2_nylon, ugreen_hub, baseus_picogo_67w).' },
        category: { type: 'string', description: 'Explicit category override.' },
        require: { type: 'string', description: 'Comma-separated required keywords.' },
        exclude: { type: 'string', description: 'Comma-separated excluded keywords.' },
        min_price: { type: 'number', description: 'Minimum price filter (CNY).' },
        max_price: { type: 'number', description: 'Maximum price filter (CNY).' },
        target_price: { type: 'number', description: 'Optional alert target price (CNY).' },
        exclude_ghosted: { type: 'boolean', default: true },
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'xy_explain',
    description: 'Run the 4-step contract evaluation pipeline (accessory filter, category alignment, price floor, target-price spike) on a title or cached item_id.',
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', description: 'Item title or 10-16 digit item_id in SQLite SSOT.' },
        price: { type: 'number', description: 'Listing price in CNY.' },
        description: { type: 'string', description: 'Optional listing description or defect notes.' },
        category: { type: 'string', description: 'Optional category override.' },
        target_price: { type: 'number', description: 'Optional bargain alert target price in CNY.' },
        price_floor: { type: 'number', description: 'Optional floor price override in CNY.' },
        exclude: { type: 'string', description: 'Comma-separated excluded keywords.' },
        require: { type: 'string', description: 'Comma-separated required keywords.' },
      },
      required: ['target'],
      additionalProperties: false,
    },
  },
  {
    name: 'xy_tasks',
    description: 'List monitoring tasks enriched with read-only evidence freshness, observation batches, single-snapshot flag, and source_url.',
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['active', 'paused', 'alerting'] },
        keyword: { type: 'string' },
        category: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 200, default: 100 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'xy_watch_evidence',
    description: 'Inspect watch alert evidence and timeline for a task_id (distinguishing single snapshot vs multi-batch span and staleness), or query filtered price_history.',
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: 'Monitoring task ID for full evidence report.' },
        keyword: { type: 'string', description: 'Fallback price_history keyword filter when task_id is omitted.' },
        category: { type: 'string', description: 'Fallback price_history category filter when task_id is omitted.' },
        spikes_only: { type: 'boolean', default: false },
        limit: { type: 'integer', minimum: 1, maximum: 500, default: 100 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'xy_rules',
    description: 'List built-in PRODUCT_CATALOG specs (archetype, price_floor, default_query, aliases).',
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
];

export function callTool(name, rawArgs = {}) {
  const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};

  switch (name) {
    case 'xy_stats': {
      const dbStats = getDbStats();
      const tasks = queryMonitoringTasks({ limit: 500 });
      const activeTasks = tasks.filter((t) => t.status === 'active').length;
      const pausedTasks = tasks.filter((t) => t.status === 'paused').length;
      const alertingTasks = tasks.filter((t) => t.status === 'alerting').length;
      const staleAlertingTasks = tasks.filter((t) => {
        if (t.status !== 'alerting') return false;
        return getTaskEvidence(t, { limit: 1 })?.evidence?.freshness === 'stale';
      }).length;
      return okResult({
        db_path: resolveDbPath(),
        ...dbStats,
        total_tasks: tasks.length,
        active_tasks: activeTasks,
        paused_tasks: pausedTasks,
        alerting_tasks: alertingTasks,
        stale_alerting_tasks: staleAlertingTasks,
        mode: 'local_sqlite_read_only',
      });
    }

    case 'xy_orders': {
      const rows = queryOrders({
        query: args.query ? String(args.query) : '',
        status: args.status ? String(args.status) : '',
        limit: clampLimit(args.limit, 50, 500),
      });
      return okResult({ count: rows.length, orders: rows });
    }

    case 'xy_favorites': {
      const rows = queryFavorites({
        query: args.query ? String(args.query) : '',
        limit: clampLimit(args.limit, 50, 500),
      });
      return okResult({ count: rows.length, favorites: rows });
    }

    case 'xy_candidates': {
      const rows = queryCandidates({
        keyword: args.keyword ? String(args.keyword) : '',
        category: args.category ? String(args.category) : '',
        minPrice: args.min_price ?? null,
        maxPrice: args.max_price ?? null,
        excludeGhosted: Boolean(args.exclude_ghosted),
        excludeAccessories: args.exclude_accessories !== false,
        sort: args.sort ? String(args.sort) : 'price_asc',
        limit: clampLimit(args.limit, 50, 200),
      });
      return okResult({ count: rows.length, candidates: rows });
    }

    case 'xy_reviews': {
      if (args.seller) {
        const review = getSellerReview(String(args.seller));
        return okResult({ found: Boolean(review), review: review || null });
      }
      const rows = querySellerReviews({
        status: args.status ? String(args.status) : '',
        limit: clampLimit(args.limit, 50, 200),
      });
      return okResult({ count: rows.length, reviews: rows });
    }

    case 'xy_pick': {
      const rawTarget = String(args.target || '').trim();
      const explicitCat = args.category ? String(args.category).trim() : '';
      const spec = getProductSpec(explicitCat || rawTarget);
      let category = explicitCat;
      let keyword = rawTarget;
      if (!category && rawTarget) {
        if (spec && !spec.isDynamic) {
          category = spec.category;
          keyword = '';
        } else {
          const inferred = inferCategory({ category: rawTarget, keyword: rawTarget });
          if (inferred !== 'other') {
            category = inferred;
            keyword = '';
          }
        }
      }
      const customExclude = splitList(args.exclude);
      const customRequire = splitList(args.require);
      const limit = clampLimit(args.limit, 20, 100);
      const pool = queryCandidates({
        category,
        keyword,
        minPrice: args.min_price ?? (spec?.priceFloor || null),
        maxPrice: args.max_price ?? null,
        excludeGhosted: args.exclude_ghosted !== false,
        excludeAccessories: true,
        sort: 'price_asc',
        limit: Math.max(limit * 3, 60),
      });

      const ranked = [];
      const rejected = [];
      for (const item of pool) {
        const ev = explainCandidateEvaluation({
          title: item.title,
          price: item.price_num || item.price,
          description: item.defect_notes || '',
          images: item.images ? String(item.images).split('|').map((s) => s.trim()).filter(Boolean) : [],
          category: category || item.category,
          customExclude,
          customRequire,
          targetPrice: Number(args.target_price) || 0,
          priceFloor: args.min_price ?? null,
        });
        if (ev.verdict === 'REJECT_ACCESSORY' || ev.verdict === 'REJECT_PRICE_FLOOR') {
          rejected.push({ item_id: item.item_id, title: item.title, verdict: ev.verdict, explanation: ev.explanation });
          continue;
        }
        ranked.push({
          item_id: item.item_id,
          title: item.title,
          price: item.price,
          price_num: item.price_num,
          price_basis: item.price_basis,
          seller: item.seller,
          seller_status: item.seller_status,
          condition: item.condition,
          defect_notes: item.defect_notes,
          location: item.location,
          item_url: item.item_url,
          verdict: ev.verdict,
          low_price_risk: ev.low_price_assessment?.riskLevel || 'unknown',
          tier: ev.low_price_assessment?.tier || 'unknown',
        });
        if (ranked.length >= limit) break;
      }

      return okResult({
        mode: 'local_sqlite_read_only',
        target: rawTarget || 'all',
        category: category || 'auto',
        count: ranked.length,
        rejected_count: rejected.length,
        picks: ranked,
        rejected_sample: rejected.slice(0, 10),
      });
    }

    case 'xy_explain': {
      const target = String(args.target || '').trim();
      if (!target) return errResult('target is required');

      let title = target;
      let price = args.price ?? 0;
      let description = args.description ? String(args.description) : '';
      let category = args.category ? String(args.category) : '';
      let images = [];

      if (/^\d{10,16}$/.test(target)) {
        const hit = queryCandidates({ keyword: target, limit: 1 });
        if (hit.length > 0) {
          const item = hit[0];
          title = item.title || target;
          if (!price && item.price) price = item.price;
          if (!category && item.category) category = item.category;
          if (!description && item.defect_notes) description = item.defect_notes;
          if (item.images) images = String(item.images).split('|').map((s) => s.trim()).filter(Boolean);
        }
      }

      const evalResult = explainCandidateEvaluation({
        title,
        price,
        description,
        images,
        category,
        customExclude: splitList(args.exclude),
        customRequire: splitList(args.require),
        targetPrice: Number(args.target_price) || 0,
        priceFloor: args.price_floor ?? null,
      });
      return okResult(evalResult);
    }

    case 'xy_tasks': {
      const tasks = queryMonitoringTasks({
        status: args.status ? String(args.status) : null,
        keyword: args.keyword ? String(args.keyword) : null,
        category: args.category ? String(args.category) : null,
        limit: clampLimit(args.limit, 100, 200),
      }).map((task) => ({
        ...task,
        evidence: getTaskEvidence(task, { limit: 1 })?.evidence || null,
      }));
      return okResult({ count: tasks.length, tasks });
    }

    case 'xy_watch_evidence': {
      const limit = clampLimit(args.limit, 100, 500);
      if (args.task_id) {
        const result = getTaskEvidence(String(args.task_id), { limit });
        if (!result) return errResult(`task not found: ${args.task_id}`);
        return okResult(result);
      }
      const records = queryPriceHistory({
        keyword: args.keyword ? String(args.keyword) : null,
        category: args.category ? String(args.category) : null,
        is_below_target: args.spikes_only ? true : null,
        limit,
      });
      const summary = getPriceHistorySummary({
        keyword: args.keyword ? String(args.keyword) : '',
        category: args.category ? String(args.category) : '',
      });
      return okResult({ count: records.length, summary, records });
    }

    case 'xy_rules': {
      const catalog = [];
      for (const [id, spec] of PRODUCT_CATALOG.entries()) {
        catalog.push({
          id,
          category: spec.category,
          archetype: spec.archetype,
          default_query: spec.defaultQuery,
          price_floor: spec.priceFloor,
          description: spec.description || '',
          aliases: spec.aliases || [],
        });
      }
      return okResult({ count: catalog.length, catalog });
    }

    default:
      return errResult(`Unknown tool: ${name}`);
  }
}

export function handleJsonRpcMessage(msg) {
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') {
    return {
      jsonrpc: '2.0',
      id: msg?.id ?? null,
      error: { code: -32600, message: 'Invalid Request' },
    };
  }

  const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined;
  const method = msg.method;

  // Notifications carry no id and expect no reply.
  if (!hasId) {
    return null;
  }

  if (method === 'initialize') {
    const requested = msg.params?.protocolVersion;
    const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
      ? requested
      : SUPPORTED_PROTOCOL_VERSIONS[SUPPORTED_PROTOCOL_VERSIONS.length - 1];
    return {
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion,
        capabilities: {
          tools: { listChanged: false },
        },
        serverInfo: {
          name: 'xy-chat-intel',
          version: pkgVersion,
        },
      },
    };
  }

  if (method === 'ping') {
    return { jsonrpc: '2.0', id: msg.id, result: {} };
  }

  if (method === 'tools/list') {
    return { jsonrpc: '2.0', id: msg.id, result: { tools: TOOLS } };
  }

  if (method === 'tools/call') {
    const toolName = msg.params?.name;
    const toolArgs = msg.params?.arguments || {};
    if (typeof toolName !== 'string' || !toolName) {
      return {
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32602, message: 'Missing tool name' },
      };
    }
    try {
      const result = callTool(toolName, toolArgs);
      return { jsonrpc: '2.0', id: msg.id, result };
    } catch (err) {
      return { jsonrpc: '2.0', id: msg.id, result: errResult(err?.message || String(err)) };
    }
  }

  return {
    jsonrpc: '2.0',
    id: msg.id,
    error: { code: -32601, message: `Method not found: ${String(method)}` },
  };
}

export function startStdioMcpServer({ input = process.stdin, output = process.stdout } = {}) {
  const rl = readline.createInterface({ input, crlfDelay: Infinity });

  const send = (payload) => {
    output.write(`${JSON.stringify(payload)}\n`);
  };

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      send({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' },
      });
      return;
    }
    const response = handleJsonRpcMessage(parsed);
    if (response) send(response);
  });

  return rl;
}
