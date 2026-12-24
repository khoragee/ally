// Vault operations used by the dashboard and the pay page.
import { Address, Operation, scValToNative, xdr } from "@stellar/stellar-sdk";
import { cfg, invoke, normInvoice, server, submitOp, sv, view } from "./net.js";

// ---------- vault list per owner (kept in this browser) ----------
const VKEY = (owner) => `ally.vault.${owner}`;
export function savedVault(owner) {
  try { return JSON.parse(localStorage.getItem(VKEY(owner)) || "null"); } catch { return null; }
}
function saveVault(owner, v) {
  try { localStorage.setItem(VKEY(owner), JSON.stringify(v)); } catch { /* private mode */ }
}
export function forgetVault(owner) {
  try { localStorage.removeItem(VKEY(owner)); } catch { /* ignore */ }
}

// Deploy a new vault from the already-uploaded code. The owner is also the
// reconciler, so the dashboard can match W-address payments itself.
export async function createVault(wallet, tokenId = cfg.token.contractId) {
  const salt = Buffer.from(crypto.getRandomValues(new Uint8Array(32)));
  const r = await submitOp(wallet, Operation.createCustomContract({
    address: new Address(wallet.address),
    wasmHash: Buffer.from(cfg.wasmHash, "hex"),
    salt,
    constructorArgs: [sv.addr(wallet.address), sv.addr(wallet.address), sv.addr(tokenId)],
  }));
  const v = { id: r.value, createdLedger: r.ledger, tx: r.hash, cursor: null };
  saveVault(wallet.address, v);
  return v;
}

export async function useExistingVault(wallet, id) {
  const owner = await view(id, "owner");
  if (owner !== wallet.address) throw new Error("This wallet is not the owner of that vault.");
  const latest = (await server.getLatestLedger()).sequence;
  const v = { id, createdLedger: Math.max(latest - 10_000, 1), tx: null, cursor: null };
  saveVault(wallet.address, v);
  return v;
}

// ---------- invoices ----------
export async function createInvoice(wallet, vaultId, amountUnits, label) {
  const r = await invoke(wallet, vaultId, "create_invoice", [sv.i128(amountUnits), sv.str(label)]);
  return { id: BigInt(r.value), hash: r.hash };
}

export async function getInvoice(vaultId, id) {
  return normInvoice(id, await view(vaultId, "get_invoice", [sv.u64(id)]));
}

export async function listInvoices(vaultId) {
  const next = BigInt(await view(vaultId, "next_id"));
  const ids = [];
  for (let i = next - 1n; i >= 1n; i--) ids.push(i);
  const rows = await Promise.all(ids.map((i) => getInvoice(vaultId, i)));
  return rows; // newest first
}

export async function totals(vaultId) {
  const t = await view(vaultId, "totals");
  return {
    balance: BigInt(t.balance),
    credited: BigInt(t.credited),
    sentOut: BigInt(t.sent_out),
    unallocated: BigInt(t.unallocated),
  };
}

// The one extra key (the Ally Telegram bot) allowed to create invoices.
// Returns undefined for vaults deployed before this feature existed.
export async function getIssuer(vaultId) {
  try { return (await view(vaultId, "issuer")) ?? null; } catch { return undefined; }
}
export const setIssuer = (wallet, vaultId, addr) =>
  invoke(wallet, vaultId, "set_issuer", [addr ? sv.addr(addr) : xdr.ScVal.scvVoid()]);

// ---------- escrow ("hold until approved") ----------
export async function createHeldInvoice(wallet, vaultId, amountUnits, label, days = 7) {
  const r = await invoke(wallet, vaultId, "create_held_invoice", [sv.i128(amountUnits), sv.str(label), sv.u32(days)]);
  return { id: BigInt(r.value), hash: r.hash };
}
// null = not a held invoice; undefined = vault made before escrow existed.
export async function getEscrow(vaultId, id) {
  try {
    const e = await view(vaultId, "escrow", [sv.u64(id)]);
    if (!e) return null;
    return {
      payer: e.payer ?? null,
      holdDays: Number(e.hold_days),
      releaseAt: Number(e.release_at),
      held: BigInt(e.held),
      released: e.released === true,
    };
  } catch { return undefined; }
}
export async function heldTotal(vaultId) {
  try { return BigInt(await view(vaultId, "held")); } catch { return undefined; }
}
// Ask the Telegram bot to look at an invoice again, so a group's deal card updates
// right away. It only names the invoice: the bot reads the state from the contract.
export function notifyBot(vaultId, id) {
  if (!cfg.faucetUrl) return;
  fetch(`${cfg.faucetUrl}/notify`, { method: "POST", keepalive: true, body: JSON.stringify({ vault: vaultId, invoice: String(id) }) })
    .catch((e) => console.warn("notify", e));
}
export const releaseEscrow = (wallet, vaultId, id) => invoke(wallet, vaultId, "release", [sv.u64(id)]);

