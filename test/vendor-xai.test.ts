// The xAI adapter against fixtures built from the response examples in the vendor's docs.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { xai } from '../src/vendors/xai.ts';

const SECRET = 'xai-mgmt-test-secret-00000000000000000000';
const TEAM = 'fef05426-f6a4-4242-b9a6-b1a0ea5dc5fd';
const ENV = { XAI_MANAGEMENT_KEY: SECRET, XAI_TEAM_ID: TEAM };
const NOW = new Date('2026-12-14T10:07:00Z');
const KEY_ID = 'fe15b799-32e1-4d02-9e65-80236f9995f7';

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

const apiKey = (n: number) => ({
  redactedApiKey: 'xai-...oYZ4',
  userId: '6ad994df-7963-45e0-96c8-96b1ba849d9b',
  name: 'My API key',
  createTime: '2025-11-13T16:14:38.164829Z',
  teamId: TEAM,
  apiKeyId: n === 0 ? KEY_ID : `key-${n}`,
  disabled: false,
});
const series = (group: string[], points: [string, number][]) => ({
  group,
  groupLabels: group,
  dataPoints: points.map(([timestamp, usd]) => ({ timestamp, values: [usd] })),
});

test('xai: keys with the list paged, and hourly dollars per key, model and caller IP', async (t) => {
  const stub = stubFetch((url) => {
    if (url.includes('/api-keys'))
      return url.includes('paginationToken=')
        ? // The doc example: a short redacted key and "disabled" as a string.
          { apiKeys: [{ redactedApiKey: 'xai-a**b', apiKeyId: 'faf5f6c2-5322-4793-9b74-23129addca0c', teamId: TEAM, disabled: 'true' }] }
        : { apiKeys: Array.from({ length: 100 }, (_, n) => apiKey(n)), paginationToken: 'next-page' };
    if (url.endsWith('/usage'))
      return {
        timeSeries: [
          series([KEY_ID, 'Chat grok-4-0709', '203.0.113.7'], [['2026-12-14T08:00:00Z', 0.75973725], ['2026-12-14T09:00:00Z', 0], ['2026-12-14T10:00:00Z', 2]]),
          series([KEY_ID, 'Chat grok-4-0709', '198.51.100.9'], [['2026-12-14T08:00:00Z', 0], ['2026-12-14T09:00:00Z', 0], ['2026-12-14T10:00:00Z', 40]]),
          series([KEY_ID, 'Chat grok-4-fast-non-reasoning', '203.0.113.7'], [['2026-12-14T09:00:00Z', 0.0001037]]),
        ],
        limitReached: false,
      };
    return new Response('{}', { status: 404 });
  });
  t.after(stub.restore);
  const snap = await xai.poll(ENV, NOW);

  assert.equal(snap.keys.length, 101);
  assert.deepEqual(snap.keys[0], { id: KEY_ID, label: 'My API key', tail: 'oYZ4', disabled: false, createdAt: '2025-11-13T16:14:38.164829Z' });
  assert.deepEqual(snap.keys[100], { id: 'faf5f6c2-5322-4793-9b74-23129addca0c', label: '', tail: 'a**b', disabled: true, createdAt: undefined });
  for (const k of snap.keys) assert.ok((k.tail ?? '').length <= 4);

  // Hours with $0 give no row. In hour 10 the key used one model from two IPs: each of the
  // two rows carries the $42 total of its key, model and hour, because the store keeps one
  // figure per key, model and hour.
  assert.deepEqual(snap.usage, [
    { keyId: KEY_ID, model: 'Chat grok-4-0709', hour: '2026-12-14T08', spendUsd: 0.75973725, ip: '203.0.113.7' },
    { keyId: KEY_ID, model: 'Chat grok-4-0709', hour: '2026-12-14T10', spendUsd: 42, ip: '203.0.113.7' },
    { keyId: KEY_ID, model: 'Chat grok-4-0709', hour: '2026-12-14T10', spendUsd: 42, ip: '198.51.100.9' },
    { keyId: KEY_ID, model: 'Chat grok-4-fast-non-reasoning', hour: '2026-12-14T09', spendUsd: 0.0001037, ip: '203.0.113.7' },
  ]);

  const keyCalls = stub.calls.filter((c) => c.url.includes('/api-keys'));
  assert.deepEqual(keyCalls.map((c) => c.url), [
    `https://management-api.x.ai/auth/teams/${TEAM}/api-keys?pageSize=100`,
    `https://management-api.x.ai/auth/teams/${TEAM}/api-keys?pageSize=100&paginationToken=next-page`,
  ]);
  const usageCall = stub.calls.find((c) => c.url.endsWith('/usage'))!;
  assert.equal(usageCall.url, `https://management-api.x.ai/v1/billing/teams/${TEAM}/usage`);
  assert.equal(usageCall.init?.method, 'POST');
  assert.deepEqual(JSON.parse(String(usageCall.init?.body)), {
    analyticsRequest: {
      timeRange: { startTime: '2026-12-13 08:00:00', endTime: '2026-12-14 11:00:00', timezone: 'Etc/GMT' },
      timeUnit: 'TIME_UNIT_HOUR',
      values: [{ name: 'usd', aggregation: 'AGGREGATION_SUM' }],
      groupBy: ['api_key_id', 'description', 'request_ip'],
      filters: [],
    },
  });
  for (const c of stub.calls) assert.ok(!c.url.includes(SECRET) && !String(c.init?.body ?? '').includes(SECRET));
});

test('xai: HTTP 401 makes poll throw, with no key and no team id in the message', async (t) => {
  const stub = stubFetch(() => new Response(`{"error":"bad key ${SECRET}"}`, { status: 401 }));
  t.after(stub.restore);
  await assert.rejects(xai.poll(ENV, NOW), (e: Error) => {
    assert.equal(e.message, 'xai /auth/teams/{teamId}/api-keys answered HTTP 401');
    assert.ok(!e.message.includes(SECRET) && !e.message.includes(TEAM));
    return true;
  });
});
