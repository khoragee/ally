// Ally alerts bot on Cloudflare Workers.
//
// - Telegram sends messages to POST /telegram (a webhook), checked with a secret.
// - Every minute (cron) the worker reads new `payment_credited` events for all
//   subscribed vaults and messages their owners.
// - POST /faucet and /market: the testnet TUSD faucet, signed with FAUCET_SECRET
//   (a worker secret), so no signing key is in the public repo.
// - Deals: /invoice in a group posts one card that follows the invoice on Stellar
//   (Unpaid, Held, Released). POST /notify only says "look at this invoice again";
//   the state always comes from the contract, so a fake request can't change a card.
// - Storage: Workers KV. "subs" = { vault: [chatId, ...] }; "sent:<eventId>"
//   marks alerts already sent (kept 2 days) so nothing is ever sent twice.
import { Keypair, nativeToScVal } from "@stellar/stellar-base";
import {
  accountKey, creditFilters, faucetTx, marketTx, parseFaucet, decodeCredit, decodeInvoice, decodeNative, invoiceCreatedText, invoiceReadTx, issueTx,
  dealCard, dealDone, dealKey, dealState, dealUpdateText, decodeEscrow, issuerKeypair, paidText, parseCommand, parseInvoice, parseNotify, readTx, seqFromEntries, shortVault,
} from "./core.js";

// How far back each run looks. Cron runs every minute (~12 ledgers); 40 ledgers
// covers late or skipped runs. Duplicates are filtered by the "sent:" keys.
const LOOKBACK_LEDGERS = 40;
const HOLD_DAYS = 7;
const DEAL_TTL = 60 * 86400; // keep a deal card's record for 60 days

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (req.method === "POST" && url.pathname === "/telegram") {
      if (req.headers.get("x-telegram-bot-api-secret-token") !== env.WEBHOOK_SECRET) {
        return new Response("forbidden", { status: 403 });
      }
      const update = await req.json().catch(() => null);
      if (update) {
        await onUpdate(update, env).catch(async (e) => {
          console.error("update", e);
          const m = update.message;
          if (m && ["invoice", "hold"].includes(parseCommand(m.text).cmd)) {
            await send(env, m.chat.id, "Something went wrong. Check your dashboard before trying again, in case the invoice was created.").catch(() => {});
          }
        });
      }
      return new Response("ok");
    }
    if (["/faucet", "/market", "/notify"].includes(url.pathname)) {
      if (req.method === "OPTIONS") return new Response(null, { headers: cors(env) });
      if (req.method !== "POST") return json(env, { ok: false, error: "POST only" }, 405);
      try {
        if (url.pathname === "/notify") {
          const p = parseNotify(await req.json().catch(() => ({})));
          if (!p) return json(env, { ok: false, error: "vault and invoice are required" }, 400);
          return json(env, { ok: true, updated: await refreshDeal(env, p.vault, p.invoice) });
        }
        return url.pathname === "/faucet" ? await onFaucet(req, env) : await onMarket(env);
      } catch (e) {
        console.error(url.pathname, e);
        return json(env, { ok: false, error: String(e.message || e).slice(0, 300) }, 500);
      }
    }
    if (url.pathname === "/setup") {
      // One-time: point Telegram at this worker. Visit /setup?key=<WEBHOOK_SECRET>.
      if (url.searchParams.get("key") !== env.WEBHOOK_SECRET) return new Response("forbidden", { status: 403 });
      if (!env.TELEGRAM_BOT_TOKEN) return Response.json({ ok: false, error: "TELEGRAM_BOT_TOKEN is not set" }, { status: 500 });
      try {
      const me = await tg(env, "getMe", {});
      const hook = await tg(env, "setWebhook", {
        url: `${url.origin}/telegram`,
        secret_token: env.WEBHOOK_SECRET,
        allowed_updates: ["message"],
        drop_pending_updates: true,
      });
      await tg(env, "setMyCommands", {
        commands: [
          { command: "start", description: "Turn on payment alerts" },
          { command: "invoice", description: "Create an invoice: /invoice 10 Logo design" },
          { command: "hold", description: "Invoice with the money held until approved: /hold 50 Logo" },
          { command: "status", description: "Show which vault you're watching" },
          { command: "stop", description: "Turn off alerts" },
        ],
      });
      return Response.json({ ok: true, bot: `@${me.username}`, webhook: hook });
      } catch (e) {
        // Most often: a wrong bot token ("Unauthorized" / "Not Found").
        return Response.json({ ok: false, error: String(e.message) }, { status: 500 });
      }
    }
    const subs = await getSubs(env);
    return Response.json({ ok: true, bot: "Ally alerts", vaults: Object.keys(subs).length });
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(checkPayments(env).catch((e) => console.error("check", e)));
    // Safety net for deal cards when a /notify never arrived (every 3 minutes).
    if (Math.floor((event?.scheduledTime || 0) / 60000) % 3 === 0) {
      ctx.waitUntil(checkDeals(env).catch((e) => console.error("deals", e)));
    }
  },
};

