// Cloudflare Worker entry: an hourly cron, an email handler for billing mail,
// and a small health route.
import PostalMime from 'postal-mime';
import type { Db } from './types.ts';
import type { Env } from './alerts.ts';
import { parseBillingMail } from './mail.ts';
import { onCharge, runOnce } from './run.ts';
import { VENDORS } from './vendors/index.ts';

type Bindings = Env & { DB: Db };

export default {
  async scheduled(_event: unknown, env: Bindings, ctx: { waitUntil(p: Promise<unknown>): void }) {
    ctx.waitUntil(runOnce(env.DB, env, new Date(), VENDORS));
  },

  async email(message: { from: string; raw: ReadableStream; headers: Headers }, env: Bindings) {
    const mail = await PostalMime.parse(message.raw);
    const charge = parseBillingMail({
      // A forwarded mail keeps the vendor's name in the original sender and subject.
      from: `${mail.from?.name ?? ''} ${mail.from?.address ?? ''} ${message.from}`,
      subject: mail.subject ?? '',
      text: mail.text ?? (mail.html ?? '').replace(/<[^>]+>/g, ' '),
      date: mail.date ? new Date(mail.date) : new Date(),
    });
    if (charge) await onCharge(env.DB, env, charge, new Date());
  },

  async fetch(req: Request, env: Bindings): Promise<Response> {
    if (new URL(req.url).pathname !== '/health') return new Response('not found', { status: 404 });
    const last = await env.DB.prepare('SELECT MAX(last_seen) AS t FROM keys').first<{ t: string | null }>();
    return Response.json({ ok: true, last_poll: last?.t ?? null });
  },
};
