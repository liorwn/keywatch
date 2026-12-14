// Anthropic (Claude Console organization). Needs an Admin API key (sk-ant-admin...).
//   GET /v1/organizations/usage_report/messages  (legacy usage report: tokens per hour, key and model)
//   GET /v1/organizations/api_keys               (key inventory)
// Docs: https://platform.claude.com/docs/en/manage-claude/usage-cost-api
//       https://platform.claude.com/docs/en/api/beta/organization/usage_report/retrieve_messages
//       https://platform.claude.com/docs/en/api/organization/api_keys/list
// The usage report gives tokens, not dollars, and no request count. keywatch
// converts tokens to dollars with the table below. The report returns an hour
// only after the hour ends, and usage can arrive about 30 minutes late, so each
// poll reads the last 26 hours again and the later figure replaces the earlier one.
// The vendor has no spend limit per key, so limitUsd stays undefined.
import type { KeyInfo, Snapshot, UsageRow, VendorAdapter } from '../types.ts';
import { addHours, hourOf } from '../types.ts';

/**
 * USD per million tokens, from https://platform.claude.com/docs/en/about-claude/pricing
 * (read 2026-12-14). These prices are estimates for detection, not for billing:
 * they ignore the Batch discount, fast mode, the US-only inference multiplier and
 * the higher Claude Haiku 5.5 price for prompts over 100,000 tokens.
 * A model matches the longest `models` name that its id starts with.
 */
export const ANTHROPIC_PRICES = {
  // [model id prefix, uncached input, cache read, 5-minute cache write, 1-hour cache write, output]
  models: [
    ['claude-fable-5-2', 8, 0.2, 10, 16, 40],
    ['claude-mythos-5-2', 8, 0.2, 10, 16, 40],
    ['claude-fable-5-1', 10, 0.25, 12.5, 20, 50],
    ['claude-mythos-5-1', 10, 0.25, 12.5, 20, 50],
    ['claude-fable-5', 10, 1, 12.5, 20, 50],
    ['claude-mythos-5', 10, 1, 12.5, 20, 50],
    ['claude-opus-5-5', 4, 0.2, 5, 8, 20],
    ['claude-opus-5', 5, 0.5, 6.25, 10, 25],
    ['claude-opus-4-8', 5, 0.5, 6.25, 10, 25],
    ['claude-opus-4-7', 5, 0.5, 6.25, 10, 25],
    ['claude-opus-4-6', 5, 0.5, 6.25, 10, 25],
    ['claude-opus-4-5', 5, 0.5, 6.25, 10, 25],
    ['claude-opus-4-1', 15, 1.5, 18.75, 30, 75],
    ['claude-opus-4', 15, 1.5, 18.75, 30, 75],
    ['claude-sonnet-5-5', 2, 0.1, 2.5, 4, 10],
    ['claude-sonnet-5', 2, 0.2, 2.5, 4, 10],
    ['claude-sonnet-4', 3, 0.3, 3.75, 6, 15],
    ['claude-haiku-5-5', 0.1, 0.01, 0.125, 0.2, 0.5],
    ['claude-haiku-4-5', 1, 0.1, 1.25, 2, 5],
  ] as [string, number, number, number, number, number][],
  /** For a model that is not in the table: the most expensive known price (Claude Opus 4.1). */
  unknownModelPrice: ['', 15, 1.5, 18.75, 30, 75] as [string, number, number, number, number, number],
};

interface AnUsageResult {
  api_key_id: string | null;
  model: string | null;
  uncached_input_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation?: { ephemeral_5m_input_tokens?: number; ephemeral_1h_input_tokens?: number };
  output_tokens?: number;
}
interface AnUsagePage {
  data?: { starting_at: string; results?: AnUsageResult[] }[];
  has_more?: boolean;
  next_page?: string | null;
}
interface AnKeyPage {
  data?: { id: string; name?: string; partial_key_hint?: string | null; status?: string; created_at?: string }[];
  has_more?: boolean;
  last_id?: string | null;
}

function costUsd(r: AnUsageResult): number {
  let price = ANTHROPIC_PRICES.unknownModelPrice;
  for (const p of ANTHROPIC_PRICES.models)
    if ((r.model ?? '').startsWith(p[0]) && p[0].length > price[0].length) price = p;
  const [, input, cacheRead, write5m, write1h, output] = price;
  return (
    ((r.uncached_input_tokens ?? 0) * input +
      (r.cache_read_input_tokens ?? 0) * cacheRead +
      (r.cache_creation?.ephemeral_5m_input_tokens ?? 0) * write5m +
      (r.cache_creation?.ephemeral_1h_input_tokens ?? 0) * write1h +
      (r.output_tokens ?? 0) * output) /
    1_000_000
  );
}

async function get<T>(path: string, query: string, adminKey: string | undefined): Promise<T> {
  const res = await fetch(`https://api.anthropic.com${path}?${query}`, {
    headers: { 'x-api-key': adminKey ?? '', 'anthropic-version': '2026-10-21' },
  });
  if (!res.ok) throw new Error(`anthropic ${path} answered HTTP ${res.status}`);
  return (await res.json()) as T;
}

export const anthropic: VendorAdapter = {
  name: 'anthropic',
  secrets: ['ANTHROPIC_ADMIN_KEY'],
  async poll(env, now): Promise<Snapshot> {
    const adminKey = env.ANTHROPIC_ADMIN_KEY;

    const keys: KeyInfo[] = [];
    for (let after = '', page = 0; page < 100; page++) {
      const body = await get<AnKeyPage>('/v1/organizations/api_keys', `limit=1000${after}`, adminKey);
      for (const k of body.data ?? [])
        keys.push({
          id: k.id,
          label: k.name ?? '',
          tail: (k.partial_key_hint ?? '').slice(-4),
          disabled: k.status !== 'active',
          createdAt: k.created_at,
        });
      if (!body.has_more || !body.last_id) break;
      after = `&after_id=${encodeURIComponent(body.last_id)}`;
    }

    const usage: UsageRow[] = [];
    const start = addHours(new Date(`${hourOf(now)}:00:00Z`), -26).toISOString();
    const query = `starting_at=${encodeURIComponent(start)}&bucket_width=1h&group_by[]=api_key_id&group_by[]=model&limit=168`;
    for (let next = '', page = 0; page < 100; page++) {
      const body = await get<AnUsagePage>('/v1/organizations/usage_report/messages', query + next, adminKey);
      for (const bucket of body.data ?? [])
        for (const r of bucket.results ?? [])
          usage.push({
            keyId: r.api_key_id ?? undefined, // null = Console usage, which has no API key
            model: r.model ?? undefined,
            hour: hourOf(new Date(bucket.starting_at)),
            spendUsd: costUsd(r),
          });
      if (!body.has_more || !body.next_page) break;
      next = `&page=${encodeURIComponent(body.next_page)}`;
    }
    return { keys, usage };
  },
};