// ---------- Telegram ----------
async function tg(env, method, body) {
  const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const j = await res.json();
  if (!j.ok) throw new Error(`${method}: ${j.description}`);
  return j.result;
}
const send = (env, chat, text) => tg(env, "sendMessage", { chat_id: chat, text, disable_web_page_preview: true });

async function onUpdate(update, env) {
  const msg = update.message;
  if (!msg?.text) return;
  const chat = msg.chat.id;
  const { cmd, vault } = parseCommand(msg.text);
  if (msg.chat.type === "group" || msg.chat.type === "supergroup") return onGroup(env, msg, cmd, vault);

  if (cmd === "start" || cmd === "watch") {
    if (!vault) {
      return send(env, chat, [
        "Hi! I'm the Ally bot. I message you the moment a client pays one of your invoices.",
        "",
        `Open your dashboard (${env.APP_URL}) and tap "Get Telegram alerts".`,
        "Or send: /watch <your vault id, C…>",
      ].join("\n"));
    }
    if (!(await isVault(env, vault))) {
      return send(env, chat, "That doesn't look like an Ally vault on testnet. Check the id on your dashboard.");
    }
    const subs = await getSubs(env);
    // Re-insert so the most recently connected vault is last (newest).
    const list = (subs[vault] || []).filter((c) => c !== chat);
    list.push(chat);
    delete subs[vault];
    subs[vault] = list;
    await env.ALLY.put("subs", JSON.stringify(subs));
    return send(env, chat, `✅ Alerts on for vault ${shortVault(vault)}.\nI'll message you here whenever an invoice gets paid. Send /stop to turn alerts off.`);
  }
  if (cmd === "stop") {
    const subs = await getSubs(env);
    for (const v of Object.keys(subs)) {
      subs[v] = subs[v].filter((c) => c !== chat);
      if (!subs[v].length) delete subs[v];
    }
    await env.ALLY.put("subs", JSON.stringify(subs));
    return send(env, chat, "Alerts off. Tap \"Get Telegram alerts\" on your dashboard to turn them back on.");
  }
  if (cmd === "status") {
    const subs = await getSubs(env);
    const mine = Object.keys(subs).filter((v) => subs[v].includes(chat));
    return send(env, chat, mine.length ? `Watching:\n${mine.map((v) => `• ${v}`).join("\n")}` : "Not watching any vault yet.");
  }
  if (cmd === "invoice" || cmd === "hold") {
    return onInvoice(env, { user: chat, text: msg.text, holdDays: cmd === "hold" ? HOLD_DAYS : 0, say: (t) => send(env, chat, t) });
  }
  return send(env, chat, "Commands: /invoice 10 Logo design, /hold 50 Logo design (money held until the client approves), /status, /stop. To add a vault, use \"Get Telegram alerts\" on your dashboard.");
}

// ---------- testnet faucet ----------
// The TUSD issuer account is signed for by FAUCET_SECRET, a worker secret, so no
// signing key lives in the public repo. Limited to 5 requests per address per day.
const cors = (env) => ({
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "POST, OPTIONS",
  "access-control-allow-headers": "content-type",
});
const json = (env, body, status = 200) => Response.json(body, { status, headers: cors(env) });

