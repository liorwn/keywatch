// The OpenAI adapter against fixtures built from the response examples in the vendor's docs.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { OPENAI_PRICES, openai } from '../src/vendors/openai.ts';

const SECRET = 'sk-admin-test-secret-000000000000000000000000';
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

const project = (id: string) => ({ id, object: 'organization.project', name: 'Project example', created_at: 1711471533, archived_at: null, status: 'active' });
const key = (over: Record<string, unknown>) => ({
  object: 'organization.project.api_key',
  redacted_value: 'sk-abc...def',
  name: 'Production key',
  created_at: 1711471533,
  status: 'active',
  last_used_at: 1711471534,
  id: 'key_abc',
  ...over,
});
// The completions result of the doc example, grouped by key and model.
const result = (over: Record<string, unknown>) => ({
  object: 'organization.usage.completions.result',
  input_tokens: 1000,
  input_cached_tokens: 400,
  input_cache_write_tokens: 100,
  input_cache_write_30m_tokens: 75,
  input_cache_write_12h_tokens: 25,
  input_uncached_tokens: 500,
  output_tokens: 500,
  num_model_requests: 5,
  project_id: null,
  api_key_id: 'key_abc',
  model: 'gpt-6.2-sol',
  ...over,
});
const HOUR_08 = Date.UTC(2026, 11, 14, 8) / 1000;

test('openai: keys of each project and hourly dollars, with each list paged', async (t) => {
  const stub = stubFetch((url) => {
    const after = url.includes('after=');
    if (url.includes('/projects/proj_abc/api_keys'))
      return after
        ? { object: 'list', data: [key({ id: 'key_revoked', name: 'Revoked API Key', status: 'inactive', last_used_at: null })], last_id: 'key_revoked', has_more: false }
        : { object: 'list', data: [key({ spend_limit: { currency: 'USD', enforcement: { status: 'inactive' }, interval: 'month', threshold_amount: 10000 } })], last_id: 'key_abc', has_more: true };
    if (url.includes('/projects/proj_xyz/api_keys')) return { object: 'list', data: [key({ id: 'key_xyz', spend_limit: null })], last_id: 'key_xyz', has_more: false };
    if (url.includes('/organization/projects'))
      return after ? { object: 'list', data: [project('proj_xyz')], last_id: 'proj_xyz', has_more: false } : { object: 'list', data: [project('proj_abc')], last_id: 'proj_abc', has_more: true };
    if (url.includes('/organization/usage/completions'))
      return url.includes('page=')
        ? { object: 'page', data: [{ object: 'bucket', start_time: HOUR_08 + 3600, end_time: HOUR_08 + 7200, results: [result({ api_key_id: 'key_xyz', model: 'some-new-model', input_tokens: 1_000_000, input_cached_tokens: 0, input_cache_write_tokens: 0, input_cache_write_12h_tokens: 0, input_uncached_tokens: undefined, output_tokens: 0, num_model_requests: 1 })] }], has_more: false, next_page: null }
        : { object: 'page', data: [{ object: 'bucket', start_time: HOUR_08, end_time: HOUR_08 + 3600, results: [result({})] }], has_more: true, next_page: 'page_AAAAAGdGxdEiJdKOAAAAAGcqsYA=' };
    return new Response('{}', { status: 404 });
  });
  t.after(stub.restore);
  const snap = await openai.poll({ OPENAI_ADMIN_KEY: SECRET }, NOW);

  assert.deepEqual(snap.keys, [
    { id: 'key_abc', label: 'Production key', tail: '.def', disabled: false, limitUsd: 100, createdAt: '2024-03-26T16:45:33.000Z', lastUsedAt: '2024-03-26T16:45:34.000Z' },
    { id: 'key_revoked', label: 'Revoked API Key', tail: '.def', disabled: true, limitUsd: null, createdAt: '2024-03-26T16:45:33.000Z', lastUsedAt: undefined },
    { id: 'key_xyz', label: 'Production key', tail: '.def', disabled: false, limitUsd: null, createdAt: '2024-03-26T16:45:33.000Z', lastUsedAt: '2024-03-26T16:45:34.000Z' },
  ]);
  for (const k of snap.keys) assert.ok((k.tail ?? '').length <= 4);

  assert.equal(snap.usage.length, 2);
  const [sol, unknown] = snap.usage;
  // gpt-6.2-sol per million: 500 uncached at $2, 400 cached at $0.10, 75 written (30m) at $2.50,
  // 25 written (12h) at $5, 500 output at $10.
  assert.deepEqual({ keyId: sol!.keyId, model: sol!.model, hour: sol!.hour, requests: sol!.requests }, { keyId: 'key_abc', model: 'gpt-6.2-sol', hour: '2026-12-14T08', requests: 5 });
  assert.ok(Math.abs(sol!.spendUsd - 0.0063525) < 1e-9, `got ${sol!.spendUsd}`);
  // An unknown model takes the fallback price. With no input_uncached_tokens the adapter derives it.
  assert.deepEqual({ keyId: unknown!.keyId, hour: unknown!.hour }, { keyId: 'key_xyz', hour: '2026-12-14T09' });
  assert.equal(unknown!.spendUsd, OPENAI_PRICES.unknownModelPrice[1]);

  const usageUrls = stub.calls.map((c) => c.url).filter((u) => u.includes('/usage/'));
  assert.equal(usageUrls.length, 2);
  assert.ok(usageUrls[0]!.includes(`start_time=${Date.UTC(2026, 11, 13, 8) / 1000}&bucket_width=1h&group_by=api_key_id&group_by=model`), usageUrls[0]);
  assert.match(usageUrls[1]!, /&page=page_AAAAAGdGxdEiJdKOAAAAAGcqsYA%3D$/);
  assert.ok(stub.calls.some((c) => c.url.includes('/organization/projects?limit=100&after=proj_abc')), 'the project list is paged');
  assert.ok(stub.calls.some((c) => c.url.includes('/projects/proj_abc/api_keys?limit=100&after=key_abc')), 'the key list is paged');
  for (const c of stub.calls) {
    assert.ok(c.url.startsWith('https://api.openai.com/v1/organization/'));
    assert.ok(!c.url.includes(SECRET), 'the key is not in a URL');
  }
});

test('openai: longest model prefix wins', async (t) => {
  const stub = stubFetch((url) =>
    url.includes('/usage/')
      ? { data: [{ start_time: HOUR_08, results: [result({ model: 'gpt-5.4-mini-2026-03-17', input_tokens: 1_000_000, input_cached_tokens: 0, input_cache_write_tokens: 0, input_cache_write_12h_tokens: 0, input_uncached_tokens: 1_000_000, output_tokens: 0 })] }], has_more: false }
      : { data: [], has_more: false },
  );
  t.after(stub.restore);
  const snap = await openai.poll({ OPENAI_ADMIN_KEY: SECRET }, NOW);
  assert.equal(snap.usage[0]!.spendUsd, 0.75); // gpt-5.4-mini, not gpt-5.4 ($2.50)
});

test('openai: HTTP 401 makes poll throw, with no key in the message', async (t) => {
  const stub = stubFetch(() => new Response(`{"error":{"message":"Incorrect API key provided: ${SECRET}"}}`, { status: 401 }));
  t.after(stub.restore);
  await assert.rejects(openai.poll({ OPENAI_ADMIN_KEY: SECRET }, NOW), (e: Error) => {
    assert.equal(e.message, 'openai /organization/projects answered HTTP 401');
    assert.ok(!e.message.includes(SECRET));
    return true;
  });
});
