// Alert once-ledger and delivery. An alert is stored first; it is sent only if its
// dedup value is new. A failed send stays unsent and is tried again on the next run.
import type { Alert, Db } from './types.ts';
import { scrub } from './redact.ts';

export type Env = Record<string, string | undefined>;
export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

/** Store new alerts. Returns how many were new. */
export async function record(db: Db, alerts: Alert[], now: Date): Promise<number> {
  let added = 0;
  for (const a of alerts) {
    const r = await db
      .prepare(
        `INSERT INTO alerts (dedup, rule, vendor, key_id, title, body, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (dedup) DO NOTHING`,
      )
      .bind(a.dedup, a.rule, a.vendor, a.keyId, scrub(a.title), scrub(a.body), now.toISOString())
      .run();
    added += r.meta.changes;
  }
  return added;
}

/** Send each unsent alert to each configured channel. Returns how many were sent. */
export async function deliver(db: Db, env: Env, now: Date, fetcher: Fetch = fetch): Promise<number> {
  const { results } = await db
    .prepare('SELECT dedup, rule, vendor, title, body FROM alerts WHERE sent_at IS NULL ORDER BY created_at LIMIT 50')
    .all<{ dedup: string; rule: string; vendor: string; title: string; body: string }>();
  let sent = 0;
  for (const a of results) {
    const text = `keywatch: ${a.title}\n${a.body}`;
    const sends: Promise<Response>[] = [];
    if (env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID)
      sends.push(
        fetcher(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text }),
        }),
      );
    if (env.SLACK_WEBHOOK_URL)
      sends.push(
        fetcher(env.SLACK_WEBHOOK_URL, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text }),
        }),
      );
    if (env.ALERT_WEBHOOK_URL)
      sends.push(
        fetcher(env.ALERT_WEBHOOK_URL, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ rule: a.rule, vendor: a.vendor, title: a.title, body: a.body, dedup: a.dedup }),
        }),
      );
    if (sends.length === 0) continue; // no channel yet: keep the alert unsent
    const done = await Promise.allSettled(sends);
    if (done.some((d) => d.status === 'fulfilled' && d.value.ok)) {
      await db.prepare('UPDATE alerts SET sent_at = ? WHERE dedup = ?').bind(now.toISOString(), a.dedup).run();
      sent++;
    } else {
      console.error(`keywatch: alert ${a.rule} for ${a.vendor} was not delivered`);
    }
  }
  return sent;
}
