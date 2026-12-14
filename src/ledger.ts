// Optional: your own usage ledger. If LEDGER_URL is set, keywatch reads what YOU
// spent in the last 24 hours and alerts when the vendor reports more.
//   GET {LEDGER_URL}?since=<ISO time>   (Authorization: Bearer {LEDGER_TOKEN})
//   -> [{ "vendor": "openrouter", "spend_usd": 1.23 }, ...]
import type { Env, Fetch } from './alerts.ts';

export async function ownDayUsd(env: Env, now: Date, fetcher: Fetch = fetch): Promise<Map<string, number> | undefined> {
  if (!env.LEDGER_URL) return undefined;
  const url = new URL(env.LEDGER_URL);
  url.searchParams.set('since', new Date(now.getTime() - 86_400_000).toISOString());
  const res = await fetcher(url.toString(), {
    headers: env.LEDGER_TOKEN ? { authorization: `Bearer ${env.LEDGER_TOKEN}` } : {},
  });
  // A ledger that does not answer must not look like "you spent nothing".
  if (!res.ok) throw new Error(`ledger answered HTTP ${res.status}`);
  const out = new Map<string, number>();
  for (const r of (await res.json()) as { vendor: string; spend_usd: number }[])
    out.set(r.vendor, (out.get(r.vendor) ?? 0) + Number(r.spend_usd || 0));
  return out;
}
