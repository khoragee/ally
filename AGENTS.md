# AGENTS.md

Instructions for AI agents and judges running this repo.

## Layout

- `contracts/ally_vault/` — Soroban vault contract (Rust, soroban-sdk 30). Tests in `src/test.rs`.
- `app/src/` — Node.js: config, RPC helpers (`chain.js`), W-address helpers (`waddr.js`),
  event decoding (`decode.js`), reconciler (`reconciler.js`), alerts (`notify.js`), Telegram bot (`bot.js`).
- `app/scripts/demo.js` — end-to-end testnet demo.
- `app/test/` — offline tests (no network).
- `web/` — Vite web app: dashboard (`index.html`, `src/dashboard.js`) and pay page (`pay.html`, `src/pay.js`). Testnet config in `src/testnet.json` (written by `npm run setup:testnet`).
- `bot-worker/` — Telegram alerts on Cloudflare Workers (`src/index.js`, logic in `src/core.js`). Offline tests: `npm test`.
- `deployments/` — written by the demo: contract ids and transaction links.

## Commands

```bash
rustup target add wasm32v1-none
cargo test
stellar contract build
cd app && npm install && npm test && npm run demo
```

The demo needs network access to `soroban-testnet.stellar.org` and `friendbot.stellar.org`. No secrets needed.

## Environment

See `.env.example`. Only the standalone reconciler needs variables; the demo needs none.

## Conventions

- Amounts are integers in the token's smallest unit (7 decimals). Use `toUnits` / `fromUnits`.
- Invoice id 0 is reserved (plain transfers to the vault carry no id).
- Contract errors are numbered in `contracts/ally_vault/src/lib.rs` (`Error`) and mirrored in `app/src/reconciler.js`.
