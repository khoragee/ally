import "./style.css";
import QRCode from "qrcode";
import { contractUrl, ensureTrustline, faucet, fromUnits, invoiceAddress, server, short, toUnits, tokenBalance, txUrl, vaultToken } from "./net.js";
import { connect, lastKind, walletLabel } from "./wallet.js";
import { getEscrow, getInvoice, incomingTransfers, notifyBot, payDirect, releaseEscrow } from "./vault.js";
import { anchorInfo, authenticate, limits, openForm, startDeposit, waitFor } from "./anchor.js";
import { $, busy, copy, statusOf, toast } from "./ui.js";
import { ngn, ngnRate } from "./fx.js";
import { ensureTusdMarket, quoteXlm, swapXlmFor } from "./swap.js";

const q = new URLSearchParams(location.search);
const vaultId = q.get("v");
const id = q.get("i");
let inv = null;
let wallet = null;
let wAddr = "";
let token = null; // the invoice's currency
let escrow = null; // null = normal invoice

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
  ngnRate().then((r) => { $("#i-ngn").textContent = r && remaining() > 0n ? `· due ${ngn(fromUnits(remaining()), r)}` : ""; });
  const pct = inv.amount > 0n ? Number((net * 100n) / inv.amount) : 0;
  $("#i-bar").style.width = `${Math.min(pct, 100)}%`;
  const done = inv.status === "Paid" || inv.status === "Cancelled";
  $("#pay-options").classList.toggle("hide", done);
  $("#paid-banner").classList.toggle("hide", inv.status !== "Paid");
  if (inv.status === "Cancelled") {
    $("#i-pending").classList.remove("hide");
    $("#i-pending").textContent = "This invoice was cancelled. Don't send money to it.";
  }
  escrow = await getEscrow(vaultId, id) ?? null;
  renderEscrow();
  if (!$("#p-amount").value || $("#p-amount").dataset.auto === "1") {
    $("#p-amount").value = fromUnits(remaining()).replace(/,/g, "");
    $("#p-amount").dataset.auto = "1";
  }
}

// "Hold until approved": the payment stays locked in the freelancer's vault
// until the payer releases it (or the hold period ends).
let escrowKey = "";
function renderEscrow() {
  const box = $("#escrow-box");
  const isPayer0 = !!(wallet && escrow && escrow.payer === wallet.address);
  const key = escrow ? `${escrow.held}|${escrow.released}|${escrow.payer}|${isPayer0}` : "none";
  if (key === escrowKey) return; // don't redraw (and drop a button press) on every poll
  escrowKey = key;
  $("#paid-msg").textContent = escrow && !escrow.released && escrow.held > 0n
    ? "You've paid, but the seller doesn't have the money yet. It's locked until you release it. Do that only when you have what you paid for."
    : "You're all done. The payment is recorded on Stellar, and you can close this page.";
  if (!escrow) { box.classList.add("hide"); $("#opt2").classList.remove("hide"); return; }
  // Held invoices are paid on this page only, so the contract knows who paid.
  $("#opt2").classList.toggle("hide", !escrow.released);
  const when = escrow.releaseAt ? new Date(escrow.releaseAt * 1000).toUTCString().slice(5, 22) + " UTC" : "";
  const isPayer = wallet && escrow.payer === wallet.address;
  box.classList.remove("hide");
  if (escrow.released) {
    box.innerHTML = `<span class="label"><span class="dot"></span>Escrow · released</span><p class="muted" style="margin:8px 0 0">The payment was released to the freelancer.</p>`;
  } else if (escrow.held > 0n) {
    box.innerHTML = `<span class="label"><span class="dot warn"></span>Escrow · money held</span>
      <h3 style="margin:10px 0 6px">${isPayer ? `You paid ${fromUnits(escrow.held)} ${token?.code || ""}. It's locked, not sent yet.` : `${fromUnits(escrow.held)} ${token?.code || ""} is locked in the freelancer's vault`}</h3>
      <p class="muted" style="margin:0 0 14px">They can see it's there but can't withdraw it until ${isPayer ? "you release it" : "the client releases it"}. If that never happens, the freelancer can collect it from <span class="mono">${when}</span>. If something goes wrong, the freelancer can refund it, only to the wallet that paid.</p>
      ${isPayer ? `<button id="esc-release" class="btn">I'm happy with the work · Release payment</button>` : ""}`;
    $("#esc-release")?.addEventListener("click", (e) => {
      if (!confirm(`Release ${fromUnits(escrow.held)} ${token?.code || ""} to the seller? Only do this once you've received the work. It can't be undone.`)) return;
      busy(e.currentTarget, async () => {
      const r = await releaseEscrow(wallet, vaultId, id);
      notifyBot(vaultId, id);
      toast("Released. The freelancer has been paid.");
      $("#i-pending").classList.remove("hide");
      $("#i-pending").innerHTML = `Payment released. <a href="${txUrl(r.hash)}" target="_blank" rel="noopener">View on Stellar ↗</a>`;
      await load();
      });
    });
  } else {
    box.innerHTML = `<span class="label"><span class="dot warn"></span>Escrow · protected payment</span>
      <p class="muted" style="margin:8px 0 0">Your payment will be <strong>held</strong> in the freelancer's vault, not sent to them, until you tap <strong>Release</strong> once the work is delivered. If you never do, the freelancer can collect it ${escrow.holdDays} days after you pay. Pay with Option 1 on this page.</p>`;
  }
}

