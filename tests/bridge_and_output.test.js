import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseOpenCliJson,
  extractOpenCliRows,
  findConnectedProfile,
  resolveChromeProfileDir,
  resolveExecutable,
  resolveOpenCliBin,
  buildChildEnv,
} from '../src/bridge.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('parseOpenCliJson handles trailing OpenCLI update notices and nested braces in strings', () => {
  const raw = `{"ok":true,"data":[{"title":"A {b} [c]","nick":"测试\\"用户"}]}\n\n  Extension update available: v1.0.27 → v1.0.29\n  Download: https://github.com/jackwener/opencli/releases\n`;
  const parsed = parseOpenCliJson(raw);
  assert.deepEqual(parsed, {
    ok: true,
    data: [{ title: 'A {b} [c]', nick: '测试"用户' }],
  });
});

test('extractOpenCliRows unwraps v2 envelopes, legacy arrays, and rejects ok:false', () => {
  const v2 = `{"ok":true,"data":[{"item_id":"123","price":"¥99"}]}\n\n  Update available: v2.0.2 → v2.2.0\n`;
  assert.deepEqual(extractOpenCliRows(v2), [{ item_id: '123', price: '¥99' }]);

  const legacy = `[{"item_id":"456"}]`;
  assert.deepEqual(extractOpenCliRows(legacy), [{ item_id: '456' }]);

  const failed = `{"ok":false,"error":{"code":"AUTH_REQUIRED"}}`;
  assert.deepEqual(extractOpenCliRows(failed), []);

  assert.deepEqual(extractOpenCliRows('not json at all'), []);
});

test('findConnectedProfile avoids hardcoded contextId and honors explicit preference', () => {
  const status = JSON.stringify({
    ok: true,
    data: {
      extensionConnected: false,
      profiles: [
        { contextId: 'ctx_a', default: false, extensionConnected: true },
        { contextId: 'ctx_b', default: true, extensionConnected: true },
      ],
    },
  }) + '\n\n  Update available: v2.0.2 → v2.2.0\n';

  const auto = findConnectedProfile(status, { env: {} });
  assert.equal(auto.connected, true);
  assert.equal(auto.profile.contextId, 'ctx_b');

  const explicit = findConnectedProfile(status, { env: { GOOFISH_PROFILE_CONTEXT: 'ctx_a' } });
  assert.equal(explicit.connected, true);
  assert.equal(explicit.profile.contextId, 'ctx_a');

  const missing = findConnectedProfile(status, { env: { GOOFISH_PROFILE_CONTEXT: 'nonexistent' } });
  assert.equal(missing.connected, false);
  assert.equal(missing.profile, null);

  const legacy = JSON.stringify({ ok: true, data: { extensionConnected: true } });
  assert.equal(findConnectedProfile(legacy, { env: {} }).connected, true);
});

test('findConnectedProfile honors browser-profiles.json defaultContextId when daemon status omits default', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'goofish-profiles-'));
  try {
    const configPath = path.join(tmpDir, 'browser-profiles.json');
    fs.writeFileSync(configPath, JSON.stringify({ defaultContextId: 'ctx_second' }));

    const status = JSON.stringify({
      ok: true,
      data: {
        extensionConnected: false,
        profileRequired: true,
        profiles: [
          { contextId: 'ctx_first', extensionConnected: true },
          { contextId: 'ctx_second', extensionConnected: true },
        ],
      },
    });

    const picked = findConnectedProfile(status, { env: {}, profileConfigPath: configPath });
    assert.equal(picked.connected, true);
    assert.equal(picked.profile.contextId, 'ctx_second');

    // Explicit env override still wins over browser-profiles.json
    const overridden = findConnectedProfile(status, {
      env: { GOOFISH_PROFILE_CONTEXT: 'ctx_first' },
      profileConfigPath: configPath,
    });
    assert.equal(overridden.connected, true);
    assert.equal(overridden.profile.contextId, 'ctx_first');

    // Malformed config falls back safely without throwing
    fs.writeFileSync(configPath, '{broken json');
    const fallback = findConnectedProfile(status, { env: {}, profileConfigPath: configPath });
    assert.equal(fallback.connected, true);
    assert.equal(fallback.profile.contextId, 'ctx_first');

    // Disconnected configured default falls back to connected profile
    fs.writeFileSync(configPath, JSON.stringify({ defaultContextId: 'ctx_offline' }));
    const offlineFallback = findConnectedProfile(status, { env: {}, profileConfigPath: configPath });
    assert.equal(offlineFallback.connected, true);
    assert.equal(offlineFallback.profile.contextId, 'ctx_first');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('resolveChromeProfileDir never returns a missing Chrome profile directory', () => {
  const noProfile38 = (p) => p.endsWith('/Default') || p.endsWith('/Profile 1');
  assert.equal(
    resolveChromeProfileDir({ env: {}, chromeBaseDir: '/mock/Chrome', exists: noProfile38 }),
    null
  );
  assert.equal(
    resolveChromeProfileDir({
      env: { GOOFISH_CHROME_PROFILE: 'Profile 1' },
      chromeBaseDir: '/mock/Chrome',
      exists: noProfile38,
    }),
    'Profile 1'
  );
  assert.equal(
    resolveChromeProfileDir({
      env: { GOOFISH_CHROME_PROFILE: 'Profile 99' },
      chromeBaseDir: '/mock/Chrome',
      exists: noProfile38,
    }),
    null
  );
  assert.equal(
    resolveChromeProfileDir({
      env: {},
      chromeBaseDir: '/mock/Chrome',
      exists: (p) => p.endsWith('/Profile 38'),
    }),
    'Profile 38'
  );
});

test('resolveExecutable and resolveOpenCliBin find fnm binaries outside PATH', () => {
  const fnmBin = '/mock-home/.local/share/fnm/aliases/default/bin/opencli';
  assert.equal(
    resolveOpenCliBin({
      env: { PATH: '/usr/bin:/bin', HOME: '/mock-home' },
      homeDir: '/mock-home',
      readdir: () => [],
      isExecutable: (p) => p === fnmBin,
    }),
    fnmBin
  );

  const versioned = '/mock-home/.local/share/fnm/node-versions/v24.16.0/installation/bin/node';
  assert.equal(
    resolveExecutable('node', {
      env: { PATH: '/usr/bin:/bin', HOME: '/mock-home' },
      homeDir: '/mock-home',
      readdir: () => ['v22.10.0', 'v24.16.0'],
      isExecutable: (p) => p === versioned,
    }),
    versioned
  );
});

test('buildChildEnv prepends unique binary directories to PATH', () => {
  const env = buildChildEnv(
    { PATH: '/usr/bin:/bin', FOO: 'bar' },
    ['/opt/fnm/bin/opencli', '/opt/fnm/bin/node', '/usr/bin/env']
  );
  assert.equal(env.PATH, '/opt/fnm/bin:/usr/bin:/bin');
  assert.equal(env.FOO, 'bar');
});

test('opencli-plugin.json version matches package.json version', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf-8'));
  const plugin = JSON.parse(fs.readFileSync(path.join(ROOT, 'opencli-plugin.json'), 'utf-8'));
  assert.equal(plugin.version, pkg.version);
});

test('package.json bin does not claim goofish (avoids PyPI collision)', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf-8'));
  assert.equal(pkg.bin?.['xy-chat'], 'bin/xy-chat.js');
  assert.equal(pkg.bin?.['xy-chat-mcp'], 'bin/xy-chat-mcp.js');
  assert.equal('goofish' in (pkg.bin || {}), false);
});
