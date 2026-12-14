# keywatch

A self-hosted watch for leaked AI API keys. It alerts you when an AI vendor
account spends money that you did not spend.

A leaked key does not announce itself. The first sign is usually the bill.
keywatch looks at each account every hour and at each billing mail when it
arrives, and sends an alert to Telegram, Slack or a webhook.

It runs in your own Cloudflare account (one Worker, one D1 database). Your
vendor keys stay in your account. There is no hosted version.

> Status: early. The core and the rules are tested. The OpenRouter adapter ran
> against a real account. See "Vendors" for the state of the others.

## What it detects

| Rule | Alert when | Setting (default) |
|---|---|---|
| `charge` | a receipt or auto top-up mail arrives | `charge.alert_each` (1) |
| `charge_day` | charges in 24 hours pass a limit | `charge.day_usd` (100) |
| `spend_hour` | a key spends more than a limit in one hour | `spend.hour_usd` (5) |
| `spend_day` | a key spends more than a limit in 24 hours | `spend.day_usd` (50) |
| `spike` | an hour is many times the key's 14-day mean | `spike.factor` (10), `spike.min_usd` (1) |
| `dormant_active` | a disabled key, or a key idle for a long time, spends again | `dormant.days` (14) |
| `new_model` / `new_ip` | a key uses a model or an IP address for the first time | `baseline.hours` (24) |
| `no_limit` | a live key has no spend limit (weekly) | `no_limit.alert` (1) |
| `idle_live` | a live key is not used (weekly): revoke it | `idle.days` (30) |
| `unexplained` | the vendor reports more spend than your own ledger | `unexplained.day_usd` (2) |
| `poll_failed` | keywatch cannot read an account | |

Each alert is sent once.

## Install

You need a Cloudflare account and Node 22.6 or later.

```sh
git clone https://github.com/liorwn/keywatch && cd keywatch && npm install
npx wrangler d1 create keywatch          # copy the database_id it prints
cp wrangler.example.toml wrangler.toml   # paste the database_id
npm run migrate
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler secret put TELEGRAM_CHAT_ID
npx wrangler secret put OPENROUTER_MANAGEMENT_KEY   # and the secrets of your other vendors
npm run deploy
```

Give keywatch the least powerful key that can read usage: a management or
admin key, read-only where the vendor has that. Never a key that your apps use.

### Billing mail

This is the only signal for a vendor with no usage API.

1. In Cloudflare, open Email Routing for a domain of yours and send an address
   (for example `keywatch@your-domain`) to the keywatch Worker.
2. In your mailbox, forward the billing mail of your AI vendors to that address.

### Settings

Defaults are in `src/settings.ts`. A row in the `settings` table overrides one.
The most specific name wins: `name`, `name@vendor`, `name@vendor/key_id`.

```sh
npx wrangler d1 execute keywatch --remote --command \
  "INSERT OR REPLACE INTO settings VALUES ('spend.hour_usd@openrouter', '20')"
```

### Your own ledger (optional)

If you record your own AI spend, set `LEDGER_URL` (and `LEDGER_TOKEN`). keywatch
calls `GET {LEDGER_URL}?since=<ISO time>` and expects
`[{"vendor": "openrouter", "spend_usd": 1.23}]`. It then alerts on spend that
the vendor reports and your ledger does not.

## Vendors

| Vendor | Secrets | Spend by key and model | Key list | Key limit | Caller IP | Run on a live account |
|---|---|---|---|---|---|---|
| OpenRouter | `OPENROUTER_MANAGEMENT_KEY` | by key (hourly difference of the total) | yes, with last use | yes | no | yes |
| Anthropic | `ANTHROPIC_ADMIN_KEY` | yes, from tokens and a price table | yes | no per-key limit exists | no | not yet |
| OpenAI | `OPENAI_ADMIN_KEY` | yes, from tokens and a price table (completions only) | yes, with last use | yes | no | not yet |
| Fireworks | `FIREWORKS_API_KEY`, `FIREWORKS_ACCOUNT_ID` | yes, in dollars (can lag a day) | yes, with last use | no per-key limit exists | no | not yet |
| xAI | `XAI_MANAGEMENT_KEY`, `XAI_TEAM_ID` | yes, in dollars | yes | no per-key limit exists | yes | not yet |
| Any other | | billing mail only | | | | |

"Not yet" means: written from the vendor's API documents and tested with
fixtures, but not run against a real account. If you run one, please report
the result in an issue.

Dollar figures from a price table are estimates for detection, not for billing.

**IP allowlists.** If you turn on a vendor's IP allowlist (Anthropic, OpenRouter
Enterprise), it also blocks keywatch, because a Worker has no fixed address.
keywatch then sends a `poll_failed` alert. An allowlist is a stronger control
than keywatch for the keys it covers; use billing mail for that vendor.

To add a vendor, add one file in `src/vendors/` and one line in
`src/vendors/index.ts`. An adapter returns the account's keys and usage rows.

## What keywatch stores

Spend per key, model and hour (180 days), the key list as the vendor reports
it, first sightings of models and IP addresses (IP rows: 180 days), and alerts
(365 days). It never stores a key value: at most the last 4 characters. Text
that looks like a key is cut to its last 4 characters before it is logged or sent.

## Develop

```sh
npm test          # Node's test runner on SQLite, with the real migrations
npm run typecheck
```

MIT license.
