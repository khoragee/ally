// A deal in a Telegram group, end to end, against a fake chain, Telegram and KV.
import test from "node:test";
import assert from "node:assert/strict";
import { Keypair, Networks, StrKey, TransactionBuilder, nativeToScVal, scValToNative, xdr } from "@stellar/stellar-base";
import { dealState, issuerKeypair, parseNotify } from "../src/core.js";
import worker from "../src/index.js";

const VAULT = StrKey.encodeContract(Buffer.alloc(32, 5));
const TOKEN = StrKey.encodeContract(Buffer.alloc(32, 9));
const CLIENT = Keypair.random().publicKey();
const GROUP = -100777;
const SELLER = 42;
const STRANGER = 99;
const D = 10_000_000n;

const sym = (s) => xdr.ScVal.scvSymbol(s);
const i128 = (n) => nativeToScVal(BigInt(n), { type: "i128" });
const u64 = (n) => nativeToScVal(BigInt(n), { type: "u64" });
const map = (o) => xdr.ScVal.scvMap(Object.keys(o).sort().map((k) => new xdr.ScMapEntry({ key: sym(k), val: o[k] })));
const addr = (a) => nativeToScVal(a, { type: "address" });

function world() {
  const kv = new Map();
  const meta = new Map();
  const w = {
    issuer: null, invoices: new Map(), tg: [], blockDm: false,
    env: {
      POLL_MS: 0, TELEGRAM_BOT_TOKEN: "T", WEBHOOK_SECRET: "S", RPC_URL: "https://rpc.test", NETWORK_PASSPHRASE: Networks.TESTNET,
      EXPLORER: "https://x", APP_URL: "https://app", READ_ACCOUNT: Keypair.random().publicKey(),
      ALLY: {
        m: kv,
        async get(k, t) { const v = kv.get(k); return v === undefined ? null : t === "json" ? JSON.parse(v) : v; },
        async put(k, v, o) { kv.set(k, v); meta.set(k, o?.metadata); },
        async list({ prefix }) { return { keys: [...kv.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name, metadata: meta.get(name) })) }; },
      },
    },
  };
  kv.set("subs", JSON.stringify({ [VAULT]: [SELLER] }));
  const sorobanData = new xdr.SorobanTransactionData({
    ext: new xdr.SorobanTransactionDataExt(0),
    resources: new xdr.SorobanResources({ footprint: new xdr.LedgerFootprint({ readOnly: [], readWrite: [] }), instructions: 1, diskReadBytes: 0, writeBytes: 0 }),
    resourceFee: xdr.Int64.fromString("5000"),
  }).toXDR("base64");
  const account = xdr.LedgerEntryData.account(new xdr.AccountEntry({
    accountId: Keypair.random().xdrAccountId(), balance: xdr.Int64.fromString("1"), seqNum: xdr.Int64.fromString("7"), numSubEntries: 0,
    inflationDest: null, flags: 0, homeDomain: "", thresholds: Buffer.alloc(4), signers: [], ext: new xdr.AccountEntryExt(0),
  })).toXDR("base64");
  const call = (t) => {
    const c = TransactionBuilder.fromXDR(t, Networks.TESTNET).operations[0].func.invokeContract();
    return [c.functionName().toString(), c.args().map(scValToNative)];
  };
  const run = (fn, a) => {
    if (fn === "token") return addr(TOKEN);
    if (fn === "symbol") return xdr.ScVal.scvString("TUSD");
    if (fn === "issuer") return w.issuer ? addr(w.issuer) : xdr.ScVal.scvVoid();
    if (fn === "issue_held_invoice" || fn === "issue_invoice") {
      if (a[0] !== w.issuer) throw new Error("Error(Contract, #9)");
      return u64(w.invoices.size + 1);
    }
    const inv = w.invoices.get(String(a[0]));
    if (!inv) throw new Error("Error(Contract, #2)");
    if (fn === "get_invoice") return map({ amount: i128(inv.amount), paid: i128(inv.paid), refunded: i128(inv.refunded), status: xdr.ScVal.scvU32(inv.status), label: xdr.ScVal.scvString(inv.label), created_at: u64(1) });
    if (fn === "escrow") return inv.hold ? map({ payer: inv.paid ? addr(CLIENT) : xdr.ScVal.scvVoid(), hold_days: xdr.ScVal.scvU32(inv.hold), release_at: u64(1_800_000_000), held: i128(inv.held), released: xdr.ScVal.scvBool(inv.released) }) : xdr.ScVal.scvVoid();
    throw new Error(`fn ${fn}`);
  };
  globalThis.fetch = async (url, init) => {
    const b = JSON.parse(init.body);
    if (String(url).startsWith("https://api.telegram.org")) {
      if (w.blockDm && b.chat_id > 0) return Response.json({ ok: false, description: "Forbidden" });
      w.tg.push({ method: String(url).split("/").pop(), ...b });
      return Response.json({ ok: true, result: { message_id: 500 + w.tg.length } });
    }
    if (b.method === "getLatestLedger") return Response.json({ result: { sequence: 1000 } });
    if (b.method === "getEvents") return Response.json({ result: { events: [] } });
    if (b.method === "getLedgerEntries") return Response.json({ result: { entries: [{ xdr: account }] } });
    if (b.method === "simulateTransaction") {
      try {
        const v = run(...call(b.params.transaction));
        return Response.json({ result: { minResourceFee: "5000", transactionData: sorobanData, results: [{ auth: [], xdr: v.toXDR("base64") }] } });
      } catch (e) { return Response.json({ result: { error: e.message } }); }
    }
    if (b.method === "sendTransaction") {
      const [fn, a] = call(b.params.transaction);
      w.invoices.set(String(w.invoices.size + 1), { amount: a[1], label: a[2], hold: fn === "issue_held_invoice" ? a[3] : 0, paid: 0n, refunded: 0n, held: 0n, released: false, status: 0 });
      return Response.json({ result: { status: "PENDING", hash: "aa" } });
    }
    if (b.method === "getTransaction") return Response.json({ result: { status: "SUCCESS" } });
    throw new Error(b.method);
  };
  w.say = (text, { from = SELLER, chat = { id: GROUP, type: "supergroup" }, ...x } = {}) =>
    worker.fetch(new Request("https://bot.test/telegram", {
      method: "POST", headers: { "x-telegram-bot-api-secret-token": "S" },
      body: JSON.stringify({ message: { message_id: 10, chat, from: { id: from, first_name: "Tolu", is_bot: false }, text, ...x } }),
    }), w.env);
  w.notify = async (body) => (await worker.fetch(new Request("https://bot.test/notify", { method: "POST", body: JSON.stringify(body) }), w.env)).json();
  w.cron = async (minute) => {
    const jobs = [];
    await worker.scheduled({ scheduledTime: minute * 60000 }, w.env, { waitUntil: (p) => jobs.push(p) });
    await Promise.all(jobs);
  };
  w.last = () => w.tg.at(-1);
  return w;
}
const allowSeller = async (w) => { w.issuer = (await issuerKeypair("S", VAULT, SELLER)).publicKey(); };

