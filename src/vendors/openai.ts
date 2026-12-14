// OpenAI. Needs an Admin API key.
//   GET /v1/organization/usage/completions            (tokens and requests per hour, key and model)
//   GET /v1/organization/projects                     (the key list is per project)
//   GET /v1/organization/projects/{project_id}/api_keys
// Docs: https://developers.openai.com/api/reference/resources/admin/subresources/organization/subresources/usage
//       https://developers.openai.com/api/reference/resources/admin/subresources/organization/subresources/projects
//       https://developers.openai.com/api/reference/resources/admin/subresources/organization/subresources/projects/subresources/api_keys
// GET /v1/organization/costs gives dollars for a full day only. For an hourly
// figure keywatch reads the completions usage (tokens) and converts it to dollars
// with the table below. Each poll reads the last 26 hours again and the later
// figure replaces the earlier one. Usage of other endpoints (embeddings, images,
// audio, ...) is not read.
import type { KeyInfo, Snapshot, UsageRow, VendorAdapter } from '../types.ts';
import { addHours, hourOf } from '../types.ts';

/**
 * USD per million tokens, from https://developers.openai.com/api/docs/pricing
 * (read 2026-12-14; Standard speed, short context). These prices are estimates
 * for detection, not for billing: they ignore Fast, Ultrafast, Batch and Flex
 * rates, long-context rates and the regional premium. Where the page gives no
 * cached-input or cache-write price, the table uses the input price.
 * A model matches the longest `models` name that its id starts with.
 */
export const OPENAI_PRICES = {
  // [model id prefix, uncached input, cached input, 30-minute cache write, 12-hour cache write, output]
  models: [
    ['gpt-6.3-astra', 8, 0.4, 10, 20, 40],
    ['gpt-6.2-astra', 8, 0.4, 10, 20, 40],
    ['gpt-6-astra', 10, 1, 12.5, 25, 50],
    ['gpt-6.2-sol', 2, 0.1, 2.5, 5, 10],
    ['gpt-6.1-sol', 2, 0.1, 2.5, 5, 10],
    ['gpt-6-sol', 2, 0.2, 2.5, 5, 10],
    ['gpt-6.1-terra', 1, 0.05, 1.25, 2.5, 5],
    ['gpt-6-luna', 0.1, 0.01, 0.125, 0.25, 0.5],
    ['gpt-5.6-sol', 5, 0.5, 6.25, 12.5, 30],
    ['gpt-5.6-terra', 2, 0.2, 2.5, 5, 12],
    ['gpt-5.6-luna', 0.2, 0.02, 0.25, 0.5, 1.2],
    ['gpt-5.5-pro', 30, 30, 30, 30, 180],
    ['gpt-5.5', 5, 0.5, 5, 5, 30],
    ['gpt-5.4-pro', 30, 30, 30, 30, 180],
    ['gpt-5.4-mini', 0.75, 0.075, 0.75, 0.75, 4.5],
    ['gpt-5.4-nano', 0.2, 0.02, 0.2, 0.2, 1.25],
    ['gpt-5.4', 2.5, 0.25, 2.5, 2.5, 15],
    ['gpt-5.2-pro', 21, 21, 21, 21, 168],
    ['gpt-5.2', 1.75, 0.175, 1.75, 1.75, 14],
    ['gpt-5.1', 1.25, 0.125, 1.25, 1.25, 10],
    ['gpt-4.1-mini', 0.4, 0.1, 0.4, 0.4, 1.6],
    ['gpt-4.1', 2, 0.5, 2, 2, 8],
    ['gpt-4o-mini', 0.15, 0.075, 0.15, 0.15, 0.6],
    ['gpt-4o', 2.5, 1.25, 2.5, 2.5, 10],
  ] as [string, number, number, number, number, number][],
  /** For a model that is not in the table: the most expensive known price (gpt-5.5-pro). */
  unknownModelPrice: ['', 30, 30, 30, 30, 180] as [string, number, number, number, number, number],
};

interface OaUsageResult {
  api_key_id?: string | null;
  model?: string | null;
  input_tokens?: number;
  input_uncached_tokens?: number;
  input_cached_tokens?: number;
  input_cache_write_tokens?: number;
  input_cache_write_12h_tokens?: number;
  output_tokens?: number;
  num_model_requests?: number;
}
interface OaUsagePage {
  data?: { start_time: number; results?: OaUsageResult[] }[];
  has_more?: boolean;
  next_page?: string | null;
}
interface OaList<T> {
  data?: T[];
  has_more?: boolean;
  last_id?: string | null;
}
interface OaKey {
  id: string;
  name?: string;
  redacted_value?: string;
  status?: string;
  created_at?: number;
  last_used_at?: number | null;
  spend_limit?: { threshold_amount: number } | null;
}

