// Pure logic for the Ally alerts worker: no network, no storage. Tested offline.
import { Buffer } from "node:buffer";
import {
  Account, Address, Asset, BASE_FEE, Keypair, Operation, StrKey, TransactionBuilder, nativeToScVal, scValToNative, xdr,
} from "@stellar/stellar-base";

const StellarExtra = { Address, Keypair };

export const CREDIT_TOPIC = xdr.ScVal.scvSymbol("payment_credited").toXDR("base64");
const STATUS = ["Open", "Paid", "Cancelled"];

export function fromUnits(u) {
  const n = BigInt(u);
  const neg = n < 0n;
  const a = neg ? -n : n;
  const frac = (a % 10_000_000n).toString().padStart(7, "0").replace(/0+$/, "");
  return (neg ? "-" : "") + (a / 10_000_000n).toString() + (frac ? "." + frac : "");
}

// "/start <vault>" (deep link from the dashboard) or "/watch <vault>".
export function parseCommand(text) {
  const t = String(text || "").trim();
  const m = t.match(/^\/(\w+)(?:@\w+)?(?:\s+(\S+))?/);
  if (!m) return { cmd: null };
  const cmd = m[1].toLowerCase();
  const arg = m[2] || "";
  return { cmd, vault: StrKey.isValidContract(arg) ? arg : null, arg };
}

// getEvents allows 5 filters with up to 5 contract ids each: 25 vaults per call.
export function creditFilters(vaults) {
  const out = [];
  for (let i = 0; i < vaults.length && out.length < 5; i += 5) {
    out.push({ type: "contract", contractIds: vaults.slice(i, i + 5), topics: [[CREDIT_TOPIC, "*"]] });
  }
  return out;
}

// A raw RPC event (base64 topics/value) -> { vault, invoiceId, amount, direct, txHash, id } or null.
export function decodeCredit(ev) {
  const topics = (ev.topic || []).map((t) => xdr.ScVal.fromXDR(t, "base64"));
  if (!topics.length || scValToNative(topics[0]) !== "payment_credited") return null;
  const v = scValToNative(xdr.ScVal.fromXDR(ev.value, "base64"));
  return {
    id: ev.id,
    vault: ev.contractId,
    invoiceId: BigInt(scValToNative(topics[1])),
    amount: BigInt(v.amount),
    direct: Boolean(v.direct),
    txHash: ev.txHash,
  };
}

// Unsigned transaction for simulating a read-only call (nothing is submitted).
export function readTx({ readAccount, passphrase, contract, fn, args = [] }) {
  return new TransactionBuilder(new Account(readAccount, "0"), { fee: BASE_FEE, networkPassphrase: passphrase })
    .addOperation(Operation.invokeContractFunction({ contract, function: fn, args }))
    .setTimeout(30)
    .build()
    .toXDR();
}

export const invoiceReadTx = ({ readAccount, passphrase, vault, invoiceId }) =>
  readTx({ readAccount, passphrase, contract: vault, fn: "get_invoice", args: [nativeToScVal(BigInt(invoiceId), { type: "u64" })] });

export const decodeNative = (retvalB64) => scValToNative(xdr.ScVal.fromXDR(retvalB64, "base64"));

export function decodeInvoice(retvalB64) {
  const raw = scValToNative(xdr.ScVal.fromXDR(retvalB64, "base64"));
  return {
    amount: BigInt(raw.amount),
    paid: BigInt(raw.paid),
    refunded: BigInt(raw.refunded),
    status: typeof raw.status === "number" ? STATUS[raw.status] : String(raw.status),
    label: String(raw.label),
  };
}

export function paidText({ amount, invoice, invoiceId, direct, txHash, explorer, appUrl, code = "TUSD" }) {
  const net = invoice.paid - invoice.refunded;
  const due = invoice.amount - net;
  const state =
    invoice.status === "Paid"
      ? "Paid in full ✓"
      : invoice.status === "Cancelled"
        ? "This invoice was cancelled: refund it from your dashboard."
        : `${fromUnits(net)} of ${fromUnits(invoice.amount)} paid, ${fromUnits(due > 0n ? due : 0n)} still due.`;
  return [
    `💸 You got paid ${fromUnits(amount)} ${code}`,
    `Invoice #${invoiceId}: ${invoice.label}`,
    state,
    direct ? "Paid on the pay page." : "Sent to the invoice's own address.",
    "",
    `Transaction: ${explorer}/tx/${txHash}`,
    appUrl ? `Dashboard: ${appUrl}` : null,
  ].filter((l) => l !== null).join("\n");
}

export const shortVault = (v) => `${v.slice(0, 6)}…${v.slice(-4)}`;


// ---------- creating invoices from Telegram ----------