async function signAndSend(env, build) {
  const kp = Keypair.fromSecret(env.FAUCET_SECRET);
  for (let attempt = 0; attempt < 3; attempt++) {
    const seq = seqFromEntries(await rpc(env, "getLedgerEntries", { keys: [accountKey(env.TOKEN_ISSUER)] }));
    const tx = build(seq);
    tx.sign(kp);
    const sent = await rpc(env, "sendTransaction", { transaction: tx.toXDR() });
    if (sent.status === "TRY_AGAIN_LATER" || (sent.status === "ERROR" && /BadSeq/i.test(sent.errorResultXdr || "") )) {
      await new Promise((r) => setTimeout(r, 1200));
      continue;
    }
    if (sent.status === "ERROR") throw new Error("Stellar rejected the transaction");
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      const t = await rpc(env, "getTransaction", { hash: sent.hash });
      if (t.status === "SUCCESS") return sent.hash;
      if (t.status === "FAILED") throw new Error("The transaction failed on Stellar (does the account trust TUSD?)");
    }
    return sent.hash;
  }
  throw new Error("Busy, try again in a moment");
}

async function onFaucet(req, env) {
  if (!env.FAUCET_SECRET) return json(env, { ok: false, error: "Faucet is not configured" }, 503);
  const p = parseFaucet(await req.json().catch(() => ({})));
  if (p.error) return json(env, { ok: false, error: p.error }, 400);
  const day = new Date().toISOString().slice(0, 10);
  const key = `fct:${day}:${p.address}`;
  const n = Number((await env.ALLY.get(key)) || 0);
  if (n >= 5) return json(env, { ok: false, error: "Daily limit reached for this wallet. Try again tomorrow." }, 429);
  await env.ALLY.put(key, String(n + 1), { expirationTtl: 2 * 86400 });
  const hash = await signAndSend(env, (seq) => faucetTx({
    issuer: env.TOKEN_ISSUER, seq, passphrase: env.NETWORK_PASSPHRASE, code: env.TOKEN_CODE, to: p.address, amount: p.amount,
  }));
  return json(env, { ok: true, hash, amount: p.amount });
}

async function onMarket(env) {
  if (!env.FAUCET_SECRET) return json(env, { ok: false, error: "Faucet is not configured" }, 503);
  const horizon = env.HORIZON_URL || "https://horizon-testnet.stellar.org";
  const j = await fetch(`${horizon}/offers?seller=${env.TOKEN_ISSUER}&limit=20`).then((r) => r.json());
  const live = (j._embedded?.records || []).some((o) =>
    o.selling.asset_code === env.TOKEN_CODE && o.buying.asset_type === "native" && Number(o.amount) > 100000);
  if (live) return json(env, { ok: true, already: true });
  const hash = await signAndSend(env, (seq) => marketTx({
    issuer: env.TOKEN_ISSUER, seq, passphrase: env.NETWORK_PASSPHRASE, code: env.TOKEN_CODE,
  }));
  return json(env, { ok: true, hash });
}

// ---------- groups ----------
async function onGroup(env, msg, cmd, vault) {
  const chat = msg.chat.id;
  const reply = (text) => tg(env, "sendMessage", { chat_id: chat, text, ...replyTo(msg), link_preview_options: { is_disabled: true } });
  if (cmd === "start" || cmd === "help") {
    if (vault) return reply("Connect your vault in a private chat with me, not in a group. Then use /invoice here.");
    return reply([
      "Hi! I keep deals in this chat honest.",
      "",
      "To bill a client, send:",
      `/invoice${at(env)} 50 Logo design`,
      "",
      "The client taps Pay. The money is locked, and everyone here sees it.",
      "When the work is delivered, the client taps Release.",
      "",
      `Sellers need a vault first: ${env.APP_URL}`,
    ].join("\n"));
  }
  if (cmd !== "invoice" && cmd !== "hold") return; // other bots' commands, /status etc.
  // Anonymous admins and channels share one Telegram id, so we can't tell who is asking.
  if (msg.sender_chat || !msg.from || msg.from.is_bot) {
    return reply("I can't tell who you are. Turn off \"Remain anonymous\" for this group, then send it again.");
  }
  const user = msg.from.id;
  await onInvoice(env, {
    user,
    text: msg.text,
    holdDays: HOLD_DAYS,
    say: reply,
    // Setup steps go to the seller's private chat.
    setup: async (text) => {
      const ok = await send(env, user, text).then(() => true, () => false);
      return reply(ok
        ? "One-time setup needed. I've sent you the steps in our private chat."
        : `First connect your vault: open ${env.APP_URL} and tap "Get Telegram alerts".`);
    },
    created: ({ vault: v, id }) => openDeal(env, msg, v, id),
  });
}

