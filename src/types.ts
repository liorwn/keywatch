// Shared types. Vendor adapters return a Snapshot; the store and the rules do the rest.

export interface KeyInfo {
  /** The vendor's stable id for the key (a hash or id). Never the key value. */
  id: string;
  label?: string;
  /** At most the last 4 characters of the key, if the vendor gives them. */
  tail?: string;
  disabled?: boolean;
  /** Spend limit in USD. null = the key has no limit. undefined = the vendor does not say. */
  limitUsd?: number | null;
  /** Lifetime spend in USD, if the vendor reports a running total and no hourly rows. */
  cumulativeUsd?: number;
  createdAt?: string;
  lastUsedAt?: string;
}

export interface UsageRow {
  keyId?: string;
  model?: string;
  /** 'YYYY-MM-DDTHH' (UTC). The vendor's figure for this hour replaces an earlier one. */
  hour: string;
  spendUsd: number;
  requests?: number;
  /** Caller IP, for the few vendors that report it. */
  ip?: string;
}

export interface Snapshot {
  keys: KeyInfo[];
  usage: UsageRow[];
}

export interface VendorAdapter {
  name: string;
  /** Names of the secrets this adapter needs. It runs only when all are set. */
  secrets: string[];
  /** True if the adapter reports each key's spend limit (so "no limit" is a fact, not a gap). */
  reportsLimit?: boolean;
  /** True if the adapter reports each key's last-use time. */
  reportsLastUsed?: boolean;
  poll(env: Record<string, string | undefined>, now: Date): Promise<Snapshot>;
}

export interface Alert {
  dedup: string;
  rule: string;
  vendor: string;
  keyId: string;
  title: string;
  body: string;
}

export interface Sighting {
  vendor: string;
  keyId: string;
  dim: 'model' | 'ip';
  value: string;
}

export interface Charge {
  vendor: string;
  amountUsd: number;
  kind: 'topup' | 'receipt';
  at: string;
  ref: string;
}

/** The part of the D1 API that keywatch uses. Tests supply the same shape over SQLite. */
export interface Db {
  prepare(sql: string): Stmt;
  batch(stmts: Stmt[]): Promise<unknown[]>;
}
export interface Stmt {
  bind(...values: unknown[]): Stmt;
  run(): Promise<{ meta: { changes: number } }>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  first<T = Record<string, unknown>>(): Promise<T | null>;
}

export const hourOf = (d: Date): string => d.toISOString().slice(0, 13);
export const dayOf = (d: Date): string => d.toISOString().slice(0, 10);
export const addHours = (d: Date, h: number): Date => new Date(d.getTime() + h * 3_600_000);
