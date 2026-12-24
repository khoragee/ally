import { ngn, ngnRate } from "./fx.js";
import "./style.css";
import { cfg, contractUrl, isAccount, ensureTrustline, fromUnits, short, toUnits, tokenBalance, tokenOptions, txUrl, vaultToken } from "./net.js";
import { anchorInfo, authenticate, limits, openForm, sendToAnchor, startWithdraw, waitFor } from "./anchor.js";
import { connect, forget, lastKind, walletLabel } from "./wallet.js";
import {
  cancelInvoice, createInvoice, createVault, forgetVault, listInvoices, payout, refund,
  savedVault, syncPayments, totals, useExistingVault,
  getIssuer, setIssuer, createHeldInvoice, getEscrow, heldTotal, notifyBot, releaseEscrow,
} from "./vault.js";
import { $, busy, copy, esc, statusOf, toast } from "./ui.js";
import { TELEGRAM_BOT } from "./settings.js";

let wallet = null;
let vault = null;
let token = null; // the vault's currency
let chosenToken = cfg.token.contractId;
let invoices = [];
let syncing = false;

const views = ["v-start", "v-novault", "v-dash"];
function show(id) {
  for (const v of views) $(`#${v}`).classList.toggle("hide", v !== id);
  $("#how").classList.toggle("hide", id !== "v-start");
}

const payLink = (id) => `${location.origin}/pay.html?v=${vault.id}&i=${id}`;

function log(html) {
  const ul = $("#log");
  if (ul.firstElementChild?.classList.contains("muted")) ul.innerHTML = "";
  const li = document.createElement("li");
  li.innerHTML = html;
  ul.prepend(li);
}

// ---------- connect ----------
async function start(kind, opts) {
  wallet = await connect(kind, "owner", opts);
  $("#who").textContent = `${walletLabel(wallet)} · ${short(wallet.address, 4)}`;
  $("#who").classList.remove("hide");
  $("#signout").classList.remove("hide");
  vault = savedVault(wallet.address);
  if (!vault) {
    renderCurrencyPicker();
    return show("v-novault");
  }
  await openDashboard();
}

function renderCurrencyPicker() {
  const box = $("#currency");
  const blurb = {
    TUSD: "Instant test money from a built-in faucet. Best for trying Ally.",
    USDC: "Circle's testnet USDC. Can be cashed out to a bank through Stellar's test anchor.",
  };
  box.innerHTML = tokenOptions().map((t) => `
    <label class="card" style="cursor:pointer;padding:18px">
      <input type="radio" name="tok" value="${t.contractId}" ${t.contractId === chosenToken ? "checked" : ""} style="width:auto;margin-right:8px" />
      <strong>${esc(t.code)}</strong> <span class="muted" style="font-size:13px">${esc(t.name)}</span>
      <p class="muted" style="font-size:13px;margin:8px 0 0">${esc(blurb[t.code] || "")}</p>
    </label>`).join("");
  box.onchange = (e) => { if (e.target.name === "tok") chosenToken = e.target.value; };
}

function setTokenLabels() {
  document.querySelectorAll(".tok").forEach((el) => (el.textContent = token.code));
  const bank = Boolean(token.anchor);
  $("#bank-row").classList.toggle("hide", !bank);
  $("#co-text").textContent = bank
    ? "Cash out to a bank through a Stellar anchor (on testnet: Stellar's test anchor; on mainnet: a licensed Naira partner). Or just move it to your wallet."
    : "Move money from your vault to your wallet. Choose a USDC vault to try cashing out to a bank.";
}

async function openDashboard() {
  show("v-dash");
  token = await vaultToken(vault.id);
  setTokenLabels();
  const a = $("#vault-link");
  a.textContent = short(vault.id, 6);
  a.href = contractUrl(vault.id);
  if (TELEGRAM_BOT) {
    $("#tg-card").classList.remove("hide");
    $("#tg-link").href = `https://t.me/${TELEGRAM_BOT}?start=${vault.id}`;
    issuerUi().catch((e) => console.warn("issuer", e));
  }
  await refresh();
  sync(true);
}

