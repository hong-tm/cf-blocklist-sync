// Preload (node --import) for subprocess tests: any fetch to a host other than loopback
// throws, so a missing base-URL override can never reach a real service.

const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  if (url.hostname !== '127.0.0.1') throw new Error(`loopback_only: refusing request to ${url.host}`);
  return realFetch(input, init);
};
