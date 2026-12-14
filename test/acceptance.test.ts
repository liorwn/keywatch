import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Snapshot, VendorAdapter } from '../src/types.ts';
import { parseBillingMail } from '../src/mail.ts';
import { scrub } from '../src/redact.ts';
import { onCharge, runOnce } from '../src/run.ts';
import { prune } from '../src/store.ts';
import { fakeFetch, testDb } from './db.ts';

const ENV = { TELEGRAM_BOT_TOKEN: 'test-token', TELEGRAM_CHAT_ID: '1', FAKE_KEY: 'x' };
const at = (s: string) => new Date(s);
const vendor = (name: string, snap: () => Snapshot): VendorAdapter => ({ name, secrets: ['FAKE_KEY'], reportsLimit: true, reportsLastUsed: true, poll: async () => snap() });
const rules = (db: ReturnType<typeof testDb>) =>
  (db.raw.prepare('SELECT rule FROM alerts ORDER BY created_at, rule').all() as { rule: string }[]).map((r) => r.rule);

// 1. A real case: no usage data was in reach, and a stolen key made two $50 auto top-ups. Each top-up sent two mails (a notice and a receipt).
test('billing mail: the first top-up raises one alert, and its receipt does not raise a second', async () => {
  const db = testDb();
  const { calls, fetcher } = fakeFetch();
  const mails = [
    { from: 'no-reply@fireworks.ai', subject: 'Credit Auto Top-Up Successful - my-account', text: 'Auto top-up added $50.00 of credits to your account', date: at('2026-12-14T04:44:59Z') },
    { from: 'FIREWORKS.AI, INC. receipts@stripe.com', subject: 'Your FIREWORKS.AI, INC. receipt #0000-0000', text: 'You paid $50.00 on December 14, 2026', date: at('2026-12-14T04:46:12Z') },
  ];
  const first = parseBillingMail(mails[0]!);
  assert.deepEqual({ vendor: first?.vendor, amount: first?.amountUsd, kind: first?.kind }, { vendor: 'fireworks', amount: 50, kind: 'topup' });
  assert.equal(await onCharge(db, ENV, first!, mails[0]!.date, fetcher), true);
  assert.equal(calls.length, 1, 'alert sent after the first mail');
  assert.match(calls[0]!.body, /fireworks: auto top-up of \$50\.00/);

  assert.equal(await onCharge(db, ENV, parseBillingMail(mails[1]!)!, mails[1]!.date, fetcher), false);
  assert.equal(calls.length, 1, 'the receipt for the same charge is not a second alert');

  // The second top-up, 9 hours later, is a new charge.
  const second = parseBillingMail({ ...mails[0]!, date: at('2026-12-14T13:43:55Z') })!;
  assert.equal(await onCharge(db, ENV, second, at('2026-12-14T13:43:55Z'), fetcher), true);
  assert.equal(calls.length, 2);
});

test('billing mail: other mail is ignored', () => {
  const date = at('2026-12-14T00:00:00Z');
  assert.equal(parseBillingMail({ from: 'news@fireworks.ai', subject: 'New models this week', text: 'Try our $0.20 model', date }), null);
  assert.equal(parseBillingMail({ from: 'receipts@stripe.com', subject: 'Your ACME receipt', text: 'You paid $50.00', date }), null);
});

// 2. A real case: a retired key, never revoked, idle for weeks, then used by
// another person on a model it never called.
test('usage: a retired key that spends again raises an alert in the first hour', async () => {
  const db = testDb();
  const { calls, fetcher } = fakeFetch();
  let total = 10;
  let usage: Snapshot['usage'] = [];
  const or = vendor('openrouter', () => ({
    keys: [{ id: 'k_old', label: 'old deploy key', tail: 'f00d', limitUsd: 1000, cumulativeUsd: total, createdAt: '2026-06-01T00:00:00Z' }],
    usage,
  }));
  const run = (t: string) => runOnce(db, ENV, at(t), [or], fetcher);

  await run('2026-11-01T10:07:00Z'); // baseline: the lifetime total is not a spike
  await run('2026-11-01T11:07:00Z');
  // The key is old and idle, so the weekly "live but not used: revoke it" alert
  // is already there. Nobody acted on it.
  assert.deepEqual(rules(db), ['idle_live']);

  // 25 days later the key spends $40 in one hour on a model it never used.
  total = 50;
  usage = [{ keyId: 'k_old', model: 'google/gemini-pro', hour: '2026-11-26T03', spendUsd: 0, requests: 900 }];
  await run('2026-11-26T03:07:00Z');
  const fired = rules(db);
  assert.ok(fired.includes('dormant_active'), `dormant key alert, got ${fired}`);
  assert.ok(fired.includes('spend_hour'), `hour limit alert, got ${fired}`);
  assert.ok(fired.includes('new_model'), `new model alert, got ${fired}`);
  assert.ok(calls.some((c) => /old deploy key.{1,4}is in use again/.test(c.body)));
});

