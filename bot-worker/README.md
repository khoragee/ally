# Ally alerts bot (Cloudflare Workers)

Sends "You got paid" Telegram messages for Ally vaults. Free, no card, never sleeps.

- **Holds no Stellar keys.** It only reads `payment_credited` events and invoice details.
- **Every minute** (cron) it checks the last ~40 ledgers for payments to subscribed vaults.
- **Never sends twice:** each alerted event is marked in Workers KV for 2 days.
- Subscriptions: the dashboard's "Get Telegram alerts" button opens `t.me/<bot>?start=<vault>`.

## Deploy

1. Sign up at dash.cloudflare.com (free) and open **Workers & Pages** once, so your `workers.dev` subdomain exists.
2. Create an API token: **My Profile → API Tokens → Create Token → "Edit Cloudflare Workers"**.
3. Run:

```bash
cd bot-worker
export CLOUDFLARE_API_TOKEN=...   # the token from step 2
bash setup.sh                      # creates storage, deploys, asks for your bot token, connects Telegram
```

Logs: `npx wrangler tail`. Tests (offline, fake RPC + Telegram + KV): `npm test`.
