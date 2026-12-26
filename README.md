# Ally

**Get paid where you made the deal.** Send an invoice in a Telegram group. The client pays, the money is held in the seller's own Stellar contract, and everyone in the chat sees it: Unpaid, Held, Released.

**Demo video (2:35): [youtu.be/OXeZbvjOL9s](https://youtu.be/OXeZbvjOL9s)**

**Live demo (testnet): [useallya.vercel.app](https://useallya.vercel.app)**. Click "Start with a test wallet", create a vault and an invoice, then open its pay link in an incognito window and pay it as the client.

Ally gives every invoice its own deposit address, but all the money lands in one Soroban contract.
A client pays in one tap on the invoice's pay page (with Varial, LOBSTR, xBull or any wallet in
Stellar Wallets Kit), or sends to the invoice's own address from a wallet that supports W-addresses.
Ally reads which invoice it was for, credits it on-chain and sends the freelancer a "you got paid"
alert on Telegram. In a Telegram group, a deal becomes one live card that everyone sees: Unpaid, Held,
Released. Also: pay with XLM, Naira prices, receipts, escrow
("hold until approved") and cash-out to a bank through a Stellar anchor.

Built for **Stellar Hacks: Full Orbit** (Dec 2026) on the **Bell upgrade (Protocol 30)**, which added
muxed contract addresses ([CAP-84](https://github.com/stellar/stellar-protocol/blob/master/core/cap-0084.md)):
a contract address plus a 64-bit id, written `W...`.

> **Judges:** [useallya.vercel.app/judge.html](https://useallya.vercel.app/judge.html) runs a whole invoice on testnet in one click (vault, payment to the invoice's W-address, automatic matching, one-tap payment), then eight cheating attempts the contract refuses and an escrow payment the client releases. Every step links to its transaction.

## Who it is for

Freelancers and small agencies in Nigeria (and anywhere else) billing foreign clients in USDC.
Today they share one wallet address with every client and work out who paid what from memos,
screenshots and chat messages. Memos get forgotten; partial payments get lost.

With Ally, each invoice has its own address, so the payment itself says which invoice it was for.

## How it works

```
client wallet ──pays──▶ W-address of invoice #12 ──▶ Ally vault contract (holds all funds)
                                                        │
             token transfer event (to_muxed_id = 12) ◀──┘
                         │
                   reconciler ──record_payment(12, amount, tx, event)──▶ vault
                         │
                Telegram: "You got paid 150 USDC for Logo design"
```

Two ways to pay an invoice:

| Path | How | Trust |
| --- | --- | --- |
| **W-address** | Plain token transfer to the invoice's `W...` address from any wallet that supports it (Varial ≥ 5.52 for SAC tokens). | Reconciler credits it. It **cannot** credit money that never arrived: credits are capped at `balance + sent out`. Each transfer can be credited once (`tx hash + event index`). |
| **Direct** | Call `pay(from, invoice_id, amount)` on the vault. | Fully on-chain: funds move and the invoice is credited in one transaction. |

Also handled: partial payments, overpayments (refundable), cancelled invoices (late payments are recorded and fully refundable),
stray transfers with no invoice id (shown as *unallocated*), and payouts to a muxed address (e.g. an anchor's deposit address for a cash-out).

## Real users

Ten people tested on their own phones (Dec 18–21) and nine paid their invoice in full, each invoice in vault [`CBO2AV…5AKS`](https://stellar.expert/explorer/testnet/contract/CBO2AVZCDV2J6RPULB6PGKFBX62AK5GTHROOJZSRE2CPXZ4GM2O45AKS). Listed with their permission:

| Tester | Invoice | What happened |
|---|---|---|
| Winner | [#11 · 50 TUSD](https://useallya.vercel.app/receipt.html?v=CBO2AVZCDV2J6RPULB6PGKFBX62AK5GTHROOJZSRE2CPXZ4GM2O45AKS&i=11) | *"Yes I will use it because it is easy to operate, payment is fast and easy to make."* Saved the receipt as a PDF. |
| Beckham | [#3 · 5 TUSD](https://useallya.vercel.app/receipt.html?v=CBO2AVZCDV2J6RPULB6PGKFBX62AK5GTHROOJZSRE2CPXZ4GM2O45AKS&i=3) | Paid and sent back a screenshot of his receipt (≈ ₦6,932). |
| Andrew | [#5 · 5 TUSD](https://useallya.vercel.app/receipt.html?v=CBO2AVZCDV2J6RPULB6PGKFBX62AK5GTHROOJZSRE2CPXZ4GM2O45AKS&i=5) | Got stuck on which button came next ("I go click use a test wallet Abi?", "Na here e end Abi?"). |
| Elvis | [#4 · 5 TUSD](https://useallya.vercel.app/receipt.html?v=CBO2AVZCDV2J6RPULB6PGKFBX62AK5GTHROOJZSRE2CPXZ4GM2O45AKS&i=4) | Saved his receipt as a PDF and sent it back. |
| Anthony | [#7 · 50 TUSD](https://useallya.vercel.app/receipt.html?v=CBO2AVZCDV2J6RPULB6PGKFBX62AK5GTHROOJZSRE2CPXZ4GM2O45AKS&i=7) | Paid for a LinkedIn banner. |
| Daniel | – | Tested and agreed to be listed. |

**Their own words and screens** (cropped from our WhatsApp chats, shared with permission):

| Winner: would you use it? | Andrew: which button next? | Andrew: paid | Beckham: his receipt |
|---|---|---|---|
| <img src="docs/testers/winner.png" width="260" alt="Winner: Yes I will use it because it is easy to operate, payment is fast and easy to make" /> | <img src="docs/testers/andrew-asks.png" width="230" alt="Andrew asks: I go click use a test wallet Abi? Which one I go click next?" /> | <img src="docs/testers/andrew-paid.png" width="190" alt="Andrew's paid screen, and his question: Na here e end Abi?" /> | <img src="docs/testers/beckham-receipt.png" width="190" alt="Beckham's receipt for invoice 3, 5 TUSD, paid" /> |

What we changed because of them:

- **Numbered steps on the pay page** ("1 · Get 500 test dollars", "2 · Pay now") and a clear "You're all done" screen, after Andrew's questions.
- **An intro on the pay page, navigation, and a "who it's for" landing section**, after a tester said he "didn't really get what the app is for".
- **Escrow ("hold until approved")**, after a tester asked for a way to "secure the payment".

## What's real and what isn't

| Part | Status |
| --- | --- |
| Vault contract | Done. 20 unit tests (`cargo test`). |
| W-address encoding, event decoding, alert text, group cards | Done. 10 offline tests in `app/` and 23 in `bot-worker/` (`npm test`). |
| Reconciler (`getEvents` poller + `record_payment`) | Done; runs in the demo. |
| Telegram alerts | Done (`bot-worker/`, Cloudflare Workers). Alerts need no keys: the worker watches each subscribed vault's `payment_credited` events and messages the owner. Subscribe from the dashboard's "Get Telegram alerts" button. |
| Demo token | **TUSD is a test token issued by the demo, not real USDC.** Point `TOKEN_CONTRACT_ID` at USDC's contract to use real USDC. |
| Reconciler trust | The reconciler is a trusted off-chain key. CAP-84 deliberately keeps the muxed id out of contract storage, so on-chain matching for W-address transfers isn't possible. The cap above limits the damage a bad reconciler could do. |
| Web app (dashboard + pay page) | Done (`web/`). Test wallet in the browser or Varial. The vault owner is also its reconciler, so the dashboard matches W-address payments itself; no server needed. |
| Currencies | Each vault picks one at creation: **TUSD** (in-app faucet, for quick testing) or **testnet USDC**. Payers add test USDC through Stellar's test anchor (SEP-24 deposit), the same partner that handles the cash-out. |
| Bank cash-out (SEP-10 + SEP-24) | Done for USDC vaults (`web/src/anchor.js`): vault → wallet, sign in to the anchor, the anchor's own form, send with memo, track until paid. On testnet the anchor is Stellar's `testanchor.stellar.org`; on mainnet it would be a licensed Naira anchor. **Verified live on testnet (Dec 18):** 5 USDC vault → wallet → anchor, paid out 4.5 after the anchor's fee. |
| Invoices from Telegram (`/invoice 10 Logo design`) | Done. **Verified live on testnet (Dec 18):** approved once, then `/invoice 10 church design` created invoice #1 with a pay link. The owner approves one bot key once (`set_issuer`), derived for their Telegram user and vault; that key can only create invoices, never move money. Needs vaults created with the Dec 18 contract code. |
| Deals in a Telegram group | Done. **Verified live on testnet in a real Telegram group (Dec 25):** invoice #1, 50 TUSD, went from Unpaid to Held to Released, from a laptop and a phone with two Telegram accounts ([receipt](https://useallya.vercel.app/receipt.html?v=CBAZPGFBT7E6IGZUXXDSNYMYDWV7JCP4KGPRFNUUR326TQLDDZDBJGSK&i=1), and it's in the [demo video](https://youtu.be/OXeZbvjOL9s)). Also covered by offline tests (`bot-worker/test/deals.test.js`). See *Deals in a Telegram group* below. Needs vaults created with the Dec 24 contract code. |
| Pay with XLM (path payments) | Done. **Verified live on testnet (Dec 18):** XLM → 10 TUSD swap, then the invoice was paid in full. The pay page quotes XLM → invoice currency on Stellar's built-in exchange (Horizon `/paths/strict-receive`), swaps with max 2% slippage, then pays. On testnet the TUSD issuer keeps a standing offer so a market always exists. |
| Naira price + receipts | Done. **Verified live on testnet (Dec 18):** receipt for invoice #1 shows ≈ ₦13,863 and the payment with its transaction link. ₦ equivalents use a live USD→NGN rate (open.er-api.com, display only). `receipt.html` shows the invoice and every payment with its Stellar transaction; "Save as PDF" prints it. |
| Escrow: "hold until approved" | Done. **Verified live on testnet (Dec 21)**, in the app and in judge mode. Asked for by a tester ("secure the payment"). See *Escrow* below. Needs vaults created with the Dec 21 contract code. |
| Any Stellar wallet (Stellar Wallets Kit) | Built Dec 22. **Verified live on testnet with Varial** (connect, then sign a vault deployment); other wallets in the picker are not yet tested one by one. "Connect a wallet" opens the kit's picker: Varial, LOBSTR, xBull, Albedo, Hana, Rabet, WalletConnect and more. The wallet must be set to Stellar testnet. |
| Passkey wallet | Not built yet. |
| Yield on idle funds (Blend) | Not built yet. |

## Deals in a Telegram group

Many small jobs are agreed in a Telegram group: a designer and a client, or an influencer, a project and a manager. Payment is where it breaks down: "sent", a screenshot, and nobody is sure. With the Ally bot in the group:

1. The seller sends `/invoice@useallypaybot 50 Logo design` (naming the bot matters when the group has other bots: Telegram gives a bare command only to the bot that spoke last). The bot posts one card with a **Pay** button.
2. The client pays from the chat. The card changes to **Held: 50 TUSD**, so the seller can start knowing the money is there.
3. The work is delivered and the client taps **Release**. The card changes to **Released**.

The real cards from our Dec 25 test:

| Held | Released |
| --- | --- |
| <img src="docs/group/held.jpg" width="380" alt="Telegram card: Held, 50 TUSD, with the button I'm the client: release payment"> | <img src="docs/group/released.jpg" width="380" alt="Telegram card: Released, 50 TUSD, the seller has been paid"> |

What keeps it honest:

- **The card is read from the contract.** The pay page only tells the bot "look at invoice #1 again" (`POST /notify`). A fake request can't change a card.
- **Only the vault's owner can bill.** The bot's key is derived from the sender's Telegram user id, and the contract accepts only the key the owner approved. Anonymous admins are refused.
- **The bot can't touch the money.** `issue_held_invoice` is one of the two calls its key can make.
- **A group sees only its own deals,** never the seller's other payments.

Honest limits: the bot doesn't judge disputes (see below), and people should check the name is **@useallypaybot**, since anyone can make a lookalike bot. Pay links also work in WhatsApp, but the live card is Telegram only.

## Escrow ("hold until approved")

A tester asked for a way to "secure the payment". New clients and freelancers often don't trust each other: the client fears paying for work that never comes, and the freelancer fears starting without proof the money exists. A held invoice fixes both:

1. The freelancer ticks **Hold until the client approves** when creating the invoice.
2. The client pays on the pay page. The money is locked in the freelancer's vault: they can see it, but `payout` refuses to touch it (`FundsHeld`).
3. When the work arrives, the client taps **Release**. If the client never does, the contract lets anyone release it after the hold period (7 days): the freelancer taps **Collect** on the dashboard, so they are never stuck.
4. Until then the freelancer can refund it, but **only to the wallet that paid** (`NotPayer` otherwise).

Honest limits:

- **Pay page only.** Held invoices refuse W-address credits (`PayOnPayPage`), because the contract must know which wallet paid in order to let it release.
- **One payer per held invoice.** Only the first paying wallet can add more or release.
- **No referee.** It proves the money is there and lets the client approve it. It doesn't settle disputes: if the work is bad, the client can't force a refund, only the freelancer can refund. A dispute or arbitration step is future work.
- **Mainnet:** holding funds for others can be a regulated activity in some countries. Ally never holds the money itself (it stays in the freelancer's own vault contract), but a mainnet launch would need a legal check.

Contract tests: `held_payment_cannot_be_paid_out_until_released`, `unheld_money_can_still_be_paid_out_next_to_held_money`, `only_the_first_payer_can_pay_a_held_invoice`, `before_the_deadline_release_needs_the_payer_after_it_anyone`, `held_money_can_only_be_refunded_to_the_payer`, `held_invoices_refuse_w_address_credits_and_bad_hold_days`.

## Running on mainnet

A small pilot with real Circle USDC on Stellar mainnet (Dec 22), using the contract code testnet had that day (`83d5e6b0…0e7a`; testnet has since gained `issue_held_invoice`):

| Step | Transaction |
|---|---|
| Upload the vault contract code | [d419c506…](https://stellar.expert/explorer/public/tx/d419c506d2c99c31e61cc3b447057ca1e3ef3a2e290bf4ca18a6f247ef4feaa7) |
| Create a USDC vault: [`CAE6EU…DMJO`](https://stellar.expert/explorer/public/contract/CAE6EU2XYEYRLEKTC2TKA4DJUKIFAKJDXGLPPNKLL7XCPLVN6RESDMJO) | [be87e6f5…](https://stellar.expert/explorer/public/tx/be87e6f5f3daba153435dddfa98dc4fa22e9a5af379ad11625366c52ac96bee9) |
| Create invoice #1, “Mainnet pilot”, 1 USDC | [2308ff5f…](https://stellar.expert/explorer/public/tx/2308ff5fa9e8ace194948aaaa28b104d47b279dcd66f561f7be9a406b33ce3ff) |
| Pay 1 USDC **from the Varial wallet straight to the invoice's W-address** `WAE6EU2X…AAHRCU` (no memo) | [70eba3a5…](https://stellar.expert/explorer/public/tx/70eba3a5591ec187250af365b3c984791efd4cbac9b260aebe2b57fc2bb02966) |
| Ally's reconciler matched it: invoice #1 → **Paid** (1/1) | [c6dffab8…](https://stellar.expert/explorer/public/tx/c6dffab8c40d4f59ec876c30dd90b7291f11d1bf03682dd232947f0feedceab4) |
| Pay the 1 USDC out of the vault to the freelancer's wallet | [b2e8c83c…](https://stellar.expert/explorer/public/tx/b2e8c83ce6eb0f1a8ab9d7fe0a173ef163b5701feb4dc7fd49b2acfd88aba6f5) |

Run it yourself with [`scripts/mainnet-pilot.sh`](scripts/mainnet-pilot.sh) (`key` → `deploy` → `invoice` → `reconcile` → `status` → `payout` → `sweep`). It shows the cost and asks before spending. Uploading the 17 KB contract cost about 20 XLM; everything else cost a fraction of an XLM. The live website stays on testnet.

## How to run

**Easiest:** open the repo in GitHub Codespaces (Code → Codespaces → Create). `.devcontainer/` installs Rust, the Stellar CLI and Node for you; then run the commands below from `cargo test` on.

**Prerequisites (local):** Rust with the `wasm32v1-none` target, [Stellar CLI](https://developers.stellar.org/docs/tools/cli) 23+, Node.js 20+.

```bash
rustup target add wasm32v1-none
cargo test                      # 11 contract tests
stellar contract build          # builds target/wasm32v1-none/release/ally_vault.wasm
cd app && npm install && npm test   # 10 offline tests
npm run demo                    # full flow on testnet, ~2 minutes, no keys needed
```

`npm run demo` creates throwaway testnet accounts with friendbot, deploys a test token and the vault,
creates 3 invoices, pays them in different ways (exact, partial then complete, direct with overpayment,
one stray transfer), reconciles, refunds the overpayment and pays out. It prints every transaction's
stellar.expert link and saves them to `deployments/testnet.json`.

### Web app

```bash
cd web && npm install
npm run setup:testnet   # once: reads the demo vault's code hash, creates the test-dollar faucet
npm run dev             # http://localhost:5173
```

- **Dashboard** (`/`): connect a test wallet or Varial, create your vault, create invoices, copy pay links, see payments matched, refund, cash out.
- **Pay page** (`/pay.html?v=<vault>&i=<id>`): what the client sees. Pay in one tap (direct `pay()`), or send to the invoice's W-address from a wallet that supports W-addresses (QR + copy).
- `npm run build` outputs a static site in `web/dist` (deploy anywhere, e.g. Vercel with root `web`).

The test-dollar (TUSD) faucet runs in the Ally worker (`bot-worker/`, `POST /faucet`, at most 5 requests per wallet per day), which holds the issuer's signing key as a Cloudflare secret, so the web app ships no signing key. An earlier version kept a testnet-only faucet key in `web/src/testnet.json` (still visible in git history). `app/scripts/rotate-faucet-key.mjs` retired it on Dec 22: the worker's key became the issuer's signer and the old key's weight was set to 0, so it can no longer sign ([tx 945e1522…](https://stellar.expert/explorer/testnet/tx/945e152242c310f14e9a3486ffad8bf02a95a294d52e1caec7895bb9b4271a96)).

### Telegram alerts

Hosted free on Cloudflare Workers (`bot-worker/`): every minute it checks subscribed vaults for new payments and messages the owner. It holds no keys and never sends the same alert twice. Deploy steps: [bot-worker/README.md](bot-worker/README.md). Subscribe from the dashboard's "Get Telegram alerts" button.

A long-running Node version (`app/src/bot.js`, `npm run bot`) is also included for self-hosting.

### Running the reconciler against your own vault

```bash
cp .env.example .env   # fill in VAULT_CONTRACT_ID, TOKEN_CONTRACT_ID, RECONCILER_SECRET
cd app && node --env-file=../.env src/reconciler.js --watch
```

## Deployments

Filled in by `npm run demo` (`deployments/testnet.json`).

| Network | Vault contract | Transactions |
| --- | --- | --- |
| testnet | [CCYMEW32…WAJ7](https://stellar.expert/explorer/testnet/contract/CCYMEW32ODXIHJIY7C3EDUPCWHXUP3O2XDCJXNFOJB4IWQZUAO3ZWAJ7) | 15 txs in [deployments/testnet.json](deployments/testnet.json), e.g. [payout](https://stellar.expert/explorer/testnet/tx/37c4d3055b70b845618f11940d796d121d2994beb70da1ddb6cfd3d568292db3) |

## Contract interface

| Function | Who | What |
| --- | --- | --- |
| `create_invoice(amount, label) -> id` | owner | New invoice; its address is `W(vault, id)` |
| `create_held_invoice(amount, label, hold_days) -> id` | owner | Same, but payments are locked until released |
| `set_issuer(issuer)` | owner | Allow one key (the Telegram bot's) to create invoices, or remove it |
| `issue_invoice(issuer, amount, label)`, `issue_held_invoice(issuer, amount, label, hold_days)` | approved issuer | Create invoices only; this key can't move money |
| `release(id)` | the payer; anyone after the hold period | Unlock a held payment for the seller |
| `cancel_invoice(id)` | owner | Blocks `pay`; everything paid becomes refundable |
| `pay(from, id, amount)` | anyone | Direct payment, credited immediately |
| `record_payment(id, amount, tx_hash, event_index)` | reconciler | Credit a W-address transfer |
| `refund(id, to, amount)` | owner | Up to the overpaid part (or all, if cancelled) |
| `payout(to, amount)` | owner | Send funds to any address, including M/W muxed ones |
| `get_invoice`, `escrow`, `held`, `totals`, `refundable`, `is_recorded`, `next_id` | anyone | Views |

## License

MIT. See [LICENSE](LICENSE).
