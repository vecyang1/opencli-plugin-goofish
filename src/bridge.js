import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Extract and parse the first complete JSON object or array from OpenCLI stdout.
 * OpenCLI v2.x may append non-JSON update notices after the JSON payload
 * (e.g., "Extension update available: v1.0.27 → v1.0.29").
 */
export function parseOpenCliJson(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return null;

  try {
    return JSON.parse(text);
  } catch {
    // Fall through to balanced JSON scanning.
  }

  let start = -1;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '{' || ch === '[') {
      start = i;
      break;
    }
  }
  if (start === -1) return null;

  const stack = [];
  let inString = false;
  let escaped = false;

  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{' || ch === '[') {
      stack.push(ch);
    } else if (ch === '}' || ch === ']') {
      const opener = stack.pop();
      if ((ch === '}' && opener !== '{') || (ch === ']' && opener !== '[')) {
        return null;
      }
      if (stack.length === 0) {
        try {
          return JSON.parse(text.slice(start, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

/**
 * Normalize OpenCLI JSON output into an array of rows.
 * Supports both legacy top-level arrays and v2.x `{ ok, data }` envelopes.
 */
export function extractOpenCliRows(raw) {
  const parsed = parseOpenCliJson(raw);
  if (parsed == null) return [];
  if (Array.isArray(parsed)) return parsed;
  if (typeof parsed === 'object') {
    if (parsed.ok === false) return [];
    if (Array.isArray(parsed.data)) return parsed.data;
    if (parsed.data && typeof parsed.data === 'object') return [parsed.data];
    if (Object.keys(parsed).length > 0 && !('ok' in parsed)) return [parsed];
  }
  return [];
}

/**
 * Inspect `opencli daemon status` output and find an active connected profile.
 * If `preferred` is set (via GOOFISH_PROFILE_CONTEXT / OPENCLI_PROFILE), only match
 * that contextId or alias. Otherwise accept the default connected profile or any
 * connected profile instead of hardcoding a single machine's contextId.
 */
export function findConnectedProfile(daemonStatusRaw, options = {}) {
  const env = options.env || process.env;
  const preferred = String(
    options.preferred ?? env.GOOFISH_PROFILE_CONTEXT ?? env.OPENCLI_PROFILE ?? ''
  ).trim();

  const json = parseOpenCliJson(daemonStatusRaw);
  if (!json || typeof json !== 'object') {
    return { connected: false, profile: null, preferred };
  }

  const data = json.data && typeof json.data === 'object' ? json.data : json;
  const profiles = Array.isArray(data.profiles) ? data.profiles : [];

  if (profiles.length > 0) {
    const active = profiles.filter((p) => p && (p.extensionConnected || p.connected));
    if (preferred) {
      const matched = active.find((p) => p.contextId === preferred || p.alias === preferred) || null;
      return { connected: Boolean(matched), profile: matched, preferred };
    }
    const chosen = active.find((p) => p.default) || active[0] || null;
    return { connected: Boolean(chosen), profile: chosen, preferred: '' };
  }

  if (preferred) {
    return { connected: false, profile: null, preferred };
  }
  const connected = Boolean(data.extensionConnected);
  return { connected, profile: null, preferred: '' };
}

/**
 * Resolve which local Chrome profile directory to launch if no bridge is connected.
 * Never launches a nonexistent profile directory (e.g. a hardcoded "Profile 38").
 */
export function resolveChromeProfileDir(options = {}) {
  const env = options.env || process.env;
  const chromeBaseDir = options.chromeBaseDir
    || path.join(os.homedir(), 'Library', 'Application Support', 'Google', 'Chrome');
  const exists = options.exists || ((p) => fs.existsSync(p));

  const explicit = String(env.GOOFISH_CHROME_PROFILE ?? '').trim();
  if (explicit) {
    return exists(path.join(chromeBaseDir, explicit)) ? explicit : null;
  }

  if (exists(path.join(chromeBaseDir, 'Profile 38'))) {
    return 'Profile 38';
  }
  return null;
}
