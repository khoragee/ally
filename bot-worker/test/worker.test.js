// Offline tests: core logic, plus the whole worker against fake RPC, Telegram and KV.
import test from "node:test";
import assert from "node:assert/strict";
import { Address, Keypair, Networks, StrKey, TransactionBuilder, nativeToScVal, xdr } from "@stellar/stellar-base";
import { creditFilters, decodeCredit, decodeInvoice, fromUnits, paidText, parseCommand } from "../src/core.js";
import worker from "../src/index.js";

const VAULT = StrKey.encodeContract(Buffer.alloc(32, 5));
const READ = Keypair.random().publicKey();
const TOKEN = StrKey.encodeContract(Buffer.alloc(32, 9));
const simFunction = (txXdr) =>
  TransactionBuilder.fromXDR(txXdr, Networks.TESTNET).operations[0].func.invokeContract().functionName().toString();

// ---- helpers that build real XDR, like the chain would ----
const sym = (s) => xdr.ScVal.scvSymbol(s);
const i128 = (n) => nativeToScVal(BigInt(n), { type: "i128" });
const u64 = (n) => nativeToScVal(BigInt(n), { type: "u64" });
const map = (obj) => xdr.ScVal.scvMap(
  Object.keys(obj).sort().map((k) => new xdr.ScMapEntry({ key: sym(k), val: obj[k] })),
);
function creditEvent({ id = "0000123-0000000001", vault = VAULT, invoiceId = 1, amount = 500000000, direct = true }) {
  return {
    id, contractId: vault, txHash: "ab".repeat(32), ledger: 123,
    topic: [sym("payment_credited").toXDR("base64"), u64(invoiceId).toXDR("base64")],
    value: map({ amount: i128(amount), paid_total: i128(amount), direct: xdr.ScVal.scvBool(direct) }).toXDR("base64"),
  };
}
function invoiceRetval({ amount = 500000000, paid = 500000000, refunded = 0, status = 1, label = "Logo design" }) {
  return map({
    amount: i128(amount), paid: i128(paid), refunded: i128(refunded),
    status: xdr.ScVal.scvU32(status), label: xdr.ScVal.scvString(label), created_at: u64(1),
  }).toXDR("base64");
}

// ---- fakes ----
function fakeKV() {
  const m = new Map();
  return {
    m,
    async get(k, type) { const v = m.get(k); return v === undefined ? null : type === "json" ? JSON.parse(v) : v; },
    async put(k, v) { m.set(k, v); },
    async list({ prefix }) { return { keys: [...m.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })) }; },
  };
}
function env(kv = fakeKV()) {
  return {
    ALLY: kv, TELEGRAM_BOT_TOKEN: "T", WEBHOOK_SECRET: "S", RPC_URL: "https://rpc.test",
    NETWORK_PASSPHRASE: "Test SDF Network ; September 2015", EXPLORER: "https://x", APP_URL: "https://app", READ_ACCOUNT: READ,
  };
}
function installFetch({ events = [], invoice = invoiceRetval({}), simError = null }) {
  const sent = [];
  const calls = [];
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    if (String(url).startsWith("https://api.telegram.org")) {
      sent.push({ method: String(url).split("/").pop(), ...body });
      return Response.json({ ok: true, result: {} });
    }
    calls.push(body.method);
    if (body.method === "getLatestLedger") return Response.json({ result: { sequence: 1000 } });
    if (body.method === "getEvents") return Response.json({ result: { events, cursor: "c", latestLedger: 1000 } });
    if (body.method === "simulateTransaction") {
      if (simError) return Response.json({ result: { error: simError } });
      const fn = simFunction(body.params.transaction);
      if (fn === "token") return Response.json({ result: { results: [{ xdr: new Address(TOKEN).toScVal().toXDR("base64") }] } });
      if (fn === "symbol") return Response.json({ result: { results: [{ xdr: xdr.ScVal.scvString("USDC").toXDR("base64") }] } });
      return Response.json({ result: { results: [{ xdr: invoice }] } });
    }
    throw new Error(`unexpected ${body.method}`);
  };
  return { sent, calls };
}
const run = async (e) => {
  const jobs = [];
  await worker.scheduled({}, e, { waitUntil: (p) => jobs.push(p) });
  await Promise.all(jobs);
};
const tgUpdate = (text, chat = 42) =>
  new Request("https://bot.test/telegram", {
    method: "POST",
    headers: { "x-telegram-bot-api-secret-token": "S", "content-type": "application/json" },
    body: JSON.stringify({ message: { chat: { id: chat }, text } }),
  });

