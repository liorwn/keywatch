// Fireworks AI. Needs a Fireworks API key of an account administrator and the account id.
//   POST /v1/accounts/{account_id}/usageCosts:query    (rated dollars per hour, model and key)
//   GET  /v1/accounts/{account_id}/users/-/apiKeys     (key inventory; "-" = all users, admins only)
// Docs: https://docs.fireworks.ai/api-reference/query-usage-costs
//       https://docs.fireworks.ai/api-reference/list-api-keys
//       https://docs.fireworks.ai/accounts/exporting-usage-and-costs
// The cost query covers serverless inference only. The doc says rated costs "can
// lag live traffic by a day or more", so each poll reads the last 72 hours again
// and the later figure replaces the earlier one. The billing mail rule stays the
// fast signal for this vendor.
// The key list gives no disabled flag, no spend limit and only the first
// characters of a key (`prefix`), so keywatch stores no tail.
import type { KeyInfo, Snapshot, UsageRow, VendorAdapter } from '../types.ts';
import { addHours, hourOf } from '../types.ts';

const LOOKBACK_HOURS = 72;

interface FwCostPage {
  rows?: {
    dimensions?: { startTime?: string; model?: string; apiKeyId?: string };
    /** google.type.Money: whole dollars as a string, plus nanos. */
    subtotal?: { units?: string; nanos?: number };
  }[];
  nextPageToken?: string;
}
interface FwKeyPage {
  apiKeys?: { keyId: string; displayName?: string; createTime?: string; lastUsed?: string }[];
  nextPageToken?: string;
}

/** `path` is the documented path, with no account id in it, for the error message. */
async function call<T>(url: string, path: string, apiKey: string | undefined, body?: unknown): Promise<T> {
  const res = await fetch(`https://api.fireworks.ai${url}`, {
    method: body ? 'POST' : 'GET',
    headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(`fireworks ${path} answered HTTP ${res.status}`);
  return (await res.json()) as T;
}

export const fireworks: VendorAdapter = {
  name: 'fireworks',
  reportsLastUsed: true,
  secrets: ['FIREWORKS_API_KEY', 'FIREWORKS_ACCOUNT_ID'],
  async poll(env, now): Promise<Snapshot> {
    const apiKey = env.FIREWORKS_API_KEY;
    const account = `/v1/accounts/${encodeURIComponent(env.FIREWORKS_ACCOUNT_ID ?? '')}`;

    const keys: KeyInfo[] = [];
    for (let token = '', page = 0; page < 100; page++) {
      const body = await call<FwKeyPage>(
        `${account}/users/-/apiKeys${token && `?pageToken=${encodeURIComponent(token)}`}`,
        '/v1/accounts/{account_id}/users/-/apiKeys',
        apiKey,
      );
      for (const k of body.apiKeys ?? [])
        keys.push({ id: k.keyId, label: k.displayName ?? '', createdAt: k.createTime, lastUsedAt: k.lastUsed });
      if (!body.nextPageToken || body.nextPageToken === token) break;
      token = body.nextPageToken;
    }

    const usage: UsageRow[] = [];
    const hourStart = new Date(`${hourOf(now)}:00:00Z`);
    const query = {
      startTime: addHours(hourStart, -LOOKBACK_HOURS).toISOString(),
      endTime: addHours(hourStart, 1).toISOString(), // exclusive: includes the current hour
      scope: 'ACCOUNT',
      groupBy: ['HOUR', 'MODEL', 'API_KEY'],
    };
    for (let token = '', page = 0; page < 100; page++) {
      const body = await call<FwCostPage>(
        `${account}/usageCosts:query`,
        '/v1/accounts/{account_id}/usageCosts:query',
        apiKey,
        token ? { ...query, pageToken: token } : query,
      );
      for (const row of body.rows ?? []) {
        const d = row.dimensions ?? {};
        if (!d.startTime) continue;
        usage.push({
          keyId: d.apiKeyId || undefined,
          model: d.model || undefined,
          hour: hourOf(new Date(d.startTime)),
          spendUsd: Number(row.subtotal?.units ?? 0) + (row.subtotal?.nanos ?? 0) / 1e9,
        });
      }
      if (!body.nextPageToken) break;
      token = body.nextPageToken;
    }
    return { keys, usage };
  },
};
