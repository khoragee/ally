// Offline tests: no network needed.
import test from "node:test";
import assert from "node:assert/strict";
import { Address, Keypair, StrKey, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { fromUnits, toUnits } from "../src/config.js";
import { invoiceAddress, parseInvoiceAddress, payUri } from "../src/waddr.js";
import { decodeTransfer, eventIndexOf, transferFilter } from "../src/decode.js";
import { contractErrorName, normalizeInvoice } from "../src/reconciler.js";
import { paidMessage } from "../src/notify.js";

const vault = StrKey.encodeContract(Buffer.alloc(32, 3));
const token = StrKey.encodeContract(Buffer.alloc(32, 4));
const payer = Keypair.random().publicKey();

const ev = ({ to = vault, value, id = "0000000123-0000000002" }) => ({
  id,
  ledger: 10,
  ledgerClosedAt: "2026-12-17T10:00:00Z",
  txHash: "ab".repeat(32),
  topic: [
    xdr.ScVal.scvSymbol("transfer"),
    new Address(payer).toScVal(),
    new Address(to).toScVal(),
    nativeToScVal("TUSD:GISSUER", { type: "string" }),
  ],
  value,
});

test("invoice W-address round-trips and rejects id 0", () => {
  const w = invoiceAddress(vault, 42);
  assert.ok(w.startsWith("W"));
  assert.equal(w.length, 69);
  assert.deepEqual(parseInvoiceAddress(w), { contractId: vault, id: 42n });
  assert.throws(() => invoiceAddress(vault, 0));
  assert.throws(() => invoiceAddress(payer, 1));
  assert.equal(parseInvoiceAddress(vault), null);
});

test("max u64 id works", () => {
  const max = 2n ** 64n - 1n;
  assert.equal(parseInvoiceAddress(invoiceAddress(vault, max)).id, max);
});

test("muxed transfer decodes to an invoice payment", () => {
  const value = nativeToScVal({
    amount: nativeToScVal(1500000000n, { type: "i128" }),
    to_muxed_id: nativeToScVal(7n, { type: "u64" }),
  });
  const t = decodeTransfer(ev({ value }), vault);
  assert.equal(t.amount, 1500000000n);
  assert.equal(t.invoiceId, 7n);
  assert.equal(t.eventIndex, 2);
  assert.equal(t.from, payer);
});

test("plain transfer has no invoice id; other destinations are ignored", () => {
  const value = nativeToScVal(5n, { type: "i128" });
  assert.equal(decodeTransfer(ev({ value }), vault).invoiceId, null);
  assert.equal(decodeTransfer(ev({ value, to: token }), vault), null);
});

test("event index parsing and filter shape", () => {
  assert.equal(eventIndexOf("0004389466181652480-0000000011"), 11);
  assert.throws(() => eventIndexOf("bad"));
  const f = transferFilter(token, vault);
  assert.deepEqual(f.contractIds, [token]);
  assert.equal(f.topics.length, 2);
});

test("units convert both ways", () => {
  assert.equal(toUnits("150"), 1500000000n);
  assert.equal(toUnits("0.5"), 5000000n);
  assert.equal(fromUnits(1500000000n), "150");
  assert.equal(fromUnits(5000000n), "0.5");
});

test("invoice normalisation, error names and alert text", () => {
  const inv = normalizeInvoice({ amount: 4000000000n, paid: 2500000000n, refunded: 0n, status: 0, label: "Website", created_at: 1n });
  assert.equal(inv.status, "Open");
  assert.equal(contractErrorName(new Error("HostError: Error(Contract, #2)")), "InvoiceNotFound");
  assert.equal(contractErrorName(new Error("other")), null);
  const msg = paidMessage({ invoice: inv, credit: { invoiceId: 2n, amount: 2500000000n, txHash: "ff" }, explorer: "https://x" });
  assert.match(msg, /You got paid 250 USDC for "Website"/);
  assert.match(msg, /250\/400 paid, 150 still due/);
});

test("pay link", () => {
  const uri = payUri({ destination: invoiceAddress(vault, 1), amount: "150", assetCode: "USDC", assetIssuer: "GA" });
  assert.match(uri, /^web\+stellar:pay\?destination=W/);
});

test("direct pay() credit event is recognised", async () => {
  const { isDirectCredit } = await import("../src/decode.js");
  const value = nativeToScVal({
    amount: nativeToScVal(1n, { type: "i128" }),
    paid_total: nativeToScVal(1n, { type: "i128" }),
    direct: true,
  });
  const e = { topic: [xdr.ScVal.scvSymbol("payment_credited"), nativeToScVal(3n, { type: "u64" })], value };
  assert.equal(isDirectCredit(e), true);
  const notDirect = { ...e, value: nativeToScVal({ amount: nativeToScVal(1n, { type: "i128" }), direct: false }) };
  assert.equal(isDirectCredit(notDirect), false);
});

test("bot: /start deep link, alert text, filters, store", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const { parseStartArg, paidText, creditFilters, makeStore } = await import("../src/bot.js");

  assert.deepEqual(parseStartArg(`/start ${vault}`), { cmd: "start", vault, raw: vault });
  assert.equal(parseStartArg("/start").vault, null);
  assert.equal(parseStartArg("/watch nope").vault, null);
  assert.equal(parseStartArg("hello"), null);

  const invoice = { amount: 500000000n, paid: 500000000n, refunded: 0n, status: "Paid", label: "Logo design" };
  const txt = paidText({ amount: 500000000n, invoice, invoiceId: 1n, direct: true, txHash: "ab", explorer: "https://x", appUrl: "https://app" });
  assert.match(txt, /You got paid 50 TUSD/);
  assert.match(txt, /Invoice #1: Logo design/);
  assert.match(txt, /Paid in full/);
  const partial = paidText({ amount: 200000000n, invoice: { ...invoice, paid: 200000000n, status: "Open" }, invoiceId: 1n, direct: false, txHash: "ab", explorer: "https://x" });
  assert.match(partial, /20 of 50 paid, 30 still due/);

  const many = Array.from({ length: 7 }, (_, i) => StrKey.encodeContract(Buffer.alloc(32, i + 10)));
  const f = creditFilters(many);
  assert.equal(f.length, 2);
  assert.equal(f[0].contractIds.length, 5);

  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ally-")), "bot.json");
  const s = makeStore(file);
  s.add(vault, 42); s.add(vault, 42); s.add(vault, 7);
  assert.deepEqual(s.chatsOf(vault), [42, 7]);
  assert.deepEqual(makeStore(file).vaultsOf(7), [vault]); // persisted
  assert.equal(s.wasSent("ev-1"), false);
  s.markSent("ev-1");
  assert.equal(makeStore(file).wasSent("ev-1"), true); // survives a restart
  s.remove(42);
  assert.deepEqual(s.chatsOf(vault), [7]);
});
