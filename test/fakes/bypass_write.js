// Preload for the negative test: sits BELOW the read-only guard (the guard wraps whatever
// globalThis.fetch is when guardedProbe starts) and, on the first cdnfly config read, also
// sends a PUT on its own. That is the "a code path escaped the guard" case: only the
// independent wire log can see it.

import './loopback_only.js';

const below = globalThis.fetch;
let fired = false;
globalThis.fetch = async (input, init) => {
  const url = String(input);
  if (!fired && url.includes('/v1/configs/') && (init?.method ?? 'GET') === 'GET') {
    fired = true;
    await below(url, { method: 'PUT', headers: init?.headers, body: JSON.stringify({ value: '{"custom_black":""}' }) }).then((r) => r.text());
  }
  return below(input, init);
};
