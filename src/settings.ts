// Thresholds and switches. A row in the `settings` table overrides a default below.
// Name forms, most specific wins: 'name', 'name@vendor', 'name@vendor/key_id'.
import type { Db } from './types.ts';

export const DEFAULTS: Record<string, number> = {
  'spend.hour_usd': 5, // alert when one key spends more than this in one hour
  'spend.day_usd': 50, // … or more than this in 24 hours
  'spike.factor': 10, // alert when an hour is this many times the 14-day hourly mean
  'spike.min_usd': 1, // … and at least this much
  'baseline.hours': 24, // a key younger than this raises no new-model or new-IP alert
  'dormant.days': 14, // a key idle for this long that spends again raises an alert
  'idle.days': 30, // a live key idle for this long raises a weekly "revoke it" alert
  'no_limit.alert': 1, // weekly alert for each live key with no spend limit (0 = off)
  'charge.alert_each': 1, // alert on each billing charge mail (0 = only above charge.day_usd)
  'charge.day_usd': 100, // alert when charges in 24 hours pass this
  'unexplained.day_usd': 2, // alert when vendor spend passes your own ledger by this in 24 hours
  'retention.readings_days': 180,
  'retention.ip_days': 180,
  'retention.alerts_days': 365,
};

export class Settings {
  private rows: Map<string, string>;
  constructor(rows: Map<string, string>) {
    this.rows = rows;
  }

  static async load(db: Db): Promise<Settings> {
    const { results } = await db.prepare('SELECT name, value FROM settings').all<{ name: string; value: string }>();
    return new Settings(new Map(results.map((r) => [r.name, r.value])));
  }

  num(name: string, vendor?: string, keyId?: string): number {
    const tries = [
      vendor && keyId ? `${name}@${vendor}/${keyId}` : null,
      vendor ? `${name}@${vendor}` : null,
      name,
    ];
    for (const t of tries) {
      if (!t) continue;
      const v = this.rows.get(t);
      if (v !== undefined && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
    }
    const d = DEFAULTS[name];
    if (d === undefined) throw new Error(`unknown setting: ${name}`);
    return d;
  }
}
