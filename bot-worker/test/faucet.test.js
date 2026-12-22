import test from "node:test";
import assert from "node:assert/strict";
import { Keypair, Networks, scValToNative } from "@stellar/stellar-base";
import { faucetTx, marketTx, parseFaucet } from "../src/core.js";

const ISSUER = Keypair.random().publicKey();

test("parseFaucet validates address and caps the amount", () => {
  const to = Keypair.random().publicKey();
  assert.deepEqual(parseFaucet({ address: to, amount: 500 }), { address: to, amount: "500" });
  assert.deepEqual(parseFaucet({ address: to }), { address: to, amount: "500" });
  assert.ok(parseFaucet({ address: "nope", amount: 5 }).error);
  assert.ok(parseFaucet({ address: to, amount: 501 }).error);
  assert.ok(parseFaucet({ address: to, amount: 0 }).error);
});

test("faucetTx pays TUSD from the issuer", () => {
  const to = Keypair.random().publicKey();
  const tx = faucetTx({ issuer: ISSUER, seq: "7", passphrase: Networks.TESTNET, code: "TUSD", to, amount: "500" });
  assert.equal(tx.source, ISSUER);
  assert.equal(tx.sequence, "8");
  const op = tx.operations[0];
  assert.equal(op.type, "payment");
  assert.equal(op.destination, to);
  assert.equal(op.asset.code, "TUSD");
  assert.equal(op.amount, "500.0000000");
});

test("marketTx sells TUSD for XLM at 5", () => {
  const tx = marketTx({ issuer: ISSUER, seq: "7", passphrase: Networks.TESTNET, code: "TUSD" });
  const op = tx.operations[0];
  assert.equal(op.type, "manageSellOffer");
  assert.equal(op.selling.code, "TUSD");
  assert.equal(op.price, "5");
});
