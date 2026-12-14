// Billing mail parser. Forward the receipt and top-up mails of your AI vendors to
// the keywatch address; each one becomes a charge. This works for vendors that
// have no usage API at all.
import type { Charge } from './types.ts';

/** Vendor name -> words that identify its billing mail (in the sender or the subject). */
export const VENDOR_WORDS: Record<string, string[]> = {
  fireworks: ['fireworks'],
  openrouter: ['openrouter'],
  anthropic: ['anthropic'],
  openai: ['openai'],
  xai: ['x.ai', 'xai'],
  google: ['google cloud', 'google ai', 'gemini'],
  groq: ['groq'],
  together: ['together ai', 'together.ai', 'togetherai'],
  mistral: ['mistral'],
  deepseek: ['deepseek'],
  replicate: ['replicate'],
};

const BILLING = /(receipt|invoice|top-?up|recharge|payment|charged|funded|credits? (added|purchase))/i;
const TOPUP = /(top-?up|recharge|credits? added|funded)/i;
const AMOUNT = /(?:US)?\$\s?([0-9]{1,3}(?:,[0-9]{3})*(?:\.[0-9]{2})|[0-9]+(?:\.[0-9]{2})?)/;

export interface MailIn {
  from: string;
  subject: string;
  text: string;
  date: Date;
}

/** Returns the charge in a billing mail, or null if the mail is not one. */
export function parseBillingMail(m: MailIn): Charge | null {
  const head = `${m.from} ${m.subject}`.toLowerCase();
  const vendor = Object.keys(VENDOR_WORDS).find((v) => VENDOR_WORDS[v]!.some((w) => head.includes(w)));
  if (!vendor) return null;
  if (!BILLING.test(m.subject) && !BILLING.test(m.text.slice(0, 600))) return null;
  const hit = AMOUNT.exec(m.subject) ?? AMOUNT.exec(m.text);
  if (!hit) return null;
  const amountUsd = Number(hit[1]!.replace(/,/g, ''));
  if (!(amountUsd > 0)) return null;
  const at = m.date.toISOString();
  return {
    vendor,
    amountUsd,
    kind: TOPUP.test(m.subject) || TOPUP.test(m.text.slice(0, 600)) ? 'topup' : 'receipt',
    at,
    ref: at,
  };
}