// ---- core ----
test("core: commands, filters, units, text", () => {
  assert.deepEqual(parseCommand(`/start ${VAULT}`), { cmd: "start", vault: VAULT, arg: VAULT });
  assert.equal(parseCommand("/start").vault, null);
  assert.equal(parseCommand("hi").cmd, null);
  const many = Array.from({ length: 30 }, (_, i) => StrKey.encodeContract(Buffer.alloc(32, i + 1)));
  const f = creditFilters(many);
  assert.equal(f.length, 5); // capped at RPC limit
  assert.equal(f[0].contractIds.length, 5);
  assert.equal(fromUnits(500000000n), "50");
  assert.equal(fromUnits(5000000n), "0.5");
  const c = decodeCredit(creditEvent({}));
  assert.equal(c.invoiceId, 1n);
  assert.equal(c.amount, 500000000n);
  const inv = decodeInvoice(invoiceRetval({ paid: 200000000, status: 0 }));
  assert.equal(inv.status, "Open");
  assert.match(paidText({ ...c, amount: 200000000n, invoice: inv, explorer: "https://x" }), /20 of 50 paid, 30 still due/);
});

// ---- whole worker ----
test("webhook rejects a wrong secret", async () => {
  installFetch({});
  const r = await worker.fetch(new Request("https://bot.test/telegram", { method: "POST", body: "{}" }), env());
  assert.equal(r.status, 403);
});

test("/start <vault> subscribes; cron sends one alert; a second run sends nothing", async () => {
  const e = env();
  // Subscribing checks the vault exists: a real vault answers InvoiceNotFound for a missing invoice.
  let f = installFetch({ simError: "HostError: Error(Contract, #2)" });
  await worker.fetch(tgUpdate(`/start ${VAULT}`), e);
  assert.match(f.sent.at(-1).text, /Alerts on for vault/);
  assert.deepEqual(JSON.parse(e.ALLY.m.get("subs")), { [VAULT]: [42] });

  f = installFetch({ events: [creditEvent({})] });
  await run(e);
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].chat_id, 42);
  assert.match(f.sent[0].text, /You got paid 50 USDC/); // currency read from the vault
  assert.match(f.sent[0].text, /Paid in full/);

  // Same event still inside the lookback window: no duplicate.
  f = installFetch({ events: [creditEvent({})] });
  await run(e);
  assert.equal(f.sent.length, 0);
});

test("/start with something that isn't a vault is refused", async () => {
  const e = env();
  const f = installFetch({ simError: "HostError: Error(Storage, MissingValue)" });
  await worker.fetch(tgUpdate(`/start ${VAULT}`), e);
  assert.match(f.sent.at(-1).text, /doesn't look like an Ally vault/);
  assert.equal(e.ALLY.m.get("subs"), undefined);
});

test("/stop unsubscribes and cron then makes no RPC calls", async () => {
  const e = env();
  await e.ALLY.put("subs", JSON.stringify({ [VAULT]: [42] }));
  let f = installFetch({});
  await worker.fetch(tgUpdate("/stop"), e);
  assert.deepEqual(JSON.parse(e.ALLY.m.get("subs")), {});
  f = installFetch({ events: [creditEvent({})] });
  await run(e);
  assert.equal(f.calls.length, 0);
  assert.equal(f.sent.length, 0);
});

test("health endpoint", async () => {
  installFetch({});
  const r = await worker.fetch(new Request("https://bot.test/"), env());
  assert.deepEqual(await r.json(), { ok: true, bot: "Ally alerts", vaults: 0 });
});


