// Reconciler: watches token transfers into the vault, reads the invoice id
// from each one (to_muxed_id), and credits the invoice on-chain.
//
//   node src/reconciler.js          # one pass, then exit
//   node src/reconciler.js --watch  # keep polling every 6 seconds
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fromUnits, loadConfig } from "./config.js";
import { invoke, kp, makeServer, sv, view } from "./chain.js";
import { decodeTransfer, isDirectCredit, transferFilter, vaultCreditFilter } from "./decode.js";
import { notify, paidMessage } from "./notify.js";

const STATUS = ["Open", "Paid", "Cancelled"];
const ERRORS = {
  1: "InvalidAmount", 2: "InvoiceNotFound", 3: "InvoiceCancelled", 4: "AlreadyRecorded",
  5: "CreditExceedsReceived", 6: "RefundExceedsRefundable", 7: "InsufficientBalance", 8: "ReservedId", 9: "NotIssuer", 10: "PayOnPayPage", 11: "NotPayer", 12: "AlreadyReleased", 13: "NothingHeld", 14: "FundsHeld", 15: "InvalidHoldDays",
};

export function normalizeInvoice(raw) {
  return {
    amount: BigInt(raw.amount),
    paid: BigInt(raw.paid),
    refunded: BigInt(raw.refunded),
    status: typeof raw.status === "number" ? STATUS[raw.status] : String(raw.status),
    label: raw.label,
    createdAt: Number(raw.created_at),
  };
}

export function contractErrorName(err) {
  const m = String(err?.message || err).match(/Error\(Contract, #(\d+)\)/);
  return m ? ERRORS[Number(m[1])] || `Error#${m[1]}` : null;
}

const here = path.dirname(fileURLToPath(import.meta.url));
const statePath = (cfg) => path.join(here, "..", "data", `reconciler-${cfg.network}.json`);
const loadState = (cfg) => {
  try { return JSON.parse(fs.readFileSync(statePath(cfg), "utf8")); } catch { return {}; }
};
const saveState = (cfg, s) => {
  fs.mkdirSync(path.dirname(statePath(cfg)), { recursive: true });
  fs.writeFileSync(statePath(cfg), JSON.stringify(s, null, 2));
};

// One pass. Returns { credited: [...], unmatched: [...], skipped: n }.
export async function reconcileOnce({ server, cfg, reconciler, vaultId, tokenId, startLedger, log = console.log }) {
  const state = loadState(cfg);
  const filters = [transferFilter(tokenId, vaultId), vaultCreditFilter(vaultId)];
  let req;
  if (state.vaultId === vaultId && state.cursor) {
    req = { cursor: state.cursor, filters, limit: 100 };
  } else {
    const latest = (await server.getLatestLedger()).sequence;
    req = { startLedger: startLedger || Math.max(latest - 2000, 1), filters, limit: 100 };
  }

  const out = { credited: [], unmatched: [], skipped: 0, direct: 0 };
  for (;;) {
    const page = await server.getEvents(req);
    // Transactions where the vault credited a direct pay() call.
    const directTx = new Set(page.events.filter(isDirectCredit).map((e) => e.txHash));
    for (const ev of page.events) {
      const t = decodeTransfer(ev, vaultId);
      if (!t) continue;
      if (t.invoiceId === null && directTx.has(t.txHash)) { out.direct++; continue; }
      if (t.invoiceId === null || t.invoiceId === 0n) {
        out.unmatched.push({ ...t, reason: "no invoice id (plain transfer)" });
        continue;
      }
      const done = await view(server, cfg, reconciler.publicKey(), vaultId, "is_recorded",
        [sv.bytes32(t.txHash), sv.u32(t.eventIndex)]);
      if (done) { out.skipped++; continue; }
      try {
        await invoke(server, cfg, reconciler, vaultId, "record_payment",
          [sv.u64(t.invoiceId), sv.i128(t.amount), sv.bytes32(t.txHash), sv.u32(t.eventIndex)]);
      } catch (e) {
        const name = contractErrorName(e);
        if (name === "InvoiceNotFound") { out.unmatched.push({ ...t, reason: "unknown invoice id" }); continue; }
        if (name === "AlreadyRecorded") { out.skipped++; continue; }
        throw e;
      }
      const invoice = normalizeInvoice(
        await view(server, cfg, reconciler.publicKey(), vaultId, "get_invoice", [sv.u64(t.invoiceId)]));
      out.credited.push({ ...t, invoice });
      log(`credited ${fromUnits(t.amount)} to invoice #${t.invoiceId} (${invoice.status}) tx ${t.txHash.slice(0, 10)}…`);
      await notify(cfg, paidMessage({ invoice, credit: t, explorer: cfg.explorer }));
    }
    req = { cursor: page.cursor, filters, limit: 100 };
    saveState(cfg, { vaultId, cursor: page.cursor });
    if (page.events.length < 100) break;
  }
  for (const u of out.unmatched) {
    log(`unmatched: ${fromUnits(u.amount)} from ${u.from.slice(0, 8)}… (${u.reason}) tx ${u.txHash.slice(0, 10)}…`);
  }
  return out;
}

async function main() {
  const cfg = loadConfig();
  const missing = ["vaultId", "tokenId", "reconcilerSecret"].filter((k) => !cfg[k]);
  if (missing.length) {
    console.error("Set VAULT_CONTRACT_ID, TOKEN_CONTRACT_ID and RECONCILER_SECRET (see .env.example).");
    process.exit(1);
  }
  const server = makeServer(cfg);
  const reconciler = kp(cfg.reconcilerSecret);
  const watch = process.argv.includes("--watch");
  do {
    try {
      await reconcileOnce({ server, cfg, reconciler, vaultId: cfg.vaultId, tokenId: cfg.tokenId });
    } catch (e) {
      console.error(`reconcile pass failed: ${e.message}`);
      if (!watch) process.exit(1);
    }
    if (watch) await new Promise((r) => setTimeout(r, 6000));
  } while (watch);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main();
}
