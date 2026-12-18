// Ally Telegram bot: "You got paid" alerts for any vault.
//
// The bot holds no keys. It watches each subscribed vault's `payment_credited`
// events (both direct `pay()` and reconciled W-address payments) and messages
// the owner's chat.
//
//   TELEGRAM_BOT_TOKEN=... node src/bot.js
//
// Subscribe: open https://t.me/<bot>?start=<vault C-address> (the dashboard's
// "Get Telegram alerts" button does this), or send /watch <vault id>.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StrKey, xdr, scValToNative } from "@stellar/stellar-sdk";
import { fromUnits, loadConfig } from "./config.js";
import { makeServer, sv, view } from "./chain.js";

const STATUS = ["Open", "Paid", "Cancelled"];

// ---------- subscriptions (JSON file; set DATA_DIR to a persistent volume) ----------
export function makeStore(file) {
  let data = { subs: {}, cursor: null, sent: [] };
  try { data = JSON.parse(fs.readFileSync(file, "utf8")); } catch { /* first run */ }
  const save = () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(data, null, 2));
  };
  return {
    // subs: { [vaultId]: [chatId, ...] }
    add(vault, chat) {
      const list = (data.subs[vault] ||= []);
      if (!list.includes(chat)) list.push(chat);
      save();
    },
    remove(chat, vault = null) {
      for (const v of Object.keys(data.subs)) {
        if (vault && v !== vault) continue;
        data.subs[v] = data.subs[v].filter((c) => c !== chat);
        if (!data.subs[v].length) delete data.subs[v];
      }
      save();
    },
    vaultsOf: (chat) => Object.keys(data.subs).filter((v) => data.subs[v].includes(chat)),
    chatsOf: (vault) => data.subs[vault] || [],
    vaults: () => Object.keys(data.subs),
    // Ids of payment events already alerted on (last 1000), so a crash or
    // restart never sends the same alert twice.
    wasSent: (id) => (data.sent || []).includes(id),
    markSent(id) {
      data.sent = [...(data.sent || []), id].slice(-1000);
      save();
    },
    get cursor() { return data.cursor; },
    set cursor(c) { data.cursor = c; save(); },
  };
}

// ---------- message text ----------
export function paidText({ amount, invoice, invoiceId, direct, txHash, explorer, appUrl, vault }) {
  const due = invoice.amount - (invoice.paid - invoice.refunded);
  const state =
    invoice.status === "Paid"
      ? "Paid in full ✓"
      : invoice.status === "Cancelled"
        ? "This invoice was cancelled: refund it from your dashboard."
        : `${fromUnits(invoice.paid - invoice.refunded)} of ${fromUnits(invoice.amount)} paid, ${fromUnits(due > 0n ? due : 0n)} still due.`;
  return [
    `💸 You got paid ${fromUnits(amount)} TUSD`,
    `Invoice #${invoiceId}: ${invoice.label}`,
    state,
    direct ? "Paid on the pay page." : "Sent to the invoice's own address.",
    "",
    `Transaction: ${explorer}/tx/${txHash}`,
    appUrl ? `Dashboard: ${appUrl}` : null,
  ].filter((l) => l !== null).join("\n");
}

export function parseStartArg(text) {
  const m = String(text || "").trim().match(/^\/(start|watch)(?:@\w+)?(?:\s+(\S+))?$/i);
  if (!m) return null;
  const arg = m[2] || "";
  return { cmd: m[1].toLowerCase(), vault: StrKey.isValidContract(arg) ? arg : null, raw: arg };
}

// ---------- Telegram API ----------
function tg(token) {
  const call = async (method, body) => {
    const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const j = await res.json();
    if (!j.ok) throw new Error(`${method}: ${j.description}`);
    return j.result;
  };
  return {
    call,
    send: (chat, text) => call("sendMessage", { chat_id: chat, text, disable_web_page_preview: true }),
  };
}

// ---------- event watching ----------
const sym = (s) => xdr.ScVal.scvSymbol(s).toXDR("base64");
const asScVal = (v) => (typeof v === "string" ? xdr.ScVal.fromXDR(v, "base64") : v);

// getEvents allows 5 filters x 5 contract ids per request.
export function creditFilters(vaults) {
  const out = [];
  for (let i = 0; i < vaults.length; i += 5) {
    out.push({ type: "contract", contractIds: vaults.slice(i, i + 5), topics: [[sym("payment_credited"), "*"]] });
  }
  return out;
}

export function decodeCredit(ev) {
  const topics = ev.topic.map(asScVal);
  if (scValToNative(topics[0]) !== "payment_credited") return null;
  const v = scValToNative(asScVal(ev.value));
  const vault = typeof ev.contractId === "string" ? ev.contractId : ev.contractId?.contractId?.() ?? String(ev.contractId);
  return {
    vault,
    invoiceId: BigInt(scValToNative(topics[1])),
    amount: BigInt(v.amount),
    direct: Boolean(v.direct),
    txHash: ev.txHash,
  };
}