test('usage: a key with no limit and an idle live key each raise one alert a week', async () => {
  const db = testDb();
  const { fetcher } = fakeFetch();
  const v = vendor('openrouter', () => ({
    keys: [{ id: 'k1', label: 'old', limitUsd: null, cumulativeUsd: 0, createdAt: '2026-01-01T00:00:00Z' }],
    usage: [],
  }));
  await runOnce(db, ENV, at('2026-12-14T10:07:00Z'), [v], fetcher);
  await runOnce(db, ENV, at('2026-12-15T10:07:00Z'), [v], fetcher);
  assert.deepEqual(rules(db), ['idle_live', 'no_limit']);
});

test('ledger: vendor spend that your own ledger does not show raises an alert', async () => {
  const db = testDb();
  let total = 0;
  const v = vendor('openrouter', () => ({ keys: [{ id: 'k1', label: 'app', limitUsd: 100, cumulativeUsd: total }], usage: [] }));
  const calls: string[] = [];
  const fetcher = async (url: string, init?: RequestInit) => {
    if (url.startsWith('https://ledger.test')) return Response.json([{ vendor: 'openrouter', spend_usd: 1 }]);
    calls.push(String(init?.body));
    return new Response('{}');
  };
  const env = { ...ENV, LEDGER_URL: 'https://ledger.test/usage' };
  await runOnce(db, env, at('2026-12-14T10:07:00Z'), [v], fetcher);
  total = 4.5; // the vendor says $4.50, the ledger says $1.00
  await runOnce(db, env, at('2026-12-14T11:07:00Z'), [v], fetcher);
  assert.deepEqual(rules(db), ['unexplained']);
  assert.match(calls[0]!, /\$3\.50 of spend in 24 hours that your ledger does not show/);
});

test('usage: a vendor with no last-use time does not make an old, active key look idle', async () => {
  const db = testDb();
  const { fetcher } = fakeFetch();
  const hours = ['2026-12-14T09'];
  const v: VendorAdapter = {
    name: 'anthropic', secrets: ['FAKE_KEY'],
    poll: async () => ({
      keys: [{ id: 'k1', label: 'prod', createdAt: '2026-01-01T00:00:00Z' }, { id: 'k2', label: 'forgotten', createdAt: '2026-01-01T00:00:00Z' }],
      usage: hours.map((hour) => ({ keyId: 'k1', model: 'm', hour, spendUsd: 0.5 })),
    }),
  };
  await runOnce(db, ENV, at('2026-12-14T10:07:00Z'), [v], fetcher);
  assert.deepEqual(rules(db), [], 'an old key is not idle on the first day of the watch');
  hours.push('2027-01-20T09');
  await runOnce(db, ENV, at('2027-01-20T10:07:00Z'), [v], fetcher);
  const idle = db.raw.prepare(`SELECT body FROM alerts WHERE rule = 'idle_live'`).all() as { body: string }[];
  assert.equal(idle.length, 1);
  assert.match(idle[0]!.body, /forgotten/);
  assert.doesNotMatch(idle[0]!.body, /prod/);
});

