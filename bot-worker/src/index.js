// Ally alerts bot on Cloudflare Workers.
//
// - Telegram sends messages to POST /telegram (a webhook), checked with a secret.
// - Every minute (cron) the worker reads new `payment_credited` events for all
//   subscribed vaults and messages their owners. It holds no Stellar keys.
// - Storage: Workers KV. "subs" = { vault: [chatId, ...] }; "sent:<eventId>"
//   marks alerts already sent (kept 2 days) so nothing is ever sent twice.
import {
  accountKey, creditFilters, decodeCredit, decodeInvoice, decodeNative, invoiceCreatedText, invoiceReadTx, issueTx,
  issuerKeypair, paidText, parseCommand, parseInvoice, readTx, seqFromEntries, shortVault,
} from "./core.js";

// How far back each run looks. Cron runs every minute (~12 ledgers); 40 ledgers
// covers late or skipped runs. Duplicates are filtered by the "sent:" keys.
const LOOKBACK_LEDGERS = 40;

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (req.method === "POST" && url.pathname === "/telegram") {
      if (req.headers.get("x-telegram-bot-api-secret-token") !== env.WEBHOOK_SECRET) {
        return new Response("forbidden", { status: 403 });
      }
      const update = await req.json().catch(() => null);
      if (update) await onUpdate(update, env).catch((e) => console.error("update", e));
      return new Response("ok");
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

  async scheduled(_event, env, ctx) {
    ctx.waitUntil(checkPayments(env).catch((e) => console.error("check", e)));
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
  if (cmd === "invoice") return onInvoice(env, chat, msg.text);
  return send(env, chat, "Commands: /invoice 10 Logo design, /status, /stop. To add a vault, use \"Get Telegram alerts\" on your dashboard.");
}

// ---------- /invoice ----------
async function onInvoice(env, chat, text) {
  const p = parseInvoice(text);
  if (p.error) return send(env, chat, p.error);
  const subs = await getSubs(env);
  // Newest connected vault first; skip vaults made before /invoice existed.
  const mine = Object.keys(subs).filter((v) => subs[v].includes(chat)).reverse();
  if (!mine.length) {
    return send(env, chat, `Connect your vault first: open ${env.APP_URL} and tap "Get Telegram alerts".`);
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
    return send(env, chat, "Your connected vault was created before Telegram invoices existed. Create a new vault on the dashboard, tap \"Get Telegram alerts\", then try again.");
  }
  const kp = await issuerKeypair(env.WEBHOOK_SECRET, vault, chat);
  const me = kp.publicKey();
  if (allowed !== me) {
    await ensureFunded(env, me);
    return send(env, chat, [
      "One-time setup: allow me to create invoices for your vault.",
      "I can only create invoices. I can never move your money.",
      "",
      `Approve here (sign with your vault's wallet): ${env.APP_URL}/?approve=${me}`,
      "",
      "Then send your /invoice command again.",
    ].join("\n"));
  }
  await ensureFunded(env, me);
  const seq = seqFromEntries(await rpc(env, "getLedgerEntries", { keys: [accountKey(me)] }));
  const base = { source: me, seq, passphrase: env.NETWORK_PASSPHRASE, vault, units: p.units, label: p.label };
  const sim = await rpc(env, "simulateTransaction", { transaction: issueTx(base).toXDR() });
  if (sim.error) return send(env, chat, `Couldn't create the invoice: ${String(sim.error).slice(0, 200)}`);
  const id = BigInt(decodeNative(sim.results[0].xdr));
  const tx = issueTx({ ...base, sim });
  tx.sign(kp);
  const sent = await rpc(env, "sendTransaction", { transaction: tx.toXDR() });
  if (sent.status === "ERROR") return send(env, chat, "Stellar rejected the transaction. Try again in a moment.");
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 1500));
    const t = await rpc(env, "getTransaction", { hash: sent.hash });
    if (t.status === "SUCCESS") {
      const code = await currencyOf(env, vault);
      const payUrl = `${env.APP_URL}/pay.html?v=${vault}&i=${id}`;
      return send(env, chat, invoiceCreatedText({ id, units: p.units, label: p.label, code, payUrl }));
    }
    if (t.status === "FAILED") return send(env, chat, "The invoice transaction failed on Stellar. Try again.");
  }
  return send(env, chat, `Still confirming. Check your dashboard in a minute (tx ${sent.hash.slice(0, 10)}…).`);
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
        const code = await currencyOf(env, c.vault);
        const text = paidText({ ...c, invoice, code, explorer: env.EXPLORER, appUrl: env.APP_URL });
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