const isoOf = (unixSeconds: number | null | undefined) =>
  unixSeconds ? new Date(unixSeconds * 1000).toISOString() : undefined;

function costUsd(r: OaUsageResult): number {
  let price = OPENAI_PRICES.unknownModelPrice;
  for (const p of OPENAI_PRICES.models)
    if ((r.model ?? '').startsWith(p[0]) && p[0].length > price[0].length) price = p;
  const [, input, cachedInput, write30m, write12h, output] = price;
  // input_tokens includes the cached and the cache-write tokens.
  const cached = r.input_cached_tokens ?? 0;
  const written = r.input_cache_write_tokens ?? 0;
  const written12h = r.input_cache_write_12h_tokens ?? 0;
  const uncached = r.input_uncached_tokens ?? Math.max(0, (r.input_tokens ?? 0) - cached - written);
  return (
    (uncached * input +
      cached * cachedInput +
      (written - written12h) * write30m +
      written12h * write12h +
      (r.output_tokens ?? 0) * output) /
    1_000_000
  );
}

/** `path` is the documented path, with no id in it, for the error message. */
async function get<T>(url: string, path: string, adminKey: string | undefined): Promise<T> {
  const res = await fetch(`https://api.openai.com/v1${url}`, { headers: { authorization: `Bearer ${adminKey}` } });
  if (!res.ok) throw new Error(`openai ${path} answered HTTP ${res.status}`);
  return (await res.json()) as T;
}

/** All items of a list endpoint that pages with `after` = the last id. */
async function list<T>(url: string, path: string, adminKey: string | undefined): Promise<T[]> {
  const items: T[] = [];
  for (let after = '', page = 0; page < 100; page++) {
    const body = await get<OaList<T>>(`${url}?limit=100${after}`, path, adminKey);
    items.push(...(body.data ?? []));
    if (!body.has_more || !body.last_id) break;
    after = `&after=${encodeURIComponent(body.last_id)}`;
  }
  return items;
}

export const openai: VendorAdapter = {
  name: 'openai',
  reportsLimit: true,
  reportsLastUsed: true,
  secrets: ['OPENAI_ADMIN_KEY'],
  async poll(env, now): Promise<Snapshot> {
    const adminKey = env.OPENAI_ADMIN_KEY;

    const keys: KeyInfo[] = [];
    for (const project of await list<{ id: string }>('/organization/projects', '/organization/projects', adminKey)) {
      const projectKeys = await list<OaKey>(
        `/organization/projects/${encodeURIComponent(project.id)}/api_keys`,
        '/organization/projects/{project_id}/api_keys',
        adminKey,
      );
      for (const k of projectKeys)
        keys.push({
          id: k.id,
          label: k.name ?? '',
          tail: (k.redacted_value ?? '').slice(-4),
          disabled: k.status !== 'active',
          // threshold_amount is the monthly hard limit in USD cents.
          limitUsd: k.spend_limit ? k.spend_limit.threshold_amount / 100 : null,
          createdAt: isoOf(k.created_at),
          lastUsedAt: isoOf(k.last_used_at),
        });
    }

    const usage: UsageRow[] = [];
    const start = addHours(new Date(`${hourOf(now)}:00:00Z`), -26).getTime() / 1000;
    // The reference lists group_by as an array and shows no example. The repeated
    // key is the default array form of the OpenAPI specification.
    const query = `?start_time=${start}&bucket_width=1h&group_by=api_key_id&group_by=model&limit=168`;
    for (let next = '', page = 0; page < 100; page++) {
      const path = '/organization/usage/completions';
      const body = await get<OaUsagePage>(path + query + next, path, adminKey);
      for (const bucket of body.data ?? [])
        for (const r of bucket.results ?? [])
          usage.push({
            keyId: r.api_key_id ?? undefined,
            model: r.model ?? undefined,
            hour: hourOf(new Date(bucket.start_time * 1000)),
            spendUsd: costUsd(r),
            requests: r.num_model_requests ?? 0,
          });
      if (!body.has_more || !body.next_page) break;
      next = `&page=${encodeURIComponent(body.next_page)}`;
    }
    return { keys, usage };
  },
};
