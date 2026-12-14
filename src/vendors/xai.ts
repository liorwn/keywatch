// xAI. Needs a management key (not an API key) and the team id. The management
// API has its own host: https://management-api.x.ai
//   POST /v1/billing/teams/{team_id}/usage   (dollars per hour, key, model and caller IP)
//   GET  /auth/teams/{teamId}/api-keys       (key inventory)
// Docs: https://docs.grok.com/developers/rest-api-reference/management/billing
//       https://docs.grok.com/developers/rest-api-reference/management/auth
//       https://docs.grok.com/developers/management-api-guide
// `description` is "the product name followed by the billed resource, usually
// the model" (for example "Chat grok-4-0709"); keywatch uses it as the model.
// xAI is the only vendor that reports the caller IP (`request_ip`).
// The vendor has no dollar limit per key, so limitUsd stays undefined.
import type { KeyInfo, Snapshot, UsageRow, VendorAdapter } from '../types.ts';
import { addHours, hourOf } from '../types.ts';

const HOST = 'https://management-api.x.ai';
const PAGE_SIZE = 100;

interface XaiKeyPage {
  apiKeys?: {
    apiKeyId: string;
    name?: string;
    redactedApiKey?: string;
    /** The doc's type is boolean; its response example shows the string "false". */
    disabled?: boolean | string;
    createTime?: string;
  }[];
  paginationToken?: string;
}
interface XaiUsage {
  timeSeries?: {
    /** The group values, in `groupBy` order. */
    group?: string[];
    dataPoints?: { timestamp: string; values?: number[] }[];
  }[];
  /** true = the response hit its row limit and can be incomplete. */
  limitReached?: boolean;
}

/** `path` is the documented path, with no team id in it, for the error message. */
async function call<T>(url: string, path: string, managementKey: string | undefined, body?: unknown): Promise<T> {
  const res = await fetch(HOST + url, {
    method: body ? 'POST' : 'GET',
    headers: { authorization: `Bearer ${managementKey}`, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(`xai ${path} answered HTTP ${res.status}`);
  return (await res.json()) as T;
}

/** 'YYYY-MM-DD HH:MM:SS', the format of the usage time range. */
const stamp = (d: Date) => d.toISOString().slice(0, 19).replace('T', ' ');

export const xai: VendorAdapter = {
  name: 'xai',
  secrets: ['XAI_MANAGEMENT_KEY', 'XAI_TEAM_ID'],
  async poll(env, now): Promise<Snapshot> {
    const managementKey = env.XAI_MANAGEMENT_KEY;
    const team = encodeURIComponent(env.XAI_TEAM_ID ?? '');

    const keys: KeyInfo[] = [];
    for (let token = '', page = 0; page < 100; page++) {
      // An empty paginationToken is rejected, so the first page sends none.
      const body = await call<XaiKeyPage>(
        `/auth/teams/${team}/api-keys?pageSize=${PAGE_SIZE}${token && `&paginationToken=${encodeURIComponent(token)}`}`,
        '/auth/teams/{teamId}/api-keys',
        managementKey,
      );
      const batch = body.apiKeys ?? [];
      for (const k of batch)
        keys.push({
          id: k.apiKeyId,
          label: k.name ?? '',
          tail: (k.redactedApiKey ?? '').slice(-4),
          disabled: k.disabled === true || k.disabled === 'true',
          createdAt: k.createTime,
        });
      if (batch.length < PAGE_SIZE || !body.paginationToken) break;
      token = body.paginationToken;
    }

    const hourStart = new Date(`${hourOf(now)}:00:00Z`);
    const body = await call<XaiUsage>(`/v1/billing/teams/${team}/usage`, '/v1/billing/teams/{team_id}/usage', managementKey, {
      analyticsRequest: {
        timeRange: {
          startTime: stamp(addHours(hourStart, -26)),
          endTime: stamp(addHours(hourStart, 1)), // exclusive: includes the current hour
          timezone: 'Etc/GMT',
        },
        timeUnit: 'TIME_UNIT_HOUR',
        values: [{ name: 'usd', aggregation: 'AGGREGATION_SUM' }],
        groupBy: ['api_key_id', 'description', 'request_ip'],
        filters: [],
      },
    });
    // If limitReached is true the figures are a subset. keywatch still stores
    // them: a part of the spend is better for detection than none.

    // The store keeps one figure per key, model and hour, and a later row replaces
    // an earlier one. A key that calls one model from two IPs in one hour gives two
    // series, so each row carries the total of its key, model and hour. Do not add
    // the rows of this snapshot together.
    const points: { keyId: string; model: string; ip: string; hour: string }[] = [];
    const totals = new Map<string, number>();
    for (const series of body.timeSeries ?? []) {
      const [keyId = '', model = '', ip = ''] = series.group ?? [];
      // The data points are dense: one for each hour, most of them 0.
      for (const p of series.dataPoints ?? []) {
        const usd = p.values?.[0] ?? 0;
        if (usd <= 0) continue;
        const hour = hourOf(new Date(p.timestamp));
        const group = `${keyId}|${model}|${hour}`;
        totals.set(group, (totals.get(group) ?? 0) + usd);
        points.push({ keyId, model, ip, hour });
      }
    }
    const usage: UsageRow[] = points.map((p) => ({
      keyId: p.keyId || undefined,
      model: p.model || undefined,
      hour: p.hour,
      spendUsd: totals.get(`${p.keyId}|${p.model}|${p.hour}`) ?? 0,
      ip: p.ip || undefined,
    }));
    return { keys, usage };
  },
};
