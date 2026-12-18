import "./style.css";
import { cfg, contractUrl, fromUnits, short, toUnits, tokenBalance, txUrl } from "./net.js";
import { connect, forget, lastKind } from "./wallet.js";
import {
  cancelInvoice, createInvoice, createVault, forgetVault, listInvoices, payout, refund,
  savedVault, syncPayments, totals, useExistingVault,
} from "./vault.js";
import { $, busy, copy, esc, statusOf, toast } from "./ui.js";
import { TELEGRAM_BOT } from "./settings.js";

let wallet = null;
let vault = null;
let invoices = [];
let syncing = false;

const views = ["v-start", "v-novault", "v-dash"];
function show(id) {
  for (const v of views) $(`#${v}`).classList.toggle("hide", v !== id);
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
async function start(kind) {
  wallet = await connect(kind, "owner");
  $("#who").textContent = `${kind === "test" ? "Test wallet" : "Varial"} · ${short(wallet.address, 4)}`;
  $("#who").classList.remove("hide");
  $("#signout").classList.remove("hide");
  vault = savedVault(wallet.address);
  if (!vault) return show("v-novault");
  await openDashboard();
}

async function openDashboard() {
  show("v-dash");
  const a = $("#vault-link");
  a.textContent = short(vault.id, 6);
  a.href = contractUrl(vault.id);
  if (TELEGRAM_BOT) {
    $("#tg-card").classList.remove("hide");
    $("#tg-link").href = `https://t.me/${TELEGRAM_BOT}?start=${vault.id}`;
  }
  await refresh();
  sync(true);
}

// ---------- data ----------
async function refresh() {
  const [list, t, bal] = await Promise.all([listInvoices(vault.id), totals(vault.id), tokenBalance(wallet.address)]);
  invoices = list;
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
    const over = inv.paid - inv.refunded - (inv.status === "Cancelled" ? 0n : inv.amount);
    const actions = [
      `<button class="btn ghost small" data-act="copy" data-id="${inv.id}">Copy link</button>`,
      `<a class="btn ghost small" href="${payLink(inv.id)}" target="_blank" rel="noopener">Open</a>`,
      over > 0n ? `<button class="btn ghost small" data-act="refund" data-id="${inv.id}">Refund ${fromUnits(over)}</button>` : "",
      inv.status === "Open" ? `<button class="btn ghost small" data-act="cancel" data-id="${inv.id}">Cancel</button>` : "",
    ].join(" ");
    return `<tr>
      <td class="mono">${inv.id}</td>
      <td>${esc(inv.label)}</td>
      <td class="num">${fromUnits(inv.amount)}</td>
      <td class="num">${fromUnits(inv.paid - inv.refunded)}</td>
      <td><span class="status ${st}">${st}</span></td>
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
      const r = await syncPayments(wallet, vault, (t) => {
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
$("#start-varial").onclick = (e) => busy(e.currentTarget, () => start("varial"));
$("#signout").onclick = () => {
  forget("owner");
  location.reload();
};
$("#create-vault").onclick = (e) => busy(e.currentTarget, async () => {
  vault = await createVault(wallet);
  log(`<span>Vault created</span><a class="mono muted" href="${txUrl(vault.tx)}" target="_blank" rel="noopener">tx ↗</a>`);
  toast("Vault created");
  await openDashboard();
});
$("#use-existing").onclick = (e) => busy(e.currentTarget, async () => {
  vault = await useExistingVault(wallet, $("#existing-id").value.trim());
  await openDashboard();
});
$("#new-inv").onsubmit = (e) => {
  e.preventDefault();
  const btn = e.currentTarget.querySelector("button");
  busy(btn, async () => {
    const label = $("#inv-label").value.trim();
    const units = toUnits($("#inv-amount").value);
    if (units <= 0n) throw new Error("Amount must be more than zero.");
    const r = await createInvoice(wallet, vault.id, units, label);
    log(`<span>Invoice #${r.id} · ${esc(label)}</span><a class="mono muted" href="${txUrl(r.hash)}" target="_blank" rel="noopener">tx ↗</a>`);
    $("#new-inv").reset();
    await refresh();
    copy(payLink(r.id), `Invoice #${r.id} created. Pay link copied`);
  });
};
$("#cashout").onclick = (e) => busy(e.currentTarget, async () => {
  const units = toUnits($("#out-amount").value);
  const r = await payout(wallet, vault.id, wallet.address, units);
  log(`<span>Cashed out <span class="mono">${fromUnits(units)}</span></span><a class="mono muted" href="${txUrl(r.hash)}" target="_blank" rel="noopener">tx ↗</a>`);
  $("#out-amount").value = "";
  toast("Sent to your wallet");
  await refresh();
});
$("#sync").onclick = () => sync(false);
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
      log(`<span>Cancelled invoice #${inv.id}</span><a class="mono muted" href="${txUrl(r.hash)}" target="_blank" rel="noopener">tx ↗</a>`);
      await refresh();
    });
  }
  if (act === "refund") {
    const over = inv.paid - inv.refunded - (inv.status === "Cancelled" ? 0n : inv.amount);
    const to = prompt(`Refund ${fromUnits(over)} TUSD for invoice #${inv.id} to which address (G…)?`);
    if (!to) return;
    return busy(b, async () => {
      const r = await refund(wallet, vault.id, inv.id, to.trim(), over);
      log(`<span>Refunded <span class="mono">${fromUnits(over)}</span> on #${inv.id}</span><a class="mono muted" href="${txUrl(r.hash)}" target="_blank" rel="noopener">tx ↗</a>`);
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
    try { await start(k); return; } catch (e) { console.warn(e); forget("owner"); }
  }
  show("v-start");
})();

// Exposed for debugging in the console.
window.ally = { cfg, get vault() { return vault; }, forgetVault: () => wallet && forgetVault(wallet.address) };
