/**
 * Lightweight Same-Origin Browser Telemetry Facade for Goofish Ops
 * - consoleCapture: false (never hijacks window.console)
 * - advancedNetworkCapture: false (never inspects request bodies or BYOK keys)
 * - 350ms debounce for high-frequency action/filter events
 * - Routes through same-origin /api/telemetry/* so ingest keys never touch the browser
 */
(function initGoofishTelemetry() {
  if (typeof window === 'undefined' || window.goofishTelemetry) return;

  const IGNORABLE_ERRORS = [
    /ResizeObserver loop/i,
    /Script error\.?$/i,
    /chrome-extension:\/\//i,
    /moz-extension:\/\//i,
  ];

  const debounceTimers = new Map();
  let errorCount = 0;
  const MAX_ERRORS_PER_SESSION = 20;

  function isIgnorable(msg) {
    const text = String(msg || '');
    return IGNORABLE_ERRORS.some((re) => re.test(text));
  }

  function postJson(url, payload) {
    try {
      fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        keepalive: true,
        credentials: 'same-origin',
      }).catch(() => {});
    } catch {}
  }

  function trackAction(action, params = {}, category = 'ui.action', options = {}) {
    const debounceMs = typeof options.debounceMs === 'number' ? options.debounceMs : 0;
    const emit = () => {
      postJson('/api/telemetry/action', {
        action: String(action || 'ui_action'),
        category: String(category || 'ui.action'),
        params: {
          path: window.location.pathname,
          ...params,
        },
      });
    };

    if (debounceMs > 0) {
      const key = options.debounceKey || `${category}:${action}`;
      if (debounceTimers.has(key)) clearTimeout(debounceTimers.get(key));
      debounceTimers.set(
        key,
        setTimeout(() => {
          debounceTimers.delete(key);
          emit();
        }, debounceMs)
      );
      return;
    }
    emit();
  }

  function trackSettingChange(setting, oldValue, newValue, extra = {}) {
    trackAction(
      'setting_changed',
      { setting, oldValue, newValue, ...extra },
      'ui.settings',
      { debounceMs: 350, debounceKey: `setting:${setting}` }
    );
  }

  function reportHandledError(err, context = {}) {
    if (errorCount >= MAX_ERRORS_PER_SESSION) return;
    const message = err instanceof Error ? err.message : String(err || 'Unknown frontend error');
    if (isIgnorable(message)) return;
    errorCount += 1;
    postJson('/api/telemetry/error', {
      name: err instanceof Error ? err.name : 'Error',
      message,
      stack: err instanceof Error ? err.stack || '' : '',
      url: window.location.href,
      source: context.source || 'browser',
      extra: context.extra || {},
    });
  }

  window.addEventListener('error', (event) => {
    const msg = event.message || (event.error && event.error.message) || '';
    if (!msg || isIgnorable(msg)) return;
    reportHandledError(event.error || new Error(msg), {
      source: 'window.onerror',
      extra: {
        filename: event.filename || '',
        lineno: event.lineno || 0,
        colno: event.colno || 0,
      },
    });
  });

  window.addEventListener('unhandledrejection', (event) => {
    const reason = event.reason;
    const msg = reason instanceof Error ? reason.message : String(reason || '');
    if (!msg || isIgnorable(msg)) return;
    reportHandledError(reason instanceof Error ? reason : new Error(msg), {
      source: 'window.unhandledrejection',
    });
  });

  window.goofishTelemetry = {
    consoleCapture: false,
    advancedNetworkCapture: false,
    trackAction,
    trackSettingChange,
    reportHandledError,
  };
})();
