import "./style.css";
import QRCode from "qrcode";
import { contractUrl, faucet, fromUnits, invoiceAddress, server, short, toUnits, tokenBalance, txUrl } from "./net.js";
import { connect, lastKind } from "./wallet.js";
import { getInvoice, incomingTransfers, payDirect } from "./vault.js";
import { $, busy, copy, statusOf, toast } from "./ui.js";

const q = new URLSearchParams(location.search);
const vaultId = q.get("v");
const id = q.get("i");
let inv = null;
let wallet = null;
let wAddr = "";

function remaining() {
  const r = inv.amount - (inv.paid - inv.refunded);
  return r > 0n ? r : 0n;
}

async function load() {
  inv = await getInvoice(vaultId, id);
  const st = statusOf(inv);
  const net = inv.paid - inv.refunded;
  $("#i-id").textContent = `#${inv.id}`;
  $("#i-label").textContent = inv.label;
  $("#i-status").textContent = st;
  $("#i-status").className = `status ${st}`;
  $("#i-due").textContent = fromUnits(remaining());
  $("#i-paid").textContent = fromUnits(net);
  $("#i-amount").textContent = fromUnits(inv.amount);
  const pct = inv.amount > 0n ? Number((net * 100n) / inv.amount) : 0;
  $("#i-bar").style.width = `${Math.min(pct, 100)}%`;
  const done = inv.status === "Paid" || inv.status === "Cancelled";
  $("#pay-options").classList.toggle("hide", done);
  $("#paid-banner").classList.toggle("hide", inv.status !== "Paid");
  if (inv.status === "Cancelled") {
    $("#i-pending").classList.remove("hide");
    $("#i-pending").textContent = "This invoice was cancelled. Don't send money to it.";
  }
  if (!$("#p-amount").value || $("#p-amount").dataset.auto === "1") {
    $("#p-amount").value = fromUnits(remaining()).replace(/,/g, "");
    $("#p-amount").dataset.auto = "1";
  }
}

// Payments sent to the W-address that the freelancer's app hasn't recorded yet.
async function checkPending() {
  if (!inv || inv.status !== "Open") return;
  try {
    const latest = (await server.getLatestLedger()).sequence;
    const { transfers } = await incomingTransfers(vaultId, { startLedger: Math.max(latest - 17_000, 1) });
    const mine = transfers.filter((t) => t.invoiceId === inv.id);
    const total = mine.reduce((s, t) => s + t.amount, 0n);
    const unrecorded = total - inv.paid;
    const box = $("#i-pending");
    if (unrecorded > 0n) {
      box.classList.remove("hide");
      box.innerHTML = `Received <span class="mono">${fromUnits(unrecorded)}</span> TUSD on Stellar. It will show on the invoice as soon as the sender's Ally app records it.`;
    } else if (inv.status !== "Cancelled") box.classList.add("hide");
  } catch (e) {
    console.warn("pending check", e);
  }
}

async function useWallet(kind) {
  wallet = await connect(kind, "payer");
  $("#w-none").classList.add("hide");
  $("#w-on").classList.remove("hide");
  $("#w-who").textContent = `${kind === "test" ? "Test wallet" : "Varial"} · ${short(wallet.address, 4)}`;
  await refreshBalance();
}

async function refreshBalance() {
  const b = await tokenBalance(wallet.address);
  $("#w-bal").textContent = fromUnits(b);
  $("#p-faucet").classList.toggle("hide", b >= toUnits("100"));
}

$("#w-test").onclick = (e) => busy(e.currentTarget, () => useWallet("test"));
$("#w-varial").onclick = (e) => busy(e.currentTarget, () => useWallet("varial"));
$("#p-faucet").onclick = (e) => busy(e.currentTarget, async () => {
  await faucet(wallet, "500");
  toast("500 test dollars added");
  await refreshBalance();
});
$("#p-amount").oninput = (e) => (e.currentTarget.dataset.auto = "0");
$("#p-pay").onclick = (e) => busy(e.currentTarget, async () => {
  const units = toUnits($("#p-amount").value);
  if (units <= 0n) throw new Error("Enter an amount to pay.");
  const r = await payDirect(wallet, vaultId, inv.id, units);
  toast(`Paid ${fromUnits(units)} TUSD`);
  const box = $("#i-pending");
  box.classList.remove("hide");
  box.innerHTML = `Payment confirmed. <a href="${txUrl(r.hash)}" target="_blank" rel="noopener">View on Stellar ↗</a>`;
  $("#p-amount").dataset.auto = "1";
  await load();
  await refreshBalance();
});
$("#copy-addr").onclick = () => copy(wAddr, "Address copied");

(async () => {
  if (!vaultId || !id || !/^\d+$/.test(id)) {
    $("#loading").classList.add("hide");
    return $("#notfound").classList.remove("hide");
  }
  try {
    await load();
  } catch (e) {
    console.warn(e);
    $("#loading").classList.add("hide");
    return $("#notfound").classList.remove("hide");
  }
  wAddr = invoiceAddress(vaultId, id);
  $("#w-addr").textContent = wAddr;
  $("#i-vault").textContent = short(vaultId, 6);
  $("#i-vault").href = contractUrl(vaultId);
  document.title = `Pay ${fromUnits(inv.amount)} TUSD · ${inv.label} · Ally`;
  await QRCode.toCanvas($("#qr"), wAddr, { margin: 1, width: 440, color: { dark: "#13271c", light: "#ffffff" } });
  $("#loading").classList.add("hide");
  $("#inv").classList.remove("hide");
  checkPending();
  const k = lastKind("payer");
  if (k === "test") useWallet("test").catch(() => {});
  setInterval(async () => {
    if (document.hidden) return;
    try { await load(); await checkPending(); } catch { /* keep polling */ }
  }, 6000);
})();