test("a group deal goes Unpaid, Held, Released on one card", async () => {
  const w = world();
  await allowSeller(w);
  await w.say("/invoice@useallypaybot 50 Logo design");
  const card = w.last();
  assert.equal(card.chat_id, GROUP);
  assert.match(card.text, /Logo design\n50 TUSD · Invoice #1 · from Tolu\n\n⚪ Unpaid/);
  assert.equal(card.reply_markup.inline_keyboard[0][0].text, "Pay 50 TUSD");
  assert.equal(card.reply_markup.inline_keyboard[0][0].url, `https://app/pay.html?v=${VAULT}&i=1`);
  assert.equal(w.invoices.get("1").hold, 7);

  Object.assign(w.invoices.get("1"), { paid: 50n * D, held: 50n * D, status: 1 });
  w.tg.length = 0;
  assert.deepEqual(await w.notify({ vault: VAULT, invoice: "1" }), { ok: true, updated: true });
  assert.deepEqual(w.tg.map((m) => m.method), ["editMessageText", "sendMessage"]);
  assert.match(w.tg[0].text, /🔒 Held: 50 TUSD/);
  assert.match(w.tg[1].text, /work can start/);

  Object.assign(w.invoices.get("1"), { held: 0n, released: true });
  await w.notify({ vault: VAULT, invoice: "1" });
  assert.match(w.tg[2].text, /✅ Released: 50 TUSD/);
  assert.equal(w.tg[2].reply_markup.inline_keyboard[0][0].text, "Receipt");
});

test("a fake notify changes nothing: the state comes from the contract", async () => {
  const w = world();
  await allowSeller(w);
  await w.say("/invoice 50 Logo");
  w.tg.length = 0;
  assert.equal((await w.notify({ vault: VAULT, invoice: "1", status: "Paid" })).updated, false);
  assert.equal((await w.notify({ vault: VAULT, invoice: "9" })).updated, false);
  assert.equal((await w.notify({ vault: "nope", invoice: "1" })).ok, false);
  assert.equal(w.tg.length, 0);
});

test("only the vault's owner can bill from a group", async () => {
  const w = world();
  await allowSeller(w);
  await w.say("/invoice 50 Logo", { from: STRANGER });
  assert.match(w.last().text, /Connect your vault first/);
  // Even after connecting to the public vault address, their key isn't the approved one.
  w.env.ALLY.m.set("subs", JSON.stringify({ [VAULT]: [SELLER, STRANGER] }));
  await w.say("/invoice 50 Logo", { from: STRANGER });
  await w.say("/invoice 50 Logo", { sender_chat: { id: GROUP } });
  assert.match(w.last().text, /can't tell who you are/);
  assert.equal(w.invoices.size, 0);
});

test("first-time setup goes to the private chat, not the group", async () => {
  const w = world();
  await w.say("/invoice 50 Logo");
  assert.equal(w.tg[0].chat_id, SELLER);
  assert.match(w.tg[0].text, /\?approve=G/);
  assert.equal(w.tg[1].chat_id, GROUP);
  assert.doesNotMatch(w.tg[1].text, /approve=/);
  const x = world();
  x.blockDm = true;
  await x.say("/invoice 50 Logo");
  assert.match(x.last().text, /First connect your vault/);
});

test("a group is never subscribed to the vault's other payments", async () => {
  const w = world();
  await w.say(`/start ${VAULT}`);
  assert.match(w.last().text, /private chat/);
  assert.deepEqual(JSON.parse(w.env.ALLY.m.get("subs")), { [VAULT]: [SELLER] });
  w.tg.length = 0;
  await w.say("/status");
  await w.say("/stop");
  await w.say("hello");
  assert.equal(w.tg.length, 0);
});

test("cron catches a missed update after two looks, then stops", async () => {
  const w = world();
  await allowSeller(w);
  await w.say("/invoice 50 Logo");
  Object.assign(w.invoices.get("1"), { paid: 50n * D, held: 50n * D, status: 1 });
  w.tg.length = 0;
  await w.cron(3);
  assert.equal(w.tg.length, 0);
  await w.cron(4); // not a deal minute
  assert.equal(w.tg.length, 0);
  await w.cron(6);
  assert.equal(w.tg.length, 2);
  await w.cron(9);
  await w.cron(12);
  assert.equal(w.tg.length, 2);
});

test("private chat: /invoice is a normal invoice, /hold holds the money", async () => {
  const w = world();
  await allowSeller(w);
  const chat = { id: SELLER, type: "private" };
  await w.say("/invoice 10 Tea", { chat });
  assert.equal(w.invoices.get("1").hold, 0);
  assert.match(w.last().text, /pay\.html\?v=.*&i=1/);
  await w.say("/hold 10 Tea", { chat });
  assert.equal(w.invoices.get("2").hold, 7);
  assert.match(w.last().text, /held until the client releases it/);
});

test("dealState and parseNotify", () => {
  const inv = (o) => ({ amount: 50n, paid: 0n, refunded: 0n, status: "Open", ...o });
  const es = (o) => ({ held: 0n, released: false, holdDays: 7, releaseAt: 0, ...o });
  assert.equal(dealState(inv({}), es({})), "unpaid");
  assert.equal(dealState(inv({ paid: 20n }), es({ held: 20n })), "part-held");
  assert.equal(dealState(inv({ paid: 50n, refunded: 50n }), es({})), "refunded");
  assert.equal(dealState(inv({ paid: 50n, status: "Paid" }), null), "paid");
  assert.equal(dealState(inv({ status: "Cancelled" }), es({})), "cancelled");
  assert.equal(parseNotify({ vault: VAULT, invoice: "0" }), null);
  assert.deepEqual(parseNotify({ vault: VAULT, invoice: 3 }), { vault: VAULT, invoice: "3" });
});

test("a crash while creating an invoice is reported, not swallowed", async () => {
  const w = world();
  await allowSeller(w);
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (JSON.parse(init.body).method === "sendTransaction") throw new Error("network down");
    return real(url, init);
  };
  await w.say("/invoice 50 Logo");
  assert.match(w.last().text, /Something went wrong/);
});
