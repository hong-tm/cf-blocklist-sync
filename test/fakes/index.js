// The whole offline world: fake feeds, Cloudflare, cdnfly and GoEdge on loopback ports,
// plus the env file that points the real code at them. Nothing here touches a real service.

import { writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startFeedFake } from './feeds.js';
import { startCloudflareFake } from './cloudflare.js';
import { startCdnflyFake } from './cdnfly.js';
import { startGoedgeFake } from './goedge.js';

export const CREDS = {
  cfToken: 'fake-cf-token', accountId: 'acct1', listId: 'list1',
  cdnflyKey: 'fake-key', cdnflySecret: 'fake-secret', cdnflyConfigId: 'cfg1',
  goedgeUser: 'admin', goedgePassword: 'fake-pass', goedgeV4: '4', goedgeV6: '6',
};

/**
 * Sample world: feeds mix public entries with private/local ranges and junk; each target
 * already holds some entries (and CF holds a stray private item and a junk item) so the
 * add-only diff, the preserved extras and the mirror filter all have something to show.
 */
export const SAMPLE = {
  v4Feed: ['# sample feed', '1.1.1.1', '8.8.8.0/24', '9.9.9.9', '10.0.0.1', '192.168.1.0/24', '127.0.0.1', '169.254.1.1', '172.16.5.0/24', '100.64.0.0/10', 'not-an-ip', ''].join('\n'),
  v6Feed: ['2a00:1450::/32', '2606:4700::1111', 'fe80::1', '::1', ''].join('\n'),
  cfItems: ['1.1.1.1', '5.5.5.5', 'bogus', '10.9.9.9'],
  cdnflyBlack: '1.1.1.1\n7.7.7.7',
  goedgeV4: ['1.1.1.1'],
  goedgeV6: [],
};

/** Private/local entries and junk that must never be sent to any fake as a write. */
export const NEVER_SENT = ['10.0.0.1', '192.168.1.0/24', '127.0.0.1', '169.254.1.1', '172.16.5.0/24', '100.64.0.0/10', 'fe80::1', '::1', 'not-an-ip', '10.9.9.9', 'bogus'];

/** @param {Partial<typeof SAMPLE>} [overrides] */
export async function startFakes(overrides = {}) {
  const s = { ...SAMPLE, ...overrides };
  const feeds = await startFeedFake({ v4: s.v4Feed, v6: s.v6Feed });
  const cloudflare = await startCloudflareFake({ token: CREDS.cfToken, accountId: CREDS.accountId, listId: CREDS.listId, items: s.cfItems });
  const cdnfly = await startCdnflyFake({
    apiKey: CREDS.cdnflyKey, apiSecret: CREDS.cdnflySecret, configId: CREDS.cdnflyConfigId,
    value: { custom_black: s.cdnflyBlack, custom_white: '4.4.4.4', other_setting: { keep: true } },
  });
  const goedge = await startGoedgeFake({
    username: CREDS.goedgeUser, password: CREDS.goedgePassword,
    lists: { [CREDS.goedgeV4]: s.goedgeV4, [CREDS.goedgeV6]: s.goedgeV6 },
  });
  const all = { feeds, cloudflare, cdnfly, goedge };

  /** Env-file text that points every client at the fakes. */
  const envText = () => [
    `CF_AUTH_TOKEN=${CREDS.cfToken}`, `CF_ACCOUNT_ID=${CREDS.accountId}`, `CF_LIST_ID=${CREDS.listId}`,
    `CF_API_BASE_URL=${cloudflare.base}`,
    `URL_IPV4=${feeds.url}/v4.txt`, `URL_IPV6=${feeds.url}/v6.txt`,
    `CDNFLY_BASE_URL=${cdnfly.url}`, `CDNFLY_API_KEY=${CREDS.cdnflyKey}`, `CDNFLY_API_SECRET=${CREDS.cdnflySecret}`, `CDNFLY_WAF_CONFIG_ID=${CREDS.cdnflyConfigId}`,
    `GOEDGE_BASE_URL=${goedge.url}`, `GOEDGE_USERNAME=${CREDS.goedgeUser}`, `GOEDGE_PASSWORD=${CREDS.goedgePassword}`,
    `GOEDGE_V4_LIST_ID=${CREDS.goedgeV4}`, `GOEDGE_V6_LIST_ID=${CREDS.goedgeV6}`, '',
  ].join('\n');
  const dir = mkdtempSync(join(tmpdir(), 'cf-fakes-'));
  const envFile = join(dir, 'fake.env');
  writeFileSync(envFile, envText());

  return {
    ...all,
    envFile,
    /** Drop recorded requests, keep the stored state: marks the start of the next run. */
    resetLogs() { for (const f of Object.values(all)) f.requests.length = 0; },
    /** Every recorded request that is not a read, as `service METHOD path`. */
    writes() {
      return Object.entries(all).flatMap(([name, f]) => f.requests.filter((r) => r.method !== 'GET' && r.method !== 'HEAD').map((r) => `${name} ${r.method} ${r.path}`));
    },
    async close() {
      await Promise.all(Object.values(all).map((f) => f.close()));
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