// ---------- invoices from Telegram (/invoice 10 Logo design) ----------
async function issuerUi() {
  const box = $("#tg-issuer");
  const want = new URLSearchParams(location.search).get("approve");
  const current = await getIssuer(vault.id);
  box.classList.remove("hide");
  if (current === undefined) {
    box.innerHTML = `Creating invoices from Telegram needs a vault made after Dec 18. Create a new vault to use <span class="mono">/invoice</span>.`;
    return;
  }
  if (want && isAccount(want) && want !== current) {
    box.innerHTML = `<strong>Allow the Ally bot to create invoices?</strong><br />Your Telegram chat asked to create invoices for this vault. The bot key <span class="mono">${short(want, 4)}</span> can only create invoices. It can never move money. You can turn it off any time.
      <div class="btn-row" style="margin-top:12px"><button id="iss-yes" class="btn small">Allow</button><button id="iss-no" class="btn ghost small">Not now</button></div>`;
    $("#iss-yes").onclick = (e) => busy(e.currentTarget, async () => {
      const r = await setIssuer(wallet, vault.id, want);
      log(`<span>Allowed Telegram to create invoices</span><a class="mono muted" href="${txUrl(r.hash)}" target="_blank" rel="noopener">tx ↗</a>`);
      history.replaceState(null, "", location.pathname);
      toast("Done. Send your /invoice command again in Telegram.");
      return issuerUi();
    });
    $("#iss-no").onclick = () => { history.replaceState(null, "", location.pathname); issuerUi(); };
    return;
  }
  if (current) {
    box.innerHTML = `✓ Telegram can create invoices: send <span class="mono">/invoice 10 Logo design</span> to the bot.<br /><br />
      <strong>Working with a client in a group?</strong> Add the bot there and send <span class="mono">/invoice@${TELEGRAM_BOT} 50 Logo design</span>. The client pays from the chat, the money is held, and everyone sees one live card.
      <div class="btn-row" style="margin-top:10px"><a class="btn small" href="https://t.me/${TELEGRAM_BOT}?startgroup=deal" target="_blank" rel="noopener">Add to a group</a><button id="iss-off" class="btn ghost small">Turn off</button></div>`;
    $("#iss-off").onclick = (e) => busy(e.currentTarget, async () => {
      const r = await setIssuer(wallet, vault.id, null);
      log(`<span>Turned off Telegram invoices</span><a class="mono muted" href="${txUrl(r.hash)}" target="_blank" rel="noopener">tx ↗</a>`);
      return issuerUi();
    });
    return;
  }
  box.innerHTML = `Tip: after turning on alerts, send <span class="mono">/invoice 10 Logo design</span> to the bot to create invoices from Telegram.`;
}

$("#new-vault").onclick = (e) => {
  e.preventDefault();
  if (!confirm("Start a new vault? Your current vault keeps its money and invoices on Stellar; you can open it again later by its address.")) return;
  forgetVault(wallet.address);
  vault = null;
  renderCurrencyPicker();
  show("v-novault");
};

// ---------- data ----------
async function refresh() {
  const [list, t, bal, held] = await Promise.all([
    listInvoices(vault.id), totals(vault.id), tokenBalance(wallet.address, token.contractId), heldTotal(vault.id),
  ]);
  invoices = list;
  // Escrow state for invoices that have money on them (null = not held).
  await Promise.all(invoices.map(async (inv) => { inv.escrow = held === undefined ? null : await getEscrow(vault.id, inv.id); }));
  $("#hold-row").classList.toggle("hide", held === undefined);
  $("#s-held").textContent = held ? `${fromUnits(held)} held in escrow` : "";
  $("#s-credited").textContent = fromUnits(t.credited);
  $("#s-balance").textContent = fromUnits(t.balance);
  $("#s-unalloc").textContent = fromUnits(t.unallocated);
  $("#s-out").textContent = fromUnits(t.sentOut);
  $("#w-balance").textContent = fromUnits(bal);
  render();
}

