// Pure logic for the Ally alerts worker: no network, no storage. Tested offline.
import {
  Account, BASE_FEE, Operation, StrKey, TransactionBuilder, nativeToScVal, scValToNative, xdr,
} from "@stellar/stellar-base";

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

