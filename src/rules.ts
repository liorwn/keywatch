// Detection rules. Each reads the database and returns alerts; the `dedup` value
// makes each alert fire once. Run after each poll and after each billing mail.
import type { Alert, Charge, Db, Sighting } from './types.ts';
import { addHours, dayOf, hourOf } from './types.ts';
import type { Settings } from './settings.ts';

const usd = (n: number) => `$${n.toFixed(2)}`;
const keyName = (k: { key_id: string; label?: string | null; tail?: string | null }) =>
  k.label ? `"${k.label}"` : k.tail ? `…${k.tail}` : k.key_id ? `key ${k.key_id.slice(0, 8)}` : 'the account';

function isoWeek(d: Date): string {
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  t.setUTCDate(t.getUTCDate() + 4 - (t.getUTCDay() || 7));
  const week = Math.ceil(((t.getTime() - Date.UTC(t.getUTCFullYear(), 0, 1)) / 86_400_000 + 1) / 7);
  return `${t.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

interface KeyRow {
  vendor: string;
  key_id: string;
  label: string;
  tail: string;
  disabled: number;
  limit_usd: number | null;
  last_used_at: string | null;
  created_at: string | null;
  first_seen: string;
}

export interface RuleInput {
  now: Date;
  sightings?: Sighting[];
  charges?: Charge[];
  /** Your own usage in the last 24 hours per vendor, in USD. Absent = rule off. */
  ownDayUsd?: Map<string, number>;
  /** Vendors whose adapter reports a spend limit (so "no limit" is a fact, not a gap). */
  reportsLimit?: Set<string>;
  /** Vendors whose adapter reports a last-use time for each key. */
  reportsLastUsed?: Set<string>;
}

export async function evaluate(db: Db, s: Settings, input: RuleInput): Promise<Alert[]> {
  const { now } = input;
  const alerts: Alert[] = [];
  const thisHour = hourOf(now);
  const lastHour = hourOf(addHours(now, -1));
  const dayAgo = hourOf(addHours(now, -24));
  const baseFrom = hourOf(addHours(now, -24 * 14));

  const keys = new Map<string, KeyRow>();
  for (const k of (await db.prepare('SELECT * FROM keys').all<KeyRow>()).results) keys.set(`${k.vendor}|${k.key_id}`, k);
  const nameOf = (vendor: string, keyId: string) => keyName(keys.get(`${vendor}|${keyId}`) ?? { key_id: keyId });

  // One pass over the last 14 days, grouped per key: the two newest hours, the
  // last 24 hours, and the older baseline.
  const { results: agg } = await db
    .prepare(
      `SELECT vendor, key_id,
         SUM(CASE WHEN hour = ? THEN spend_usd ELSE 0 END) AS h0,
         SUM(CASE WHEN hour = ? THEN spend_usd ELSE 0 END) AS h1,
         SUM(CASE WHEN hour > ? THEN spend_usd ELSE 0 END) AS d,
         SUM(CASE WHEN hour < ? THEN spend_usd ELSE 0 END) AS base,
         MAX(CASE WHEN hour < ? AND spend_usd > 0 THEN hour END) AS prev_use
       FROM readings WHERE kind = 'usage' AND hour >= ? GROUP BY vendor, key_id`,
    )
    .bind(thisHour, lastHour, dayAgo, lastHour, lastHour, baseFrom)
    .all<{ vendor: string; key_id: string; h0: number; h1: number; d: number; base: number; prev_use: string | null }>();

  const vendorDay = new Map<string, number>();
  for (const r of agg) {
    vendorDay.set(r.vendor, (vendorDay.get(r.vendor) ?? 0) + r.d);
    const who = nameOf(r.vendor, r.key_id);
    const hourLimit = s.num('spend.hour_usd', r.vendor, r.key_id);
    for (const [hour, spent] of [[thisHour, r.h0], [lastHour, r.h1]] as const) {
      if (spent > hourLimit)
        alerts.push({
          dedup: `spend_hour:${r.vendor}:${r.key_id}:${hour}`,
          rule: 'spend_hour', vendor: r.vendor, keyId: r.key_id,
          title: `${r.vendor}: ${who} spent ${usd(spent)} in one hour`,
          body: `Hour ${hour}Z. Limit for one hour: ${usd(hourLimit)}.`,
        });
      const mean = r.base / (24 * 14);
      if (spent >= s.num('spike.min_usd', r.vendor, r.key_id) && r.base > 0 && spent > mean * s.num('spike.factor', r.vendor, r.key_id))
        alerts.push({
          dedup: `spike:${r.vendor}:${r.key_id}:${hour}`,
          rule: 'spike', vendor: r.vendor, keyId: r.key_id,
          title: `${r.vendor}: ${who} spend jumped to ${usd(spent)} in one hour`,
          body: `Hour ${hour}Z. The 14-day mean for one hour is ${usd(mean)}.`,
        });
    }
    const dayLimit = s.num('spend.day_usd', r.vendor, r.key_id);
    if (r.d > dayLimit)
      alerts.push({
        dedup: `spend_day:${r.vendor}:${r.key_id}:${dayOf(now)}`,
        rule: 'spend_day', vendor: r.vendor, keyId: r.key_id,
        title: `${r.vendor}: ${who} spent ${usd(r.d)} in 24 hours`,
        body: `Limit for 24 hours: ${usd(dayLimit)}.`,
      });

    // A key that was idle for a long time, or that is disabled, and spends now.
    const k = keys.get(`${r.vendor}|${r.key_id}`);
    if (r.h0 + r.h1 > 0 && k) {
      const dormantDays = s.num('dormant.days', r.vendor, r.key_id);
      // With no earlier use on record, count from the first time keywatch saw the key,
      // so a new install does not call each old key dormant.
      const knownSince = new Date(k.first_seen);
      const lastUse = r.prev_use ? new Date(`${r.prev_use}:00:00Z`) : null;
      const idleDays = ((lastUse ?? knownSince).getTime() - now.getTime()) / -86_400_000;
      if (k.disabled || idleDays >= dormantDays)
        alerts.push({
          dedup: `dormant:${r.vendor}:${r.key_id}:${dayOf(now)}`,
          rule: 'dormant_active', vendor: r.vendor, keyId: r.key_id,
          title: `${r.vendor}: ${who} is in use again`,
          body: k.disabled
            ? `The key is marked disabled, but the vendor reports ${usd(r.h0 + r.h1)} of new spend.`
            : `No use for ${Math.floor(idleDays)} days, then ${usd(r.h0 + r.h1)} of new spend. If you did not start this, revoke the key.`,
        });
    }
  }

  // A model or an IP that a key shows for the first time, after its baseline period.
  for (const g of input.sightings ?? []) {
    const k = keys.get(`${g.vendor}|${g.keyId}`);
    const knownHours = k ? (now.getTime() - new Date(k.first_seen).getTime()) / 3_600_000 : 0;
    if (knownHours < s.num('baseline.hours', g.vendor, g.keyId)) continue;
    alerts.push({
      dedup: `new_${g.dim}:${g.vendor}:${g.keyId}:${g.value}`,
      rule: `new_${g.dim}`, vendor: g.vendor, keyId: g.keyId,
      title: `${g.vendor}: ${nameOf(g.vendor, g.keyId)} used a new ${g.dim === 'ip' ? 'IP address' : 'model'}: ${g.value}`,
      body: `This key did not use this ${g.dim === 'ip' ? 'address' : 'model'} before.`,
    });
  }

  // Key hygiene: one alert each week for each vendor, with the keys in one list.
  // An account can hold hundreds of keys; one alert for each would be noise.
  const week = isoWeek(now);
  const noLimit = new Map<string, string[]>();
  const idle = new Map<string, string[]>();
  const add = (m: Map<string, string[]>, vendor: string, name: string) => m.set(vendor, [...(m.get(vendor) ?? []), name]);
  for (const k of keys.values()) {
    if (k.disabled) continue;
    if (k.limit_usd == null && input.reportsLimit?.has(k.vendor) && s.num('no_limit.alert', k.vendor, k.key_id) > 0)
      add(noLimit, k.vendor, keyName(k));
    // With no last-use time from the vendor, count only from the first time keywatch saw the key.
    const last = k.last_used_at ?? (input.reportsLastUsed?.has(k.vendor) ? k.created_at : null) ?? k.first_seen;
    if ( (now.getTime() - new Date(last).getTime()) / 86_400_000 >= s.num('idle.days', k.vendor, k.key_id))
      add(idle, k.vendor, `${keyName(k)} (${last.slice(0, 10)})`);
  }
  const list = (names: string[]) => names.slice(0, 15).join(', ') + (names.length > 15 ? `, and ${names.length - 15} more` : '');
  for (const [vendor, names] of noLimit)
    alerts.push({
      dedup: `no_limit:${vendor}:${week}`,
      rule: 'no_limit', vendor, keyId: '',
      title: `${vendor}: ${names.length} live ${names.length === 1 ? 'key has' : 'keys have'} no spend limit`,
      body: `A leaked key with no limit can spend without end. Set a limit at the vendor. Keys: ${list(names)}.`,
    });
  for (const [vendor, names] of idle)
    alerts.push({
      dedup: `idle:${vendor}:${week}`,
      rule: 'idle_live', vendor, keyId: '',
      title: `${vendor}: ${names.length} live ${names.length === 1 ? 'key is' : 'keys are'} not used`,
      body: `A key that you do not use can only be used by another person. Revoke it. Keys and last use: ${list(names)}.`,
    });

  // Billing charges from mail.
  for (const c of input.charges ?? []) {
    if (s.num('charge.alert_each', c.vendor) > 0)
      alerts.push({
        dedup: `charge:${c.vendor}:${c.ref}`,
        rule: 'charge', vendor: c.vendor, keyId: '',
        title: `${c.vendor}: ${c.kind === 'topup' ? 'auto top-up' : 'charge'} of ${usd(c.amountUsd)}`,
        body: `At ${c.at.slice(0, 16)}Z. If you do not expect this spend, check the account now.`,
      });
  }
  const { results: chargeDay } = await db
    .prepare(`SELECT vendor, SUM(spend_usd) AS total, COUNT(*) AS n FROM readings WHERE kind = 'charge' AND hour > ? GROUP BY vendor`)
    .bind(dayAgo)
    .all<{ vendor: string; total: number; n: number }>();
  for (const c of chargeDay) {
    const limit = s.num('charge.day_usd', c.vendor);
    if (c.total > limit)
      alerts.push({
        dedup: `charge_day:${c.vendor}:${dayOf(now)}`,
        rule: 'charge_day', vendor: c.vendor, keyId: '',
        title: `${c.vendor}: ${c.n} charges, ${usd(c.total)} in 24 hours`,
        body: `Limit for 24 hours: ${usd(limit)}.`,
      });
  }

  // Vendor spend that your own ledger does not explain.
  if (input.ownDayUsd) {
    for (const [vendor, spent] of vendorDay) {
      const own = input.ownDayUsd.get(vendor) ?? 0;
      const gap = spent - own;
      if (gap > s.num('unexplained.day_usd', vendor))
        alerts.push({
          dedup: `unexplained:${vendor}:${dayOf(now)}`,
          rule: 'unexplained', vendor, keyId: '',
          title: `${vendor}: ${usd(gap)} of spend in 24 hours that your ledger does not show`,
          body: `The vendor reports ${usd(spent)}. Your ledger shows ${usd(own)}.`,
        });
    }
  }
  return alerts;
}
