// The Fireworks adapter. The docs give a schema and no response example for these two calls,
// so the fixtures are built from the schema (gatewayQueryUsageCostsResponse, gatewayListApiKeysResponse).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { KeyInfo } from '../src/types.ts';
import { fireworks } from '../src/vendors/fireworks.ts';

const SECRET = 'fw_test_secret_0000000000000000';
const ENV = { FIREWORKS_API_KEY: SECRET, FIREWORKS_ACCOUNT_ID: 'acme-account' };
const NOW = new Date('2026-12-14T10:07:00Z');

/** Replace global fetch. The handler returns a JSON body or a Response. */
function stubFetch(handler: (url: string, init?: RequestInit) => unknown) {
  const real = globalThis.fetch;
  const calls: { url: string; init?: RequestInit }[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    const out = handler(String(url), init);
    return out instanceof Response ? out : Response.json(out);
  }) as typeof fetch;
  return { calls, restore: () => void (globalThis.fetch = real) };
}

const row = (startTime: string, apiKeyId: string, units: string, nanos: number) => ({
  dimensions: { startTime, model: 'accounts/fireworks/models/glm-5p2', apiKeyId, apiKeyDisplayName: 'prod-eng' },
  subtotal: { currencyCode: 'USD', units, nanos },
});

test('fireworks: keys of all users and hourly dollars, with the cost query paged', async (t) => {
  const stub = stubFetch((url, init) => {
    if (url.endsWith('/users/-/apiKeys'))
      return {
        apiKeys: [{ keyId: 'key_4nMFyHCSZP4CRKqa', displayName: 'prod-eng', createTime: '2026-06-01T00:00:00Z', prefix: 'fw_3Z', lastUsed: '2026-12-14T09:30:00Z', email: 'dev@example.com' }],
        totalSize: 1,
      };
    if (url.endsWith('/usageCosts:query'))
      return JSON.parse(String(init?.body)).pageToken
        ? { rows: [row('2026-12-14T10:00:00Z', '', '0', 500_000_000)], nextPageToken: '' }
        : { rows: [row('2026-12-14T09:00:00Z', 'key_4nMFyHCSZP4CRKqa', '12', 340_000_000)], nextPageToken: 'tok2', subtotal: { currencyCode: 'USD', units: '12', nanos: 840_000_000 } };
    return new Response('{}', { status: 404 });
  });
  t.after(stub.restore);
  const snap = await fireworks.poll(ENV, NOW);

  const keys: KeyInfo[] = snap.keys;
  const expected: KeyInfo[] = [{ id: 'key_4nMFyHCSZP4CRKqa', label: 'prod-eng', createdAt: '2026-06-01T00:00:00Z', lastUsedAt: '2026-12-14T09:30:00Z' }];
  assert.deepEqual(keys, expected);
  assert.ok((keys[0]!.tail ?? '').length <= 4, 'the key prefix is not stored as a tail');
  assert.deepEqual(snap.usage, [
    { keyId: 'key_4nMFyHCSZP4CRKqa', model: 'accounts/fireworks/models/glm-5p2', hour: '2026-12-14T09', spendUsd: 12.34 },
    { keyId: undefined, model: 'accounts/fireworks/models/glm-5p2', hour: '2026-12-14T10', spendUsd: 0.5 },
  ]);

  const queries = stub.calls.filter((c) => c.url.endsWith('usageCosts:query'));
  assert.equal(queries.length, 2);
  assert.equal(queries[0]!.url, 'https://api.fireworks.ai/v1/accounts/acme-account/usageCosts:query');
  assert.equal(queries[0]!.init?.method, 'POST');
  assert.deepEqual(JSON.parse(String(queries[0]!.init?.body)), {
    startTime: '2026-12-11T10:00:00.000Z',
    endTime: '2026-12-14T11:00:00.000Z',
    scope: 'ACCOUNT',
    groupBy: ['HOUR', 'MODEL', 'API_KEY'],
  });
  assert.equal(JSON.parse(String(queries[1]!.init?.body)).pageToken, 'tok2');
  for (const c of stub.calls) assert.ok(!c.url.includes(SECRET) && !String(c.init?.body ?? '').includes(SECRET));
});

test('fireworks: HTTP 401 makes poll throw, with no key and no account id in the message', async (t) => {
  const stub = stubFetch(() => new Response(`{"error":"bad key ${SECRET}"}`, { status: 401 }));
  t.after(stub.restore);
  await assert.rejects(fireworks.poll(ENV, NOW), (e: Error) => {
    assert.equal(e.message, 'fireworks /v1/accounts/{account_id}/users/-/apiKeys answered HTTP 401');
    assert.ok(!e.message.includes(SECRET) && !e.message.includes('acme-account'));
    return true;
  });
});