// "/invoice 10 Logo design" -> { units: 100000000n, label: "Logo design" } or { error }.
export function parseInvoice(text) {
  const m = String(text || "").trim().match(/^\/invoice(?:@\w+)?\s+([0-9]+(?:\.[0-9]{1,7})?)\s+(.+)$/is);
  if (!m) return { error: "Send it like this:\n/invoice 10 Logo design\n(amount, then what it's for)" };
  const [w, f = ""] = m[1].split(".");
  const units = BigInt(w) * 10_000_000n + BigInt((f + "0000000").slice(0, 7));
  const label = m[2].trim().replace(/\s+/g, " ");
  if (units <= 0n) return { error: "The amount must be more than zero." };
  if (label.length > 80) return { error: "Keep the description under 80 characters." };
  return { units, label };
}

// One signing key per (vault, chat), derived from a worker secret. The vault owner
// approves it once with set_issuer; it can only create invoices, never move money.
export async function issuerKeypair(secret, vault, chat) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const seed = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`ally-issuer:${vault}:${chat}`));
  return Keypair.fromRawEd25519Seed(Buffer.from(seed));
}

export function issueArgs(issuer, units, label) {
  const { Address } = StellarExtra;
  return [new Address(issuer).toScVal(), nativeToScVal(units, { type: "i128" }), nativeToScVal(label, { type: "string" })];
}

// Build the issue_invoice call. Pass `sim` (a simulateTransaction result) to get
// the final, fee-and-footprint-complete transaction; without it, the one to simulate.
export function issueTx({ source, seq, passphrase, vault, units, label, sim }) {
  const args = issueArgs(source, units, label);
  const account = new Account(source, String(seq));
  if (!sim) {
    return new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: passphrase })
      .addOperation(Operation.invokeContractFunction({ contract: vault, function: "issue_invoice", args }))
      .setTimeout(60)
      .build();
  }
  const auth = (sim.results?.[0]?.auth || []).map((a) => xdr.SorobanAuthorizationEntry.fromXDR(a, "base64"));
  const fee = Math.ceil((Number(BASE_FEE) + Number(sim.minResourceFee)) * 1.25);
  return new TransactionBuilder(account, { fee: String(fee), networkPassphrase: passphrase })
    .setSorobanData(xdr.SorobanTransactionData.fromXDR(sim.transactionData, "base64"))
    .addOperation(Operation.invokeContractFunction({ contract: vault, function: "issue_invoice", args, auth }))
    .setTimeout(60)
    .build();
}

// Account sequence number from a getLedgerEntries result (null if the account doesn't exist).
export function accountKey(address) {
  const { Keypair } = StellarExtra;
  return xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: Keypair.fromPublicKey(address).xdrAccountId() })).toXDR("base64");
}
export function seqFromEntries(result) {
  const e = result?.entries?.[0];
  if (!e) return null;
  return xdr.LedgerEntryData.fromXDR(e.xdr, "base64").account().seqNum().toString();
}

export function invoiceCreatedText({ id, units, label, code, payUrl }) {
  return [
    `🧾 Invoice #${id} created`,
    `${label} · ${fromUnits(units)} ${code}`,
    "",
    "Send this pay link to your client:",
    payUrl,
    "",
    "I'll message you here the moment it's paid.",
  ].join("\n");
}

// ---------- testnet faucet (the TUSD issuer's signing key stays in this worker) ----------

const MAX_FAUCET = 500;

export function parseFaucet(body) {
  const address = String(body?.address || "");
  const amount = Number(body?.amount ?? MAX_FAUCET);
  if (!StrKey.isValidEd25519PublicKey(address)) return { error: "Not a Stellar account address (G…)." };
  if (!Number.isFinite(amount) || amount <= 0 || amount > MAX_FAUCET) return { error: `Amount must be 1–${MAX_FAUCET}.` };
  return { address, amount: String(Math.floor(amount * 1e7) / 1e7) };
}

// A payment of test dollars from the issuer account, signed later by the faucet key.
export function faucetTx({ issuer, seq, passphrase, code, to, amount }) {
  const asset = new Asset(code, issuer);
  return new TransactionBuilder(new Account(issuer, String(seq)), { fee: BASE_FEE, networkPassphrase: passphrase })
    .addOperation(Operation.payment({ destination: to, asset, amount }))
    .setTimeout(60)
    .build();
}

// A standing offer selling test dollars for XLM, so "Pay with XLM" always has a market.
export function marketTx({ issuer, seq, passphrase, code }) {
  return new TransactionBuilder(new Account(issuer, String(seq)), { fee: BASE_FEE, networkPassphrase: passphrase })
    .addOperation(Operation.manageSellOffer({
      selling: new Asset(code, issuer), buying: Asset.native(), amount: "1000000", price: "5",
    }))
    .setTimeout(60)
    .build();
}