// In a group Telegram only delivers a bare /invoice to the bot that spoke last, so a
// command there must name the bot: /invoice@useallypaybot.
const at = (env) => (env.BOT_USERNAME ? `@${env.BOT_USERNAME}` : "");
const replyTo = (msg) => ({
  reply_parameters: { message_id: msg.message_id, allow_sending_without_reply: true },
  ...(msg.is_topic_message ? { message_thread_id: msg.message_thread_id } : {}),
});
const buttons = (b) => ({ inline_keyboard: b ? [[b]] : [] });
const dealId = (vault, id) => `deal:${vault}:${id}`;

async function dealView(env, vault, id, by) {
  const [invoice, escrow, code] = await Promise.all([
    simulateInvoice(env, vault, id), readEscrow(env, vault, id), currencyOf(env, vault),
  ]);
  const query = `?v=${vault}&i=${id}`;
  const card = dealCard({
    id, invoice, escrow, code, by, payUrl: `${env.APP_URL}/pay.html${query}`, receiptUrl: `${env.APP_URL}/receipt.html${query}`,
  });
  return { invoice, escrow, code, card, key: dealKey(invoice, escrow), state: dealState(invoice, escrow) };
}

async function openDeal(env, msg, vault, id) {
  const by = String(msg.from.first_name || "").slice(0, 40);
  const v = await dealView(env, vault, id, by);
  const m = await tg(env, "sendMessage", {
    chat_id: msg.chat.id, text: v.card.text, reply_markup: buttons(v.card.button), ...replyTo(msg),
    link_preview_options: { is_disabled: true },
  });
  await saveDeal(env, vault, id, { chat: msg.chat.id, msg: m.message_id, by, key: v.key }, v.state);
}

const saveDeal = (env, vault, id, deal, state) =>
  env.ALLY.put(dealId(vault, id), JSON.stringify(deal), { expirationTtl: DEAL_TTL, metadata: { done: dealDone(state) } });

// Read the invoice from Stellar and redraw its card if something changed.
// `confirm` (cron): only act when two runs in a row see the same change, because KV
// can be a minute behind and the update may already have been posted by /notify.
async function refreshDeal(env, vault, id, { confirm = false } = {}) {
  const deal = await env.ALLY.get(dealId(vault, id), "json");
  if (!deal) return false;
  const v = await dealView(env, vault, id, deal.by);
  if (v.key === deal.key) return false;
  if (confirm && deal.pending !== v.key) {
    await saveDeal(env, vault, id, { ...deal, pending: v.key }, "unpaid");
    return false;
  }
  // Save first: a repeated request then finds nothing new to post.
  await saveDeal(env, vault, id, { chat: deal.chat, msg: deal.msg, by: deal.by, key: v.key }, v.state);
  await tg(env, "editMessageText", {
    chat_id: deal.chat, message_id: deal.msg, text: v.card.text, reply_markup: buttons(v.card.button),
    link_preview_options: { is_disabled: true },
  }).catch((e) => console.error("edit", e.message));
  const text = dealUpdateText(v);
  if (text) {
    await tg(env, "sendMessage", {
      chat_id: deal.chat, text, reply_parameters: { message_id: deal.msg, allow_sending_without_reply: true },
    }).catch((e) => console.error("update", e.message));
  }
  return true;
}

async function checkDeals(env) {
  const { keys } = await env.ALLY.list({ prefix: "deal:", limit: 1000 });
  const open = keys.filter((k) => !k.metadata?.done);
  // Free Workers allow 50 outside calls per run: look at 8 deals, a different 8 each time.
  const start = open.length > 8 ? (Math.floor(Date.now() / 360000) * 8) % open.length : 0;
  for (const k of [...open.slice(start), ...open.slice(0, start)].slice(0, 8)) {
    const [, vault, id] = k.name.split(":");
    await refreshDeal(env, vault, id, { confirm: true }).catch((e) => console.error(k.name, e.message));
  }
}