// Payments sent to the W-address that the freelancer's app hasn't recorded yet.
async function checkPending() {
  if (!inv || inv.status !== "Open") return;
  try {
    const latest = (await server.getLatestLedger()).sequence;
    const { transfers } = await incomingTransfers(vaultId, token.contractId, { startLedger: Math.max(latest - 17_000, 1) });
    const mine = transfers.filter((t) => t.invoiceId === inv.id);
    const total = mine.reduce((s, t) => s + t.amount, 0n);
    const unrecorded = total - inv.paid;
    const box = $("#i-pending");
    if (unrecorded > 0n) {
      box.classList.remove("hide");
      box.innerHTML = `Received <span class="mono">${fromUnits(unrecorded)}</span> ${token.code} on Stellar. It will show on the invoice as soon as the sender's Ally app records it.`;
    } else if (inv.status !== "Cancelled") box.classList.add("hide");
  } catch (e) {
    console.warn("pending check", e);
  }
}

async function useWallet(kind) {
  wallet = await connect(kind, "payer");
  $("#w-none").classList.add("hide");
  $("#w-on").classList.remove("hide");
  $("#w-who").textContent = `${walletLabel(wallet)} · ${short(wallet.address, 4)}`;
  renderEscrow();
  await refreshBalance();
}

let balance = 0n;
async function refreshBalance() {
  balance = await tokenBalance(wallet.address, token.contractId);
  $("#w-bal").textContent = fromUnits(balance);
  guide();
}

// Testers asked "which one do I click next?": when the wallet can't cover the
// payment yet, make "get test money" step 1 and "Pay now" step 2.
function guide() {
  const pay = $("#p-pay");
  const fau = $("#p-faucet");
  let need = remaining();
  try { need = toUnits($("#p-amount").value.replace(/,/g, "")) || need; } catch { /* keep remaining */ }
  const short = payWith === "token" && token.faucet && balance < need;
  fau.classList.toggle("hide", !short);
  if (short) {
    pay.parentNode.insertBefore(fau, pay);
    fau.className = "btn";
    pay.className = "btn secondary";
    fau.textContent = token.faucet === "issuer" ? "1 · Get 500 test dollars" : "1 · Add test USDC";
    pay.textContent = "2 · Pay now";
  } else {
    pay.parentNode.insertBefore(pay, fau);
    pay.className = "btn";
    fau.className = "btn secondary";
    pay.textContent = "Pay now";
  }
}

