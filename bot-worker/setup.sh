#!/usr/bin/env bash
# One-time setup + deploy of the Ally alerts bot on Cloudflare Workers.
#   export CLOUDFLARE_API_TOKEN=...   (Cloudflare dashboard → My Profile → API Tokens →
#                                      Create Token → "Edit Cloudflare Workers" template)
#   bash setup.sh
set -euo pipefail
cd "$(dirname "$0")"

if [ -z "${CLOUDFLARE_API_TOKEN:-}" ]; then
  echo "Set CLOUDFLARE_API_TOKEN first (see the top of this file)." >&2
  exit 1
fi
[ -d node_modules ] || npm install --silent

# 1. Storage (only the first time).
if grep -q PASTE_KV_ID_HERE wrangler.toml; then
  echo "▸ Creating storage…"
  OUT=$(npx wrangler kv namespace create ALLY 2>&1) || { echo "$OUT" >&2; exit 1; }
  ID=$(echo "$OUT" | grep -oE '[0-9a-f]{32}' | head -1)
  [ -n "$ID" ] || { echo "$OUT" >&2; echo "Could not read the storage id above." >&2; exit 1; }
  sed -i "s/PASTE_KV_ID_HERE/$ID/" wrangler.toml
  echo "  storage id $ID"
fi

# 2. Deploy.
echo "▸ Deploying…"
DEPLOY=$(npx wrangler deploy 2>&1) || { echo "$DEPLOY" >&2; exit 1; }
URL=$(echo "$DEPLOY" | grep -oE 'https://[a-zA-Z0-9.-]+\.workers\.dev' | head -1)
[ -n "$URL" ] || { echo "$DEPLOY" >&2; echo "Deployed, but no workers.dev URL found above." >&2; exit 1; }
echo "  live at $URL"

# 3. Secrets: your bot token (typed, hidden) and a random webhook secret.
echo "▸ Paste your Telegram bot token (from @BotFather), then press Enter:"
read -rs TOKEN
echo "$TOKEN" | npx wrangler secret put TELEGRAM_BOT_TOKEN >/dev/null
SECRET=$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')
echo "$SECRET" | npx wrangler secret put WEBHOOK_SECRET >/dev/null
echo "  secrets saved"

# 4. Point Telegram at the worker.
sleep 3
echo "▸ Connecting Telegram…"
curl -fsS "$URL/setup?key=$SECRET" && echo
echo
echo "✅ Done. Open your Ally dashboard → \"Get Telegram alerts\" → Start."
echo "   Live logs: npx wrangler tail"