function render() {
  const tb = $("#rows");
  if (!invoices.length) {
    tb.innerHTML = `<tr><td colspan="6" class="empty">No invoices yet. Create your first one on the right.</td></tr>`;
    return;
  }
  tb.innerHTML = invoices.map((inv) => {
    const st = statusOf(inv);
    const esc_ = inv.escrow;
    const holding = esc_ && !esc_.released && esc_.held > 0n;
    const over = holding ? 0n : inv.paid - inv.refunded - (inv.status === "Cancelled" ? 0n : inv.amount);
    const heldTag = esc_ && !esc_.released
      ? ` <span class="status Held" title="Escrow: released by the client, or by you once the hold period ends">${holding ? `Held · until ${new Date(esc_.releaseAt * 1000).toLocaleDateString("en-GB", { day: "numeric", month: "short" })}` : "Escrow"}</span>`
      : esc_ && esc_.released ? ` <span class="status Paid">Released</span>` : "";
    const actions = [
      `<button class="btn ghost small" data-act="copy" data-id="${inv.id}">Copy link</button>`,
      `<a class="btn ghost small" href="${payLink(inv.id)}" target="_blank" rel="noopener">Open</a>`,
      inv.paid > 0n ? `<a class="btn ghost small" href="/receipt.html?v=${vault.id}&i=${inv.id}" target="_blank" rel="noopener">Receipt</a>` : "",
      over > 0n ? `<button class="btn ghost small" data-act="refund" data-id="${inv.id}">Refund ${fromUnits(over)}</button>` : "",
      holding && Date.now() / 1000 >= esc_.releaseAt ? `<button class="btn small" data-act="collect" data-id="${inv.id}">Collect</button>` : "",
      holding ? `<button class="btn ghost small" data-act="refund-held" data-id="${inv.id}">Refund client</button>` : "",
      inv.status === "Open" ? `<button class="btn ghost small" data-act="cancel" data-id="${inv.id}">Cancel</button>` : "",
    ].join(" ");
    return `<tr>
      <td class="mono">${inv.id}</td>
      <td>${esc(inv.label)}</td>
      <td class="num">${fromUnits(inv.amount)}</td>
      <td class="num">${fromUnits(inv.paid - inv.refunded)}</td>
      <td><span class="status ${st}">${st}</span>${heldTag}</td>
      <td style="white-space:nowrap">${actions}</td>
    </tr>`;
  }).join("");
}

// ---------- matching W-address payments ----------
async function sync(quiet = false) {
  if (syncing) return;
  syncing = true;
  const btn = $("#sync");
  try {
    const run = async () => {
      const r = await syncPayments(wallet, vault, token.contractId, (t) => {
        log(`<span>Matched <span class="mono">${fromUnits(t.amount)}</span> to invoice #${t.invoiceId}</span><a class="mono muted" href="${txUrl(t.txHash)}" target="_blank" rel="noopener">tx ↗</a>`);
      });
      if (r.credited.length) {
        toast(`Matched ${r.credited.length} payment${r.credited.length > 1 ? "s" : ""}`);
        await refresh();
      } else if (!quiet) toast("No new payments");
    };
    if (quiet) await run().catch((e) => console.warn("sync", e));
    else await busy(btn, run);
  } finally {
    syncing = false;
  }
}