$("#w-test").onclick = (e) => busy(e.currentTarget, () => useWallet("test"));
$("#w-varial").onclick = (e) => busy(e.currentTarget, () => useWallet("wallet"));
$("#p-faucet").onclick = (e) => busy(e.currentTarget, () => addTestMoney()).then(() => wallet && guide());
async function addTestMoney() {
  if (token.faucet === "issuer") {
    await faucet(wallet, "500");
    toast("500 test dollars added");
    return refreshBalance();
  }
  // USDC: add money through Stellar's test anchor (SEP-10 sign-in + SEP-24 deposit).
  await ensureTrustline(wallet, token);
  const help = $("#usdc-help");
  const say = (html) => { help.classList.remove("hide"); help.innerHTML = html; };
  say("Signing in to Stellar's test anchor…");
  const info = await anchorInfo(token.anchor);
  const jwt = await authenticate(wallet, info);
  // Stay inside the partner's per-deposit limit (the test anchor allows < 20).
  const lim = await limits(info, token.code, "deposit");
  const wanted = Number($("#p-amount").value.replace(/,/g, "")) || 10;
  const cap = Number.isFinite(lim.max) ? lim.max - 0.0000001 : wanted;
  const amount = String(Math.max(Math.min(wanted, cap, 10), lim.min || 0.1));
  const d = await startDeposit(info, jwt, { token, account: wallet.address, amount });
  const popup = openForm(d.url);
  say(`Fill in the test anchor's form to "deposit" ${amount} ${token.code} (test only, no real money):
    <a href="${d.url}" target="_blank" rel="noopener">${popup ? "reopen the form" : "open the form"}</a>. Waiting…`);
  await waitFor(info, jwt, d.id, ["completed"], {
    onStatus: (t) => {
      if (t.status !== "incomplete") say(`Anchor status: ${t.status.replace(/_/g, " ")}…`);
    },
  });
  say(`${token.code} received from the anchor ✓`);
  await refreshBalance();
}
let payWith = "token";
let quote = null;
async function refreshQuote() {
  const box = $("#p-quote");
  if (payWith !== "xlm") { box.classList.add("hide"); return; }
  box.classList.remove("hide");
  box.textContent = "Finding the best price on Stellar's exchange…";
  quote = null;
  try {
    const units = toUnits($("#p-amount").value.replace(/,/g, ""));
    await ensureTusdMarket(token);
    quote = await quoteXlm(token, units);
    box.textContent = quote
      ? `≈ ${Number(quote.sendAmount).toLocaleString("en-US", { maximumFractionDigits: 4 })} XLM → ${fromUnits(units)} ${token.code}, converted by Stellar's built-in exchange (max 2% slippage)`
      : `No XLM → ${token.code} market on testnet right now. Pay in ${token.code} instead.`;
  } catch (e) {
    box.textContent = "Couldn't get a price right now.";
    console.warn(e);
  }
}
$("#p-with").onclick = (e) => {
  const b = e.target.closest("button[data-with]");
  if (!b) return;
  payWith = b.dataset.with;
  $("#p-with").querySelectorAll("button").forEach((x) => x.classList.toggle("on", x === b));
  guide();
  refreshQuote();
};
let qTimer;
$("#p-amount").oninput = (e) => {
  e.currentTarget.dataset.auto = "0";
  clearTimeout(qTimer);
  qTimer = setTimeout(refreshQuote, 500);
  if (wallet) guide();
};
$("#p-pay").onclick = (e) => busy(e.currentTarget, async () => {
  const units = toUnits($("#p-amount").value);
  if (units <= 0n) throw new Error("Enter an amount to pay.");
  if (payWith === "xlm") {
    if (!quote) await refreshQuote();
    if (!quote) throw new Error(`No XLM → ${token.code} price right now.`);
    const s = await swapXlmFor(wallet, token, units, quote);
    toast(`Swapped XLM for ${fromUnits(units)} ${token.code}. Paying…`);
    console.log("swap", txUrl(s.hash));
  }
  const r = await payDirect(wallet, vaultId, inv.id, units);
  notifyBot(vaultId, id);
  toast(`Paid ${fromUnits(units)} ${token.code}`);
  const box = $("#i-pending");
  box.classList.remove("hide");
  box.innerHTML = `Payment confirmed. <a href="${txUrl(r.hash)}" target="_blank" rel="noopener">View on Stellar ↗</a> · <a href="/receipt.html?v=${vaultId}&i=${id}" target="_blank" rel="noopener">Receipt ↗</a>`;
  $("#p-amount").dataset.auto = "1";
  await load();
  await refreshBalance();
});
$("#copy-addr").onclick = () => copy(wAddr, "Address copied");

(async () => {
  if (!vaultId && !id) {
    // No invoice in the URL: show "paste your pay link".
    $("#loading").classList.add("hide");
    $("#enter").classList.remove("hide");
    $("#enter-form").onsubmit = (e) => {
      e.preventDefault();
      try {
        const u = new URL($("#enter-link").value.trim());
        if (u.searchParams.get("v") && u.searchParams.get("i")) {
          location.href = `/pay.html?v=${encodeURIComponent(u.searchParams.get("v"))}&i=${encodeURIComponent(u.searchParams.get("i"))}`;
          return;
        }
      } catch { /* fall through */ }
      toast("That doesn't look like an Ally pay link.", true);
    };
    return;
  }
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
  token = await vaultToken(vaultId);
  document.querySelectorAll(".tok").forEach((el) => (el.textContent = token.code));
  $("#p-faucet").textContent = token.faucet === "issuer" ? "Get 500 test dollars" : `Add test ${token.code} (anchor)`;
  $("#receipt-link").href = `/receipt.html?v=${vaultId}&i=${id}`;
  escrowKey = "";
  renderEscrow();
  wAddr = invoiceAddress(vaultId, id);
  $("#w-addr").textContent = wAddr;
  $("#i-vault").textContent = short(vaultId, 6);
  $("#i-vault").href = contractUrl(vaultId);
  document.title = `Pay ${fromUnits(inv.amount)} ${token.code} · ${inv.label} · Ally`;
  await QRCode.toCanvas($("#qr"), wAddr, { margin: 1, width: 440, color: { dark: "#0c0f10", light: "#f6f8f8" } });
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

