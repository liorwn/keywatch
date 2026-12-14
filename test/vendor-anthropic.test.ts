// The Anthropic adapter against fixtures built from the response examples in the vendor's docs.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { KeyInfo } from '../src/types.ts';
import { ANTHROPIC_PRICES, anthropic } from '../src/vendors/anthropic.ts';

const SECRET = 'sk-ant-admin01-test-secret-0000000000000000';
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

const keyPage = {
  data: [
    {
      id: 'apikey_01BcDeFgHjKmNpQrStUvWxYz',
      created_at: '2024-10-30T23:58:27.427722Z',
      name: 'Developer Key',
      partial_key_hint: 'sk-ant-api03-R2D...igAA',
      status: 'active',
      type: 'api_key',
    },
  ],
  first_id: 'apikey_01BcDeFgHjKmNpQrStUvWxYz',
  has_more: true,
  last_id: 'apikey_01BcDeFgHjKmNpQrStUvWxYz',
};
const keyPage2 = {
  data: [{ id: 'apikey_02', created_at: '2025-01-01T00:00:00Z', name: 'Old Key', partial_key_hint: null, status: 'archived', type: 'api_key' }],
  has_more: false,
  last_id: 'apikey_02',
};
const result = (over: Record<string, unknown>) => ({
  api_key_id: 'apikey_01BcDeFgHjKmNpQrStUvWxYz',
  cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 },
  cache_read_input_tokens: 200,
  model: 'claude-opus-5-5',
  output_tokens: 500,
  server_tool_use: { web_search_requests: 10 },
  uncached_input_tokens: 1500,
  ...over,
});
const usagePage = {
  data: [{ starting_at: '2026-12-14T08:00:00Z', ending_at: '2026-12-14T09:00:00Z', results: [result({})] }],
  has_more: true,
  next_page: 'page_MjAyNS0wNS0xNFQwMDowMDowMFo=',
};
const usagePage2 = {
  data: [
    {
      starting_at: '2026-12-14T09:00:00Z',
      ending_at: '2026-12-14T10:00:00Z',
      results: [
        result({ api_key_id: null, model: 'claude-some-future-model', uncached_input_tokens: 1_000_000, cache_read_input_tokens: 0, output_tokens: 0 }),
        result({ model: 'claude-opus-4-1-20250805', uncached_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0, cache_creation: { ephemeral_5m_input_tokens: 1_000_000, ephemeral_1h_input_tokens: 1_000_000 } }),
      ],
    },
  ],
  has_more: false,
  next_page: null,
};

test('anthropic: keys and hourly dollars, with both lists paged', async (t) => {
  const stub = stubFetch((url) => {
    if (url.includes('/v1/organizations/api_keys')) return url.includes('after_id=') ? keyPage2 : keyPage;
    if (url.includes('/v1/organizations/usage_report/messages')) return url.includes('page=') ? usagePage2 : usagePage;
    return new Response('{}', { status: 404 });
  });
  t.after(stub.restore);
  const snap = await anthropic.poll({ ANTHROPIC_ADMIN_KEY: SECRET }, NOW);

  const keys: KeyInfo[] = snap.keys;
  const expected: KeyInfo[] = [
    { id: 'apikey_01BcDeFgHjKmNpQrStUvWxYz', label: 'Developer Key', tail: 'igAA', disabled: false, createdAt: '2024-10-30T23:58:27.427722Z' },
    { id: 'apikey_02', label: 'Old Key', tail: '', disabled: true, createdAt: '2025-01-01T00:00:00Z' },
  ];
  assert.deepEqual(keys, expected);
  for (const k of keys) {
    assert.ok((k.tail ?? '').length <= 4);
    assert.equal(k.limitUsd, undefined, 'the vendor has no limit per key');
  }

  assert.equal(snap.usage.length, 3);
  const [opus, unknown, cacheWrites] = snap.usage;
  // claude-opus-5-5: 1500 input at $4, 200 cache read at $0.20, 500 output at $20, per million.
  assert.deepEqual({ keyId: opus!.keyId, model: opus!.model, hour: opus!.hour }, { keyId: 'apikey_01BcDeFgHjKmNpQrStUvWxYz', model: 'claude-opus-5-5', hour: '2026-12-14T08' });
  assert.ok(Math.abs(opus!.spendUsd - 0.01604) < 1e-9, `got ${opus!.spendUsd}`);
  // An unknown model takes the fallback price; a null api_key_id gives no key id.
  assert.equal(unknown!.keyId, undefined);
  assert.equal(unknown!.hour, '2026-12-14T09');
  assert.equal(unknown!.spendUsd, ANTHROPIC_PRICES.unknownModelPrice[1]);
  // The longest prefix wins: claude-opus-4-1, not claude-opus-4. $18.75 + $30 of cache writes.
  assert.ok(Math.abs(cacheWrites!.spendUsd - 48.75) < 1e-9, `got ${cacheWrites!.spendUsd}`);

  const usageUrls = stub.calls.map((c) => c.url).filter((u) => u.includes('usage_report'));
  assert.equal(usageUrls.length, 2);
  assert.match(usageUrls[0]!, /starting_at=2026-12-13T08%3A00%3A00\.000Z&bucket_width=1h&group_by\[\]=api_key_id&group_by\[\]=model/);
  assert.match(usageUrls[1]!, /&page=page_MjAyNS0wNS0xNFQwMDowMDowMFo%3D$/);
  assert.match(stub.calls.find((c) => c.url.includes('api_keys?') && c.url.includes('after_id'))!.url, /after_id=apikey_01BcDeFgHjKmNpQrStUvWxYz/);
  for (const c of stub.calls) {
    assert.ok(!c.url.includes(SECRET), 'the key is not in a URL');
    assert.equal((c.init?.headers as Record<string, string>)['x-api-key'], SECRET);
  }
});

test('anthropic: HTTP 401 makes poll throw, with no key in the message', async (t) => {
  const stub = stubFetch(() => new Response(`{"error":"invalid x-api-key ${SECRET}"}`, { status: 401 }));
  t.after(stub.restore);
  await assert.rejects(anthropic.poll({ ANTHROPIC_ADMIN_KEY: SECRET }, NOW), (e: Error) => {
    assert.equal(e.message, 'anthropic /v1/organizations/api_keys answered HTTP 401');
    assert.ok(!e.message.includes(SECRET));
    return true;
  });
});