export const cancelInvoice = (wallet, vaultId, id) => invoke(wallet, vaultId, "cancel_invoice", [sv.u64(id)]);
export const refund = (wallet, vaultId, id, to, units) =>
  invoke(wallet, vaultId, "refund", [sv.u64(id), sv.addr(to), sv.i128(units)]);
export const payout = (wallet, vaultId, to, units) =>
  invoke(wallet, vaultId, "payout", [sv.addr(to), sv.i128(units)]);
export const payDirect = (wallet, vaultId, id, units) =>
  invoke(wallet, vaultId, "pay", [sv.addr(wallet.address), sv.u64(id), sv.i128(units)]);
export const sendToAddress = (wallet, tokenId, to, units) =>
  invoke(wallet, tokenId, "transfer", [sv.addr(wallet.address), sv.addr(to), sv.i128(units)]);

// ---------- matching W-address payments (same logic as app/src/reconciler.js) ----------
const sym = (s) => xdr.ScVal.scvSymbol(s).toXDR("base64");
const asScVal = (v) => (typeof v === "string" ? xdr.ScVal.fromXDR(v, "base64") : v);

function filters(vaultId, tokenId) {
  const v = new Address(vaultId).toScVal().toXDR("base64");
  return [
    { type: "contract", contractIds: [tokenId], topics: [[sym("transfer"), "*", v, "*"], [sym("transfer"), "*", v]] },
    { type: "contract", contractIds: [vaultId], topics: [[sym("payment_credited"), "*"]] },
  ];
}

// Transfers into the vault since `startLedger`, each with its invoice id (or null).
export async function incomingTransfers(vaultId, tokenId, { startLedger, cursor } = {}) {
  const out = [];
  const direct = new Set();
  const f = filters(vaultId, tokenId);
  let req = cursor ? { cursor, filters: f, limit: 100 } : { startLedger, filters: f, limit: 100 };
  let last = cursor || null;
  for (;;) {
    const page = await server.getEvents(req);
    for (const ev of page.events) {
      const topics = ev.topic.map(asScVal);
      const name = scValToNative(topics[0]);
      const value = scValToNative(asScVal(ev.value));
      if (name === "payment_credited") {
        if (value?.direct === true) direct.add(ev.txHash);
        continue;
      }
      if (name !== "transfer" || topics.length < 3) continue;
      if (Address.fromScVal(topics[2]).toString() !== vaultId) continue;
      let amount;
      let invoiceId = null;
      if (typeof value === "bigint") amount = value;
      else if (value && typeof value === "object" && "amount" in value) {
        amount = BigInt(value.amount);
        if (value.to_muxed_id !== undefined && value.to_muxed_id !== null) invoiceId = BigInt(value.to_muxed_id);
      } else continue;
      out.push({
        from: Address.fromScVal(topics[1]).toString(),
        amount,
        invoiceId,
        txHash: ev.txHash,
        eventIndex: Number(String(ev.id).split("-").pop()),
        at: ev.ledgerClosedAt,
      });
    }
    last = page.cursor;
    if (page.events.length < 100) break;
    req = { cursor: page.cursor, filters: f, limit: 100 };
  }
  for (const t of out) t.direct = t.invoiceId === null && direct.has(t.txHash);
  return { transfers: out, cursor: last };
}

// Credit every unrecorded W-address transfer. Owner wallet must be the reconciler.
export async function syncPayments(wallet, vault, tokenId, onCredit = () => {}) {
  const latest = (await server.getLatestLedger()).sequence;
  // Testnet RPC keeps about 7 days of events (~120k ledgers).
  const startLedger = Math.max(vault.createdLedger, latest - 110_000, 1);
  const { transfers } = await incomingTransfers(vault.id, tokenId, { startLedger });
  const credited = [];
  const stray = [];
  for (const t of transfers) {
    if (t.direct) continue;
    if (t.invoiceId === null || t.invoiceId === 0n) { stray.push(t); continue; }
    const done = await view(vault.id, "is_recorded", [sv.bytes32(t.txHash), sv.u32(t.eventIndex)]);
    if (done) continue;
    try {
      await invoke(wallet, vault.id, "record_payment",
        [sv.u64(t.invoiceId), sv.i128(t.amount), sv.bytes32(t.txHash), sv.u32(t.eventIndex)]);
      credited.push(t);
      onCredit(t);
    } catch (e) {
      if (/#2\)/.test(String(e.message))) stray.push({ ...t, unknownInvoice: true });
      else throw e;
    }
  }
  return { credited, stray };
}
