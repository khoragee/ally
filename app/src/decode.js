// Turns a token "transfer" event into a payment record, if it was sent to
// one of the vault's invoice addresses.
//
// SAC transfer events (CAP-67): topics = ["transfer", from, to, asset?].
// When the destination is muxed (M... or W...), the topic holds the base
// address and the value is a map { amount, to_muxed_id }; otherwise the
// value is the bare i128 amount.
import { Address, scValToNative, xdr } from "@stellar/stellar-sdk";

const asScVal = (v) => (typeof v === "string" ? xdr.ScVal.fromXDR(v, "base64") : v);

export function eventIndexOf(eventId) {
  // RPC event ids look like "<toid>-<index>"; the index is unique per tx.
  const tail = String(eventId).split("-").pop();
  const n = Number.parseInt(tail, 10);
  if (!Number.isInteger(n) || n < 0 || n > 0xffffffff) throw new Error(`Bad event id: ${eventId}`);
  return n;
}

export function decodeTransfer(ev, vaultId) {
  const topics = (ev.topic || []).map(asScVal);
  if (topics.length < 3) return null;
  if (scValToNative(topics[0]) !== "transfer") return null;
  const to = Address.fromScVal(topics[2]).toString();
  if (to !== vaultId) return null;
  const from = Address.fromScVal(topics[1]).toString();
  const value = scValToNative(asScVal(ev.value));

  let amount;
  let invoiceId = null;
  if (typeof value === "bigint") {
    amount = value;
  } else if (value && typeof value === "object" && "amount" in value) {
    amount = BigInt(value.amount);
    if (value.to_muxed_id !== undefined && value.to_muxed_id !== null) invoiceId = BigInt(value.to_muxed_id);
  } else {
    return null;
  }
  return {
    from,
    amount,
    invoiceId, // null = plain transfer with no invoice id
    txHash: ev.txHash,
    eventIndex: eventIndexOf(ev.id),
    ledger: ev.ledger,
    at: ev.ledgerClosedAt,
  };
}

// The vault's own "payment_credited" event. A direct `pay()` call moves funds
// with a plain transfer (no invoice id) and emits this event in the same
// transaction, so the reconciler uses it to tell direct payments apart from
// stray transfers.
export function isDirectCredit(ev) {
  const topics = (ev.topic || []).map(asScVal);
  if (topics.length < 1 || scValToNative(topics[0]) !== "payment_credited") return false;
  const v = scValToNative(asScVal(ev.value));
  return Boolean(v && v.direct === true);
}

export function vaultCreditFilter(vaultId) {
  return {
    type: "contract",
    contractIds: [vaultId],
    topics: [[xdr.ScVal.scvSymbol("payment_credited").toXDR("base64"), "*"]],
  };
}

// Topic filter for getEvents: transfer events whose "to" is the vault.
// SAC events carry a 4th topic (the asset); plain SEP-41 tokens have 3.
export function transferFilter(tokenId, vaultId) {
  const t = xdr.ScVal.scvSymbol("transfer").toXDR("base64");
  const v = new Address(vaultId).toScVal().toXDR("base64");
  return {
    type: "contract",
    contractIds: [tokenId],
    topics: [[t, "*", v, "*"], [t, "*", v]],
  };
}