// ---------- events ----------
$("#start-test").onclick = (e) => busy(e.currentTarget, () => start("test"));
$("#start-varial").onclick = (e) => busy(e.currentTarget, () => start("wallet"));
$("#signout").onclick = () => {
  forget("owner");
  location.reload();
};
$("#create-vault").onclick = (e) => busy(e.currentTarget, async () => {
  vault = await createVault(wallet, chosenToken);
  log(`<span>Vault created</span><a class="mono muted" href="${txUrl(vault.tx)}" target="_blank" rel="noopener">tx ↗</a>`);
  toast("Vault created");
  await openDashboard();
});
$("#use-existing").onclick = (e) => busy(e.currentTarget, async () => {
  vault = await useExistingVault(wallet, $("#existing-id").value.trim());
  await openDashboard();
});
// Naira hint while typing an amount.
$("#inv-amount").oninput = async (e) => {
  const v = e.currentTarget.value;
  const r = await ngnRate();
  $("#inv-ngn").textContent = v && r ? `${ngn(v, r)} at today's rate` : "";
};
$("#new-inv").onsubmit = (e) => {
  e.preventDefault();
  const btn = e.currentTarget.querySelector("button");
  busy(btn, async () => {
    const label = $("#inv-label").value.trim();
    const units = toUnits($("#inv-amount").value);
    if (units <= 0n) throw new Error("Amount must be more than zero.");
    const hold = $("#inv-hold").checked;
    const r = hold ? await createHeldInvoice(wallet, vault.id, units, label, 7) : await createInvoice(wallet, vault.id, units, label);
    log(`<span>Invoice #${r.id} · ${esc(label)}</span><a class="mono muted" href="${txUrl(r.hash)}" target="_blank" rel="noopener">tx ↗</a>`);
    $("#new-inv").reset();
    $("#inv-ngn").textContent = "";
    await refresh();
    copy(payLink(r.id), `Invoice #${r.id} created. Pay link copied`);
    const made = $("#inv-made");
    made.innerHTML = `<strong>Invoice #${r.id} is ready.</strong> Send this link to your client. It's the page they pay on:<br />
      <span class="mono" style="font-size:12.5px;word-break:break-all">${payLink(r.id)}</span>
      <div class="btn-row" style="margin-top:10px"><a class="btn small" href="${payLink(r.id)}" target="_blank" rel="noopener">Open pay page</a><button class="btn ghost small" type="button" id="made-copy">Copy link</button></div>
      <p class="muted" style="font-size:13px;margin:10px 0 0">Testing on your own? Open the link in an <strong>incognito window</strong> to pay as the client. That's where you get test dollars.</p>`;
    made.classList.remove("hide");
    $("#made-copy").onclick = () => copy(payLink(r.id), "Pay link copied");
  });
};
$("#cashout").onclick = (e) => busy(e.currentTarget, async () => {
  const units = toUnits($("#out-amount").value);
  await ensureTrustline(wallet, token); // the wallet must be able to hold the currency
  const r = await payout(wallet, vault.id, wallet.address, units);
  log(`<span>Cashed out <span class="mono">${fromUnits(units)}</span></span><a class="mono muted" href="${txUrl(r.hash)}" target="_blank" rel="noopener">tx ↗</a>`);
  $("#out-amount").value = "";
  toast("Sent to your wallet");
  await refresh();
});
$("#sync").onclick = () => sync(false);