async function pollOnce({ server, cfg, store, bot, readAccount, appUrl, log }) {
  const vaults = store.vaults();
  if (!vaults.length) return;
  const latest = (await server.getLatestLedger()).sequence;
  for (let i = 0; i < vaults.length; i += 25) {
    const filters = creditFilters(vaults.slice(i, i + 25));
    let req = store.cursor ? { cursor: store.cursor, filters, limit: 100 } : { startLedger: latest - 5, filters, limit: 100 };
    for (;;) {
      const page = await server.getEvents(req);
      for (const ev of page.events) {
        const c = decodeCredit(ev);
        if (!c || store.wasSent(ev.id)) continue;
        const raw = await view(server, cfg, readAccount, c.vault, "get_invoice", [sv.u64(c.invoiceId)]);
        const invoice = {
          amount: BigInt(raw.amount), paid: BigInt(raw.paid), refunded: BigInt(raw.refunded),
          status: typeof raw.status === "number" ? STATUS[raw.status] : String(raw.status), label: raw.label,
        };
        const text = paidText({ ...c, invoice, explorer: cfg.explorer, appUrl });
        for (const chat of store.chatsOf(c.vault)) {
          await bot.send(chat, text).catch((e) => log(`send to ${chat} failed: ${e.message}`));
        }
        store.markSent(ev.id);
        log(`alert: ${fromUnits(c.amount)} on ${c.vault.slice(0, 6)}… #${c.invoiceId}`);
      }
      // One cursor for all batches is fine while there are <= 25 vaults.
      if (vaults.length <= 25) store.cursor = page.cursor;
      if (page.events.length < 100) break;
      req = { cursor: page.cursor, filters, limit: 100 };
    }
  }
}

async function handleUpdate(u, { store, bot, server, cfg, readAccount, appUrl }) {
  const msg = u.message;
  if (!msg?.text) return;
  const chat = msg.chat.id;
  const p = parseStartArg(msg.text);
  if (p) {
    if (!p.vault) {
      return bot.send(chat, [
        "Hi! I'm the Ally bot. I message you the moment a client pays one of your invoices.",
        "",
        `Open your dashboard${appUrl ? ` (${appUrl})` : ""} and tap "Get Telegram alerts", or send:`,
        "/watch <your vault id, C…>",
      ].join("\n"));
    }
    try {
      await view(server, cfg, readAccount, p.vault, "next_id");
    } catch {
      return bot.send(chat, "That doesn't look like an Ally vault on testnet. Check the id on your dashboard.");
    }
    store.add(p.vault, chat);
    return bot.send(chat, `✅ Alerts on for vault ${p.vault.slice(0, 6)}…${p.vault.slice(-4)}.\nI'll message you here whenever an invoice gets paid. Send /stop to turn alerts off.`);
  }
  if (/^\/stop\b/i.test(msg.text)) {
    store.remove(chat);
    return bot.send(chat, "Alerts off. Open your dashboard and tap \"Get Telegram alerts\" to turn them back on.");
  }
  if (/^\/status\b/i.test(msg.text)) {
    const v = store.vaultsOf(chat);
    return bot.send(chat, v.length ? `Watching:\n${v.map((x) => `• ${x}`).join("\n")}` : "Not watching any vault yet.");
  }
  return bot.send(chat, "Commands: /watch <vault id>, /status, /stop");
}

async function main() {
  const cfg = loadConfig();
  const token = cfg.telegram.token;
  if (!token) {
    console.error("Set TELEGRAM_BOT_TOKEN (from @BotFather).");
    process.exit(1);
  }
  const here = path.dirname(fileURLToPath(import.meta.url));
  let readAccount = process.env.READ_ACCOUNT; // any existing account, used for simulations
  if (!readAccount) {
    try {
      readAccount = JSON.parse(fs.readFileSync(path.join(here, "..", "..", "web", "src", "testnet.json"), "utf8")).token.issuer;
    } catch {
      console.error("Set READ_ACCOUNT to any funded testnet account (G…).");
      process.exit(1);
    }
  }
  const appUrl = process.env.APP_URL || "https://useallya.vercel.app";
  const store = makeStore(path.join(process.env.DATA_DIR || path.join(here, "..", "data"), "bot.json"));
  const server = makeServer(cfg);
  const bot = tg(token);
  const log = (s) => console.log(new Date().toISOString(), s);
  const me = await bot.call("getMe", {});
  log(`bot @${me.username} running; watching ${store.vaults().length} vault(s)`);

  const ctx = { server, cfg, store, bot, readAccount, appUrl, log };
  // Watch the chain every 6 seconds.
  (async function loop() {
    for (;;) {
      try { await pollOnce(ctx); } catch (e) { log(`poll: ${e.message}`); }
      await new Promise((r) => setTimeout(r, 6000));
    }
  })();
  // Telegram long polling: waits up to 30s for a message, so it is idle, not busy.
  let offset = 0;
  for (;;) {
    try {
      const updates = await bot.call("getUpdates", { offset, timeout: 30, allowed_updates: ["message"] });
      for (const u of updates) {
        offset = u.update_id + 1;
        await handleUpdate(u, ctx).catch((e) => log(`update: ${e.message}`));
      }
    } catch (e) {
      log(`getUpdates: ${e.message}`);
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main();
}