// ---------- /invoice and /hold ----------
// `user` is the Telegram user id. Only vaults that this user connected in a private
// chat count, and the signing key is derived from their id.
async function onInvoice(env, { user, text, holdDays, say, setup = say, created }) {
  const p = parseInvoice(text);
  if (p.error) return say(p.error);
  const subs = await getSubs(env);
  // Newest connected vault first; skip vaults made before /invoice existed.
  const mine = Object.keys(subs).filter((v) => subs[v].includes(user)).reverse();
  if (!mine.length) {
    return say(`Connect your vault first: open ${env.APP_URL} and tap "Get Telegram alerts".`);
  }
  let vault = null;
  let allowed;
  for (const v of mine) {
    try {
      allowed = await read(env, v, "issuer");
      vault = v;
      break;
    } catch { /* older vault without issue_invoice */ }
  }
  if (!vault) {
    return say("Your connected vault was created before Telegram invoices existed. Create a new vault on the dashboard, tap \"Get Telegram alerts\", then try again.");
  }
  const kp = await issuerKeypair(env.WEBHOOK_SECRET, vault, user);
  const me = kp.publicKey();
  if (allowed !== me) {
    await ensureFunded(env, me);
    return setup([
      "One-time setup: allow me to create invoices for your vault.",
      "I can only create invoices. I can never move your money.",
      "",
      `Approve here (sign with your vault's wallet): ${env.APP_URL}/?approve=${me}`,
      "",
      `Then send your command again. In a group, use /invoice${at(env)} so it always reaches me.`,
    ].join("\n"));
  }
  await ensureFunded(env, me);
  const seq = seqFromEntries(await rpc(env, "getLedgerEntries", { keys: [accountKey(me)] }));
  const base = { source: me, seq, passphrase: env.NETWORK_PASSPHRASE, vault, units: p.units, label: p.label, holdDays };
  const sim = await rpc(env, "simulateTransaction", { transaction: issueTx(base).toXDR() });
  if (sim.error) {
    if (holdDays && /MissingValue|non-existent|UnexpectedType/i.test(String(sim.error))) {
      return say("Your vault was made before I could hold payments. Create a new vault on the dashboard, tap \"Get Telegram alerts\", then try again.");
    }
    return say(`Couldn't create the invoice: ${String(sim.error).slice(0, 200)}`);
  }
  const id = BigInt(decodeNative(sim.results[0].xdr));
  const tx = issueTx({ ...base, sim });
  tx.sign(kp);
  const sent = await rpc(env, "sendTransaction", { transaction: tx.toXDR() });
  if (sent.status === "ERROR") return say("Stellar rejected the transaction. Try again in a moment.");
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, env.POLL_MS ?? 1500));
    const t = await rpc(env, "getTransaction", { hash: sent.hash });
    if (t.status === "SUCCESS") {
      // `id` is certain: the footprint only covers this id's storage, so if another
      // invoice had taken it first, this transaction would have failed instead.
      if (created) return created({ vault, id });
      const code = await currencyOf(env, vault);
      const payUrl = `${env.APP_URL}/pay.html?v=${vault}&i=${id}`;
      return say(invoiceCreatedText({ id, units: p.units, label: p.label, code, payUrl, holdDays }));
    }
    if (t.status === "FAILED") return say("The invoice transaction failed on Stellar. Try again.");
  }
  return say(`Still confirming. Check your dashboard in a minute (tx ${sent.hash.slice(0, 10)}…).`);
}

// null for a normal invoice, or a vault made before escrow existed.
async function readEscrow(env, vault, id) {
  try {
    return decodeEscrow(await read(env, vault, "escrow", [nativeToScVal(BigInt(id), { type: "u64" })]));
  } catch { return null; }
}

