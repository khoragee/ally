// Offline tests for /invoice: parsing, per-chat issuer keys, transaction building.
import test from "node:test";
import assert from "node:assert/strict";
import { Keypair, Networks, StrKey, TransactionBuilder, nativeToScVal, scValToNative, xdr } from "@stellar/stellar-base";
import { accountKey, invoiceCreatedText, issueTx, issuerKeypair, parseInvoice, seqFromEntries } from "../src/core.js";

const VAULT = StrKey.encodeContract(Buffer.alloc(32, 5));

test("parseInvoice reads amount and label", () => {
  assert.deepEqual(parseInvoice("/invoice 10 Logo design"), { units: 100000000n, label: "Logo design" });
  assert.deepEqual(parseInvoice("/invoice@useallypaybot 2.5   Tea  run"), { units: 25000000n, label: "Tea run" });
  assert.ok(parseInvoice("/invoice").error);
  assert.ok(parseInvoice("/invoice ten Logo").error);
  assert.ok(parseInvoice("/invoice 0 Logo").error);
  assert.ok(parseInvoice(`/invoice 5 ${"x".repeat(81)}`).error);
});

test("issuer keys are stable per vault and chat, and differ across chats", async () => {
  const a = await issuerKeypair("s3cret", VAULT, 42);
  const b = await issuerKeypair("s3cret", VAULT, 42);
  const c = await issuerKeypair("s3cret", VAULT, 43);
  assert.equal(a.publicKey(), b.publicKey());
  assert.notEqual(a.publicKey(), c.publicKey());
  assert.ok(StrKey.isValidEd25519PublicKey(a.publicKey()));
});

test("issueTx calls issue_invoice and applies the simulation", () => {
  const src = Keypair.random().publicKey();
  const base = { source: src, seq: "100", passphrase: Networks.TESTNET, vault: VAULT, units: 100000000n, label: "Logo" };
  const raw = issueTx(base);
  const op = raw.operations[0].func.invokeContract();
  assert.equal(op.functionName().toString(), "issue_invoice");
  assert.equal(scValToNative(op.args()[0]), src);
  assert.equal(scValToNative(op.args()[1]), 100000000n);
  assert.equal(scValToNative(op.args()[2]), "Logo");
  assert.equal(raw.sequence, "101");

  const data = new xdr.SorobanTransactionData({
    ext: new xdr.SorobanTransactionDataExt(0),
    resources: new xdr.SorobanResources({ footprint: new xdr.LedgerFootprint({ readOnly: [], readWrite: [] }), instructions: 1, diskReadBytes: 0, writeBytes: 0 }),
    resourceFee: xdr.Int64.fromString("5000"),
  });
  const sim = { minResourceFee: "5000", transactionData: data.toXDR("base64"), results: [{ auth: [], xdr: nativeToScVal(3n, { type: "u64" }).toXDR("base64") }] };
  const final = issueTx({ ...base, sim });
  assert.equal(final.sequence, "101");
  assert.ok(Number(final.fee) >= 5100);
  const round = TransactionBuilder.fromXDR(final.toXDR(), Networks.TESTNET);
  assert.equal(round.operations[0].func.invokeContract().functionName().toString(), "issue_invoice");
});

test("account helpers", () => {
  const kp = Keypair.random();
  assert.ok(accountKey(kp.publicKey()).length > 20);
  assert.equal(seqFromEntries({ entries: [] }), null);
});

test("invoice created message has the pay link", () => {
  const t = invoiceCreatedText({ id: 4n, units: 100000000n, label: "Logo", code: "TUSD", payUrl: "https://x/pay.html?v=C&i=4" });
  assert.match(t, /Invoice #4 created/);
  assert.match(t, /10 TUSD/);
  assert.match(t, /pay\.html\?v=C&i=4/);
});
