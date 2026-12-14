// Writes a vendor Snapshot into D1. A second run with the same snapshot changes nothing.
import type { Charge, Db, Sighting, Snapshot, Stmt } from './types.ts';
import { hourOf } from './types.ts';

const iso = (d: Date) => d.toISOString();

export async function ingest(db: Db, vendor: string, snap: Snapshot, now: Date): Promise<Sighting[]> {
  const nowIso = iso(now);
  const hour = hourOf(now);
  const stmts: Stmt[] = [];

  // Running totals: the hour's spend is this total minus the last one. The first
  // total ever is a baseline and writes no spend.
  const prev = new Map<string, number | null>();
  const { results } = await db
    .prepare('SELECT key_id, cum_usd FROM keys WHERE vendor = ?')
    .bind(vendor)
    .all<{ key_id: string; cum_usd: number | null }>();
  for (const r of results) prev.set(r.key_id, r.cum_usd);

  for (const k of snap.keys) {
    stmts.push(
      db
        .prepare(
          `INSERT INTO keys (vendor, key_id, label, tail, disabled, limit_usd, cum_usd, created_at, last_used_at, first_seen, last_seen)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (vendor, key_id) DO UPDATE SET
             label = excluded.label, tail = excluded.tail, disabled = excluded.disabled,
             limit_usd = excluded.limit_usd,
             cum_usd = COALESCE(excluded.cum_usd, keys.cum_usd),
             created_at = COALESCE(excluded.created_at, keys.created_at),
             last_used_at = COALESCE(excluded.last_used_at, keys.last_used_at),
             last_seen = excluded.last_seen`,
        )
        .bind(
          vendor,
          k.id,
          k.label ?? '',
          (k.tail ?? '').slice(-4),
          k.disabled ? 1 : 0,
          k.limitUsd ?? null,
          k.cumulativeUsd ?? null,
          k.createdAt ?? null,
          k.lastUsedAt ?? null,
          nowIso,
          nowIso,
        ),
    );
    if (k.cumulativeUsd !== undefined) {
      const before = prev.get(k.id);
      const delta = before == null ? 0 : k.cumulativeUsd - before;
      if (delta > 0) {
        stmts.push(
          db
            .prepare(
              `INSERT INTO readings (vendor, key_id, model, hour, kind, spend_usd) VALUES (?, ?, '', ?, 'usage', ?)
               ON CONFLICT (hour, vendor, key_id, model, kind, ref) DO UPDATE SET spend_usd = readings.spend_usd + excluded.spend_usd`,
            )
            .bind(vendor, k.id, hour, delta),
          db
            .prepare('UPDATE keys SET last_used_at = ? WHERE vendor = ? AND key_id = ?')
            .bind(nowIso, vendor, k.id),
        );
      }
    }
  }

  for (const u of snap.usage) {
    stmts.push(
      db
        .prepare(
          `INSERT INTO readings (vendor, key_id, model, hour, kind, spend_usd, requests) VALUES (?, ?, ?, ?, 'usage', ?, ?)
           ON CONFLICT (hour, vendor, key_id, model, kind, ref) DO UPDATE SET spend_usd = excluded.spend_usd, requests = excluded.requests`,
        )
        .bind(vendor, u.keyId ?? '', u.model ?? '', u.hour, u.spendUsd, u.requests ?? 0),
    );
  }
  // A key with spend in an hour was used in that hour, also when the vendor gives no last-use time.
  const usedAt = new Map<string, string>();
  for (const u of snap.usage)
    if (u.keyId && (u.spendUsd > 0 || (u.requests ?? 0) > 0) && u.hour > (usedAt.get(u.keyId) ?? '')) usedAt.set(u.keyId, u.hour);
  for (const [keyId, h] of usedAt)
    stmts.push(
      db
        .prepare('UPDATE keys SET last_used_at = ? WHERE vendor = ? AND key_id = ? AND COALESCE(last_used_at, \'\') < ?')
        .bind(`${h}:00:00.000Z`, vendor, keyId, `${h}:00:00.000Z`),
    );
  // An account can hold a thousand keys: write in chunks.
  for (let i = 0; i < stmts.length; i += 200) await db.batch(stmts.slice(i, i + 200));

  // Sightings: a model or an IP that this key shows for the first time.
  const fresh: Sighting[] = [];
  const dims = new Map<string, Sighting>();
  for (const u of snap.usage) {
    if (u.spendUsd <= 0 && !(u.requests && u.requests > 0)) continue;
    const keyId = u.keyId ?? '';
    if (u.model) dims.set(`${keyId}|model|${u.model}`, { vendor, keyId, dim: 'model', value: u.model });
    if (u.ip) dims.set(`${keyId}|ip|${u.ip}`, { vendor, keyId, dim: 'ip', value: u.ip });
  }
  for (const s of dims.values()) {
    const r = await db
      .prepare(
        `INSERT INTO seen (vendor, key_id, dim, value, first_seen, last_seen) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (vendor, key_id, dim, value) DO NOTHING`,
      )
      .bind(s.vendor, s.keyId, s.dim, s.value, nowIso, nowIso)
      .run();
    if (r.meta.changes > 0) fresh.push(s);
    else
      await db
        .prepare('UPDATE seen SET last_seen = ? WHERE vendor = ? AND key_id = ? AND dim = ? AND value = ?')
        .bind(nowIso, s.vendor, s.keyId, s.dim, s.value)
        .run();
  }
  return fresh;
}

/**
 * Record a billing charge from a mail. A receipt and a top-up notice for the same
 * charge (same vendor, same amount, within 15 minutes) count once. Returns true
 * if the charge is new.
 */
export async function recordCharge(db: Db, c: Charge): Promise<boolean> {
  const t = new Date(c.at).getTime();
  const from = new Date(t - 15 * 60_000).toISOString();
  const to = new Date(t + 15 * 60_000).toISOString();
  const dup = await db
    .prepare(
      `SELECT 1 AS x FROM readings
       WHERE hour >= ? AND hour <= ? AND vendor = ? AND kind = 'charge' AND spend_usd = ? AND ref >= ? AND ref <= ? LIMIT 1`,
    )
    .bind(from.slice(0, 13), to.slice(0, 13), c.vendor, c.amountUsd, from, to)
    .first();
  if (dup) return false;
  // ref holds the charge time, so two real charges in one hour are two rows.
  await db
    .prepare(
      `INSERT INTO readings (vendor, key_id, model, hour, kind, spend_usd, ref) VALUES (?, '', ?, ?, 'charge', ?, ?)
       ON CONFLICT (hour, vendor, key_id, model, kind, ref) DO NOTHING`,
    )
    .bind(c.vendor, c.kind, c.at.slice(0, 13), c.amountUsd, new Date(t).toISOString())
    .run();
  return true;
}

export async function prune(db: Db, now: Date, days: { readings: number; ip: number; alerts: number }): Promise<void> {
  const cut = (d: number) => new Date(now.getTime() - d * 86_400_000).toISOString();
  await db.batch([
    db.prepare('DELETE FROM readings WHERE hour < ?').bind(cut(days.readings).slice(0, 13)),
    db.prepare(`DELETE FROM seen WHERE dim = 'ip' AND last_seen < ?`).bind(cut(days.ip)),
    db.prepare('DELETE FROM alerts WHERE created_at < ?').bind(cut(days.alerts)),
    db.prepare('DELETE FROM keys WHERE last_seen < ?').bind(cut(days.readings)),
  ]);
}