// Read-only contract call (simulation).
async function read(env, contract, fn, args = []) {
  const transaction = readTx({ readAccount: env.READ_ACCOUNT, passphrase: env.NETWORK_PASSPHRASE, contract, fn, args });
  const r = await rpc(env, "simulateTransaction", { transaction });
  if (r.error || !r.results?.[0]?.xdr) throw new Error(r.error || "no result");
  return decodeNative(r.results[0].xdr);
}

// Testnet: the bot's per-vault key pays its own small fees, funded by friendbot.
async function ensureFunded(env, address) {
  const r = await rpc(env, "getLedgerEntries", { keys: [accountKey(address)] });
  if (seqFromEntries(r) !== null) return;
  await fetch(`${env.FRIENDBOT_URL || "https://friendbot.stellar.org"}/?addr=${address}`);
}

// ---------- storage ----------
async function getSubs(env) {
  return (await env.ALLY.get("subs", "json")) || {};
}

// ---------- Stellar RPC ----------
async function rpc(env, method, params) {
  const res = await fetch(env.RPC_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const j = await res.json();
  if (j.error) throw new Error(`${method}: ${j.error.message || JSON.stringify(j.error)}`);
  return j.result;
}

async function simulateInvoice(env, vault, invoiceId) {
  const transaction = invoiceReadTx({ readAccount: env.READ_ACCOUNT, passphrase: env.NETWORK_PASSPHRASE, vault, invoiceId });
  const r = await rpc(env, "simulateTransaction", { transaction });
  if (r.error || !r.results?.[0]?.xdr) throw new Error(r.error || "simulation returned no result");
  return decodeInvoice(r.results[0].xdr);
}

// The vault's currency code ("USDC", "TUSD"…), cached for a day.
async function currencyOf(env, vault) {
  const key = `code:${vault}`;
  const cached = await env.ALLY.get(key);
  if (cached) return cached;
  const read = async (contract, fn) => {
    const transaction = readTx({ readAccount: env.READ_ACCOUNT, passphrase: env.NETWORK_PASSPHRASE, contract, fn });
    const r = await rpc(env, "simulateTransaction", { transaction });
    if (r.error || !r.results?.[0]?.xdr) throw new Error(r.error || "no result");
    return decodeNative(r.results[0].xdr);
  };
  try {
    const token = await read(vault, "token");
    const code = String(await read(token, "symbol"));
    await env.ALLY.put(key, code, { expirationTtl: 86400 });
    return code;
  } catch {
    return "USD";
  }
}

async function isVault(env, vault) {
  try {
    await simulateInvoice(env, vault, 1); // invoice #1 may not exist yet...
    return true;
  } catch (e) {
    // ...a real vault then fails with its own InvoiceNotFound error (#2).
    return /Error\(Contract, #2\)/.test(String(e.message));
  }
}

async function checkPayments(env) {
  const subs = await getSubs(env);
  const vaults = Object.keys(subs);
  if (!vaults.length) return;
  const latest = (await rpc(env, "getLatestLedger", {})).sequence;
  for (let i = 0; i < vaults.length; i += 25) {
    const filters = creditFilters(vaults.slice(i, i + 25));
    let params = { startLedger: latest - LOOKBACK_LEDGERS, filters, pagination: { limit: 100 } };
    for (let page = 0; page < 10; page++) {
      const r = await rpc(env, "getEvents", params);
      for (const ev of r.events || []) {
        const c = decodeCredit(ev);
        if (!c) continue;
        const key = `sent:${c.id}`;
        if (await env.ALLY.get(key)) continue;
        const invoice = await simulateInvoice(env, c.vault, c.invoiceId);
        const escrow = await readEscrow(env, c.vault, c.invoiceId);
        const code = await currencyOf(env, c.vault);
        const text = paidText({ ...c, invoice, escrow, code, explorer: env.EXPLORER, appUrl: env.APP_URL });
        for (const chat of subs[c.vault] || []) {
          await send(env, chat, text).catch((e) => console.error(`send ${chat}`, e.message));
        }
        await env.ALLY.put(key, "1", { expirationTtl: 172800 });
        console.log(`alert ${c.vault.slice(0, 6)} #${c.invoiceId} ${c.amount}`);
      }
      if ((r.events || []).length < 100) break;
      params = { filters, pagination: { cursor: r.cursor, limit: 100 } };
    }
  }
}
