import "./style.css";
import { scValToNative, xdr } from "@stellar/stellar-sdk";
import { contractUrl, fromUnits, server, short, sv, txUrl, vaultToken } from "./net.js";
import { getInvoice } from "./vault.js";
import { ngn, ngnRate } from "./fx.js";
import { $, statusOf } from "./ui.js";

const q = new URLSearchParams(location.search);
const vaultId = q.get("v");
const id = q.get("i");
$("#print").onclick = () => window.print();

// payment_credited events for this invoice (RPC keeps about 7 days of events).
async function payments(createdAt) {
  // Start just before the invoice was created (~5 s per ledger): the RPC scans a
  // limited range per request, so a tight start finds the events in one page.
  const latest = (await server.getLatestLedger()).sequence;
  const ago = Math.max(0, Math.floor(Date.now() / 1000) - Number(createdAt));
  const startLedger = Math.max(latest - Math.ceil(ago / 5) - 500, latest - 110_000, 1);
  const topic = [xdr.ScVal.scvSymbol("payment_credited").toXDR("base64"), sv.u64(id).toXDR("base64")];
  const filters = [{ type: "contract", contractIds: [vaultId], topics: [topic] }];
  const out = [];
  let req = { startLedger, filters, limit: 100 };
  for (let i = 0; i < 30; i++) {
    const r = await server.getEvents(req);
    for (const ev of r.events) {
      const v = scValToNative(typeof ev.value === "string" ? xdr.ScVal.fromXDR(ev.value, "base64") : ev.value);
      out.push({ amount: BigInt(v.amount), direct: v.direct === true, tx: ev.txHash, at: ev.ledgerClosedAt });
    }
    if (!r.cursor || r.cursor === req.cursor) break;
    if (out.length && r.events.length < 100) break; // found them all
    req = { cursor: r.cursor, filters, limit: 100 };
  }
  return out;
}

(async () => {
  if (!vaultId || !/^\d+$/.test(id || "")) {
    $("#loading").classList.add("hide");
    return $("#notfound").classList.remove("hide");
  }
  let inv, token;
  try {
    [inv, token] = await Promise.all([getInvoice(vaultId, id), vaultToken(vaultId)]);
  } catch {
    $("#loading").classList.add("hide");
    return $("#notfound").classList.remove("hide");
  }
  const st = statusOf(inv);
  const net = inv.paid - inv.refunded;
  document.querySelectorAll(".tok").forEach((el) => (el.textContent = token.code));
  $("#r-id").textContent = `#${inv.id}`;
  $("#r-label").textContent = inv.label;
  $("#r-status").textContent = st;
  $("#r-status").className = `status ${st}`;
  $("#r-paid").textContent = fromUnits(net);
  $("#r-amount").textContent = fromUnits(inv.amount);
  $("#r-refunded").textContent = `${fromUnits(inv.refunded)} ${token.code}`;
  $("#r-vault").textContent = short(vaultId, 8);
  $("#r-vault").href = contractUrl(vaultId);
  $("#r-now").textContent = new Date().toISOString().slice(0, 16).replace("T", " ") + " UTC";
  document.title = `Receipt · Invoice #${inv.id} · ${inv.label} · Ally`;
  $("#loading").classList.add("hide");
  $("#rc").classList.remove("hide");
  ngnRate().then((r) => { if (r) $("#r-ngn").textContent = `${ngn(fromUnits(net), r)} at today's rate`; });
  try {
    const list = await payments(inv.createdAt);
    $("#r-pays").innerHTML = list.length
      ? list.map((p) => `<li><span><span class="mono">${fromUnits(p.amount)}</span> ${token.code} · ${new Date(p.at).toUTCString().slice(5, 22)} UTC</span><a class="mono muted" href="${txUrl(p.tx)}" target="_blank" rel="noopener">tx ↗</a></li>`).join("")
      : `<li class="muted">No payment details in the last 7 days of network history. The totals above come from the contract.</li>`;
  } catch {
    $("#r-pays").innerHTML = `<li class="muted">Couldn't load payment details right now.</li>`;
  }
})();