// 3. Idempotent polling.
test('the same poll twice writes no new rows and sends no new alerts', async () => {
  const db = testDb();
  const { calls, fetcher } = fakeFetch();
  let total = 0;
  const v = vendor('openrouter', () => ({
    keys: [{ id: 'k1', label: 'app', limitUsd: 100, cumulativeUsd: total }],
    usage: [{ keyId: 'k1', model: 'm1', hour: '2026-12-14T10', spendUsd: 9, requests: 3 }],
  }));
  const count = () =>
    ['readings', 'keys', 'seen', 'alerts'].map((t) => (db.raw.prepare(`SELECT COUNT(*) AS n, TOTAL(${t === 'readings' ? 'spend_usd' : '0'}) AS s FROM ${t}`).get() as { n: number; s: number }));
  await runOnce(db, ENV, at('2026-12-14T10:07:00Z'), [v], fetcher);
  total = 9;
  await runOnce(db, ENV, at('2026-12-14T10:20:00Z'), [v], fetcher);
  const before = count();
  const sentBefore = calls.length;
  assert.ok(sentBefore > 0, 'the $9 hour passed the $5 limit, so an alert was sent');
  const again = await runOnce(db, ENV, at('2026-12-14T10:20:00Z'), [v], fetcher);
  assert.deepEqual(count(), before);
  assert.equal(again.newAlerts, 0);
  assert.equal(calls.length, sentBefore);
});

// 4. No key value in any output.
test('no full key value reaches the database or an alert', async () => {
  const secret = 'sk-or-v1-0000000000000000000000000000000000000000000000000000000000c0de';
  const db = testDb();
  const { calls, fetcher } = fakeFetch();
  const bad: VendorAdapter = { name: 'openrouter', secrets: ['FAKE_KEY'], poll: async () => { throw new Error(`401 for Bearer ${secret}`); } };
  const leaky = vendor('fireworks', () => ({ keys: [{ id: 'k1', label: 'main', tail: secret, limitUsd: 5, cumulativeUsd: 0 }], usage: [] }));
  await runOnce(db, ENV, at('2026-12-14T10:07:00Z'), [bad, leaky], fetcher);
  const dump = JSON.stringify(['readings', 'keys', 'seen', 'alerts'].map((t) => db.raw.prepare(`SELECT * FROM ${t}`).all())) + JSON.stringify(calls.map((c) => c.body));
  assert.ok(dump.includes('cannot read this account'), 'the failed poll raised an alert');
  assert.ok(!dump.includes(secret.slice(0, 20)), 'no key value in the database or in a sent alert');
  assert.equal(scrub(`key ${secret} end`), 'key …c0de end');
});

// Retention and indexes.
test('prune deletes rows past their retention', async () => {
  const db = testDb();
  db.raw.exec(`INSERT INTO readings (vendor, hour, spend_usd) VALUES ('v', '2026-01-01T00', 1), ('v', '2026-12-14T00', 1);
    INSERT INTO seen VALUES ('v', 'k', 'ip', '1.2.3.4', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'), ('v', 'k', 'model', 'm', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
    INSERT INTO alerts VALUES ('d1', 'r', 'v', '', 't', 'b', '2025-01-01T00:00:00Z', NULL);`);
  await prune(db, at('2026-12-14T03:00:00Z'), { readings: 180, ip: 180, alerts: 365 });
  const n = (t: string) => (db.raw.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n;
  assert.deepEqual([n('readings'), n('seen'), n('alerts')], [1, 1, 0]);
});

test('the hourly queries use an index', () => {
  const db = testDb();
  // 180 days x 24 hours x 20 keys = 86,400 rows, then fresh planner statistics.
  db.raw.exec(`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 86399)
    INSERT INTO readings (vendor, key_id, model, hour, spend_usd)
    SELECT 'v' || (i % 4), 'k' || (i % 20), '', strftime('%Y-%m-%dT%H', '2026-06-18 00:00:00', '+' || (i / 20) || ' hours'), 0.01 FROM n;
    ANALYZE;`);
  const plan = (sql: string) => (db.raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map((r) => r.detail).join(' | ');
  assert.match(plan(`SELECT vendor, key_id, SUM(spend_usd) FROM readings WHERE kind = 'usage' AND hour >= '2026-11-30T00' GROUP BY vendor, key_id`), /SEARCH readings USING (COVERING )?INDEX sqlite_autoindex_readings_1 \(hour>\?\)/);
  assert.match(plan(`SELECT dedup FROM alerts WHERE sent_at IS NULL ORDER BY created_at LIMIT 50`), /USING INDEX alerts_unsent/);
  assert.match(plan(`DELETE FROM seen WHERE dim = 'ip' AND last_seen < 'x'`), /USING (COVERING )?INDEX seen_last/);
});
