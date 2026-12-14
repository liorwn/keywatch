// One hourly run: poll each configured vendor, store, evaluate, alert, prune.
import type { Charge, Db, Sighting, VendorAdapter } from './types.ts';
import type { Env, Fetch } from './alerts.ts';
import { deliver, record } from './alerts.ts';
import { ownDayUsd } from './ledger.ts';
import { evaluate } from './rules.ts';
import { scrub } from './redact.ts';
import { Settings } from './settings.ts';
import { ingest, prune, recordCharge } from './store.ts';

export interface RunResult {
  polled: string[];
  failed: string[];
  newAlerts: number;
  sent: number;
}

export async function runOnce(
  db: Db, env: Env, now: Date, vendors: VendorAdapter[], fetcher: Fetch = fetch,
): Promise<RunResult> {
  const settings = await Settings.load(db);
  const sightings: Sighting[] = [];
  const polled: string[] = [];
  const failed: string[] = [];
  const extra = [];
  for (const v of vendors) {
    if (!v.secrets.every((name) => env[name])) continue;
    try {
      sightings.push(...(await ingest(db, v.name, await v.poll(env, now), now)));
      polled.push(v.name);
    } catch (e) {
      // A vendor that stops answering is itself worth an alert: a revoked or
      // changed management key makes the watch blind.
      failed.push(v.name);
      console.error(`keywatch: ${v.name} poll failed: ${scrub(String(e))}`);
      extra.push({
        dedup: `poll_failed:${v.name}:${now.toISOString().slice(0, 10)}`,
        rule: 'poll_failed', vendor: v.name, keyId: '',
        title: `${v.name}: keywatch cannot read this account`,
        body: `${scrub(String(e))}. Until this is fixed, keywatch does not see spend on this vendor.`,
      });
    }
  }
  let own: Map<string, number> | undefined;
  try {
    own = await ownDayUsd(env, now, fetcher);
  } catch (e) {
    console.error(`keywatch: ledger read failed: ${scrub(String(e))}`);
  }
  const alerts = await evaluate(db, settings, {
    now, sightings, ownDayUsd: own,
    reportsLimit: new Set(vendors.filter((v) => v.reportsLimit).map((v) => v.name)),
    reportsLastUsed: new Set(vendors.filter((v) => v.reportsLastUsed).map((v) => v.name)),
  });
  const newAlerts = await record(db, [...alerts, ...extra], now);
  const sent = await deliver(db, env, now, fetcher);
  if (now.getUTCHours() === 3)
    await prune(db, now, {
      readings: settings.num('retention.readings_days'),
      ip: settings.num('retention.ip_days'),
      alerts: settings.num('retention.alerts_days'),
    });
  console.log(`keywatch: polled=${polled.join(',') || 'none'} failed=${failed.join(',') || 'none'} new_alerts=${newAlerts} sent=${sent}`);
  return { polled, failed, newAlerts, sent };
}

/** A billing mail arrived. Returns true if it was a new charge. */
export async function onCharge(db: Db, env: Env, charge: Charge, now: Date, fetcher: Fetch = fetch): Promise<boolean> {
  if (!(await recordCharge(db, charge))) return false;
  const settings = await Settings.load(db);
  const alerts = await evaluate(db, settings, { now, charges: [charge] });
  await record(db, alerts, now);
  await deliver(db, env, now, fetcher);
  return true;
}
