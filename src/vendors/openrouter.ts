// OpenRouter. Needs a management (provisioning) key: it can list keys and read
// their spend, and it cannot call models.
//   GET /api/v1/keys -> { data: [{ hash, name, label, disabled, limit, usage, created_at, last_used_at }] }
// `usage` is the key's lifetime spend in USD, so keywatch stores the difference
// between two polls as the spend of the hour.
import type { KeyInfo, Snapshot, VendorAdapter } from '../types.ts';

interface OrKey {
  hash: string;
  name?: string;
  label?: string;
  disabled?: boolean;
  limit?: number | null;
  usage?: number;
  created_at?: string;
  last_used_at?: string | null;
}

export const openrouter: VendorAdapter = {
  name: 'openrouter',
  reportsLimit: true,
  reportsLastUsed: true,
  secrets: ['OPENROUTER_MANAGEMENT_KEY'],
  async poll(env): Promise<Snapshot> {
    const keys: KeyInfo[] = [];
    for (let offset = 0; offset < 10_000; offset += 100) {
      const res = await fetch(`https://openrouter.ai/api/v1/keys?include_disabled=true&offset=${offset}`, {
        headers: { authorization: `Bearer ${env.OPENROUTER_MANAGEMENT_KEY}` },
      });
      if (!res.ok) throw new Error(`openrouter /keys answered HTTP ${res.status}`);
      const page = ((await res.json()) as { data?: OrKey[] }).data ?? [];
      for (const k of page)
        keys.push({
          id: k.hash,
          label: k.name ?? '',
          tail: (k.label ?? '').slice(-4),
          disabled: !!k.disabled,
          limitUsd: k.limit ?? null,
          cumulativeUsd: k.usage ?? 0,
          createdAt: k.created_at,
          lastUsedAt: k.last_used_at ?? undefined,
        });
      if (page.length < 100) break;
    }
    return { keys, usage: [] };
  },
};
