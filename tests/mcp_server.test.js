import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const mcpEntry = path.resolve(__dirname, '../bin/xy-chat-mcp.js');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'goofish-mcp-test-'));
const testDbPath = path.join(tmpDir, 'mcp_test.db');
process.env.GOOFISH_DB = testDbPath;

import {
  saveOrders,
  saveFavorites,
  saveCandidates,
  saveSellerReview,
  saveMonitoringTask,
  recordPriceHistory,
} from '../src/db.js';

function runMcpSession(messages) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [mcpEntry], {
      env: { ...process.env, GOOFISH_DB: testDbPath },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('error', reject);
    child.on('close', (code) => {
      const lines = stdout.trim().split('\n').filter(Boolean);
      try {
        const parsed = lines.map((line) => JSON.parse(line));
        resolve({ code, parsed, stderr });
      } catch (err) {
        reject(new Error(`Invalid JSON on stdout (code=${code}): ${stdout}\nstderr=${stderr}\n${err.message}`));
      }
    });
    for (const msg of messages) {
      child.stdin.write(`${typeof msg === 'string' ? msg : JSON.stringify(msg)}\n`);
    }
    child.stdin.end();
  });
}

test('Read-only stdio MCP server (xy-chat-intel)', async (t) => {
  // Seed minimal fixture data
  saveOrders([{ order_id: 'ORD100', seller: '测试卖家A', status: '交易成功', title: '恩雅 NEXG 2N 吉他', price: '¥1650.00' }]);
  saveFavorites([{ item_id: '900100000001', title: '绿联 15375 9合1', price: '¥139.00', discount: '降¥20.00', status: '在售' }]);
  saveSellerReview({ seller: '测试卖家A', status: 'responsive', reason: '秒回报价', last_message: '在的' });
  saveCandidates([
    {
      item_id: '900100000002',
      title: '恩雅 NEXG 2N 尼龙弦智能吉他 黑色',
      price: '¥1520',
      price_num: 1520,
      price_basis: 'listing',
      seller: '测试卖家A',
      condition: '95新',
      item_url: 'https://www.goofish.com/item?id=900100000002',
      category: 'nexg2_nylon',
    },
    {
      item_id: '900100000003',
      title: '恩雅 NEXG 2 专用琴包 配件',
      price: '¥120',
      price_num: 120,
      price_basis: 'listing',
      seller: '配件铺',
      condition: '全新',
      item_url: 'https://www.goofish.com/item?id=900100000003',
      category: 'nexg2_nylon',
    },
  ], { category: 'nexg2_nylon', filterAccessories: false });

  const task = saveMonitoringTask({
    task_id: 'task_mcp_stale',
    keyword: 'nexg 2n 尼龙',
    category: 'nexg2_nylon',
    target_price: 1600,
    price_floor: 700,
    interval_sec: 1800,
    status: 'alerting',
    historical_low_item_id: '900100000002',
    historical_low_url: 'https://www.goofish.com/item?id=900100000002',
  });
  recordPriceHistory([
    {
      item_id: '900100000002',
      title: '恩雅 NEXG 2N 尼龙弦智能吉他',
      price: '¥1520',
      price_num: 1520,
      price_basis: 'listing',
      seller: '测试卖家A',
      item_url: 'https://www.goofish.com/item?id=900100000002',
    },
  ], { task_id: task.task_id, keyword: 'nexg 2n 尼龙', category: 'nexg2_nylon', target_price: 1600, spotted_at: '2026-10-12T01:42:25.000Z' });

  t.after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  await t.test('handles initialize, ping, tools/list, malformed JSON, and unknown method', async () => {
    const { code, parsed } = await runMcpSession([
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'ping' },
      { jsonrpc: '2.0', id: 3, method: 'tools/list' },
      '{bad json',
      { jsonrpc: '2.0', id: 4, method: 'nonexistent/method' },
    ]);

    assert.equal(code, 0);
    assert.equal(parsed.length, 5, 'notification must not emit a response');
    assert.equal(parsed[0].result.protocolVersion, '2025-03-26');
    assert.equal(parsed[0].result.serverInfo.name, 'xy-chat-intel');
    assert.deepEqual(parsed[1].result, {});
    const toolNames = parsed[2].result.tools.map((tool) => tool.name);
    for (const expected of ['xy_stats', 'xy_orders', 'xy_favorites', 'xy_candidates', 'xy_reviews', 'xy_pick', 'xy_explain', 'xy_tasks', 'xy_watch_evidence', 'xy_rules']) {
      assert.ok(toolNames.includes(expected), `missing tool ${expected}`);
    }
    assert.ok(parsed[2].result.tools.every((tool) => tool.annotations?.readOnlyHint === true));
    assert.equal(parsed[3].error.code, -32700);
    assert.equal(parsed[4].error.code, -32601);
  });

  await t.test('executes all read-only tools cleanly against SQLite SSOT', async () => {
    const { code, parsed } = await runMcpSession([
      { jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'xy_stats', arguments: {} } },
      { jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'xy_orders', arguments: { query: 'NEXG' } } },
      { jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'xy_favorites', arguments: { query: '绿联' } } },
      { jsonrpc: '2.0', id: 13, method: 'tools/call', params: { name: 'xy_candidates', arguments: { category: 'nexg2_nylon' } } },
      { jsonrpc: '2.0', id: 14, method: 'tools/call', params: { name: 'xy_reviews', arguments: { seller: '测试卖家A' } } },
      { jsonrpc: '2.0', id: 15, method: 'tools/call', params: { name: 'xy_pick', arguments: { target: 'nexg2_nylon', max_price: 2000 } } },
      { jsonrpc: '2.0', id: 16, method: 'tools/call', params: { name: 'xy_explain', arguments: { target: '恩雅 NEXG 2N 尼龙弦 黑色', price: 1520, target_price: 1600, category: 'nexg2_nylon' } } },
      { jsonrpc: '2.0', id: 17, method: 'tools/call', params: { name: 'xy_tasks', arguments: {} } },
      { jsonrpc: '2.0', id: 18, method: 'tools/call', params: { name: 'xy_watch_evidence', arguments: { task_id: 'task_mcp_stale' } } },
      { jsonrpc: '2.0', id: 19, method: 'tools/call', params: { name: 'xy_watch_evidence', arguments: { task_id: 'missing_task' } } },
      { jsonrpc: '2.0', id: 20, method: 'tools/call', params: { name: 'xy_rules', arguments: {} } },
    ]);

    assert.equal(code, 0);
    const body = (idx) => JSON.parse(parsed[idx].result.content[0].text);

    assert.equal(body(0).stale_alerting_tasks, 1);
    assert.equal(body(1).count, 1);
    assert.equal(body(2).count, 1);
    assert.equal(body(3).count, 1);
    assert.equal(body(3).candidates[0].seller_status, 'responsive');
    assert.equal(body(4).found, true);
    assert.equal(body(5).picks[0].item_id, '900100000002');
    assert.equal(body(6).verdict, 'TRIGGER_ALERT');
    assert.equal(body(7).tasks[0].evidence.freshness, 'stale');
    assert.equal(body(8).evidence.is_single_snapshot, true);
    assert.equal(body(8).evidence.monitoring_span_seconds, null);
    assert.equal(parsed[9].result.isError, true);
    assert.ok(body(10).catalog.some((c) => c.id === 'nexg2_nylon'));
  });
});