// ---------- cash out to a bank (SEP-10 + SEP-24) ----------
function step(text, state = "") {
  const ol = $("#co-steps");
  ol.classList.remove("hide");
  const li = document.createElement("li");
  li.innerHTML = `${state === "done" ? "✓ " : ""}${text}`;
  if (state === "wait") li.className = "muted";
  ol.append(li);
  return li;
}
$("#cashout-bank").onclick = (e) => busy(e.currentTarget, async () => {
  const units = toUnits($("#out-amount").value);
  if (units <= 0n) throw new Error("Enter an amount to cash out.");
  const amount = fromUnits(units).replace(/,/g, "");
  $("#co-steps").innerHTML = "";

  const info = await anchorInfo(token.anchor);
  const lim = await limits(info, token.code, "withdraw");
  if (Number(amount) >= lim.max) throw new Error(`The partner allows less than ${lim.max} ${token.code} per cash-out. Try a smaller amount.`);
  if (Number(amount) < lim.min) throw new Error(`The partner's minimum cash-out is ${lim.min} ${token.code}.`);
  await ensureTrustline(wallet, token);
  const p = await payout(wallet, vault.id, wallet.address, units);
  step(`Moved ${amount} ${token.code} from your vault to your wallet <a class="mono muted" href="${txUrl(p.hash)}" target="_blank" rel="noopener">tx ↗</a>`, "done");

  const jwt = await authenticate(wallet, info);
  step(`Signed in to the cash-out partner (${esc(info.domain)})`, "done");

  const w = await startWithdraw(info, jwt, { token, account: wallet.address, amount });
  const popup = openForm(w.url);
  const formStep = step(`Fill in the partner's form (bank details, test KYC): <a href="${w.url}" target="_blank" rel="noopener">${popup ? "reopen it" : "open it here"}</a>. Waiting…`, "wait");

  const t = await waitFor(info, jwt, w.id, ["pending_user_transfer_start"]);
  formStep.className = "";
  formStep.innerHTML = "✓ Partner form completed";
  const hash = await sendToAnchor(wallet, token, t);
  step(`Sent ${t.amount_in} ${token.code} to the partner <a class="mono muted" href="${txUrl(hash)}" target="_blank" rel="noopener">tx ↗</a>`, "done");

  const payStep = step("Partner is paying out to your bank…", "wait");
  const done = await waitFor(info, jwt, w.id, ["completed", "pending_external"], {
    onStatus: (s) => (payStep.textContent = `Partner status: ${s.status.replace(/_/g, " ")}…`),
  });
  payStep.className = "";
  payStep.innerHTML = `✓ ${done.status === "completed" ? "Paid out" : "Payout sent"}: ${esc(done.amount_out || amount)}${done.more_info_url ? ` <a href="${done.more_info_url}" target="_blank" rel="noopener">details ↗</a>` : ""}`;
  log(`<span>Cashed out <span class="mono">${amount}</span> ${token.code} to bank</span><a class="mono muted" href="${txUrl(hash)}" target="_blank" rel="noopener">tx ↗</a>`);
  toast("Cash-out complete");
  $("#out-amount").value = "";
  await refresh();
});
$("#rows").onclick = (e) => {
  const b = e.target.closest("button[data-act]");
  if (!b) return;
  const inv = invoices.find((x) => String(x.id) === b.dataset.id);
  const act = b.dataset.act;
  if (act === "copy") return copy(payLink(inv.id), "Pay link copied");
  if (act === "cancel") {
    if (!confirm(`Cancel invoice #${inv.id}? Anything already paid becomes refundable.`)) return;
    return busy(b, async () => {
      const r = await cancelInvoice(wallet, vault.id, inv.id);
      notifyBot(vault.id, inv.id);
      log(`<span>Cancelled invoice #${inv.id}</span><a class="mono muted" href="${txUrl(r.hash)}" target="_blank" rel="noopener">tx ↗</a>`);
      await refresh();
    });
  }
  if (act === "refund") {
    const over = inv.paid - inv.refunded - (inv.status === "Cancelled" ? 0n : inv.amount);
    const to = prompt(`Refund ${fromUnits(over)} ${token.code} for invoice #${inv.id} to which address (G…)?`);
    if (!to) return;
    return busy(b, async () => {
      const r = await refund(wallet, vault.id, inv.id, to.trim(), over);
      notifyBot(vault.id, inv.id);
      log(`<span>Refunded <span class="mono">${fromUnits(over)}</span> on #${inv.id}</span><a class="mono muted" href="${txUrl(r.hash)}" target="_blank" rel="noopener">tx ↗</a>`);
      await refresh();
    });
  }
  if (act === "collect") {
    // The hold period ended without a release: the contract now lets anyone release it.
    return busy(b, async () => {
      const r = await releaseEscrow(wallet, vault.id, inv.id);
      notifyBot(vault.id, inv.id);
      log(`<span>Collected held money on #${inv.id}</span><a class="mono muted" href="${txUrl(r.hash)}" target="_blank" rel="noopener">tx ↗</a>`);
      toast("Unlocked. You can cash it out now.");
      await refresh();
    });
  }
  if (act === "refund-held") {
    const e = inv.escrow;
    if (!confirm(`Refund the held ${fromUnits(e.held)} ${token.code} on invoice #${inv.id} to the client (${short(e.payer, 4)})?`)) return;
    return busy(b, async () => {
      const r = await refund(wallet, vault.id, inv.id, e.payer, e.held);
      notifyBot(vault.id, inv.id);
      log(`<span>Refunded held <span class="mono">${fromUnits(e.held)}</span> on #${inv.id} to the client</span><a class="mono muted" href="${txUrl(r.hash)}" target="_blank" rel="noopener">tx ↗</a>`);
      await refresh();
    });
  }
};

// Auto-check for payments every 15s with the test wallet (no popups).
setInterval(() => {
  if (wallet?.kind === "test" && vault && !document.hidden) sync(true);
}, 15000);

// ---------- boot ----------
(async () => {
  const k = lastKind("owner");
  if (k) {
    try { await start(k, { silent: true }); return; } catch (e) { console.warn(e); forget("owner"); }
  }
  show("v-start");
  if (location.hash === "#steps") $("#steps").scrollIntoView();
  playDeal();
})();

// Landing: the example deal walks through Unpaid, Held, Released.
function playDeal() {
  const chat = $("#chat");
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) { chat.dataset.step = "1"; return; }
  let n = 0;
  setInterval(() => { if (!document.hidden) chat.dataset.step = String((n += 1) % 3); }, 3200);
}

// Exposed for debugging in the console.
window.ally = { cfg, get vault() { return vault; }, forgetVault: () => wallet && forgetVault(wallet.address) };
