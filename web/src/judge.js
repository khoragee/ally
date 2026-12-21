// Judge mode: one click runs a whole Ally invoice on testnet, then tries to cheat.
import "./style.css";
import { Keypair, TransactionBuilder } from "@stellar/stellar-sdk";
import {
  cfg, contractUrl, ensureFunded, ensureTrustline, faucet, friendlyError, fromUnits, invoke, invoiceAddress, short, sv, toUnits, txUrl,
} from "./net.js";
import {
  cancelInvoice, createHeldInvoice, createInvoice, createVault, getInvoice, payDirect, payout, releaseEscrow, sendToAddress,
  setIssuer, syncPayments, heldTotal,
} from "./vault.js";
import { $, statusOf, toast } from "./ui.js";

const TUSD = cfg.token.contractId;

// In-memory test wallet: never saved, gone when the tab closes.
function memWallet() {
  const kp = Keypair.random();
  return {
    kind: "test",
    address: kp.publicKey(),
    async sign(x) {
      const tx = TransactionBuilder.fromXDR(x, cfg.passphrase);
      tx.sign(kp);
      return tx.toXDR();
    },
  };
}

function row(list, text) {
  const li = document.createElement("li");
  li.innerHTML = `<span class="j-ic"><span class="spin"></span></span><span class="j-tx">${text}</span><span class="j-link"></span>`;
  $(list).appendChild(li);
  li.scrollIntoView({ block: "nearest", behavior: "smooth" });
  return {
    ok(extra = "", hash) {
      li.classList.add("ok");
      li.querySelector(".j-ic").textContent = "✓";
      if (extra) li.querySelector(".j-tx").innerHTML += ` <span class="muted">${extra}</span>`;
      if (hash) li.querySelector(".j-link").innerHTML = `<a class="mono muted" href="${txUrl(hash)}" target="_blank" rel="noopener">tx ↗</a>`;
    },
    refused(why) {
      li.classList.add("refused");
      li.querySelector(".j-ic").textContent = "⛔";
      li.querySelector(".j-tx").innerHTML += `<br /><span class="mono j-why">Refused: ${why}</span>`;
    },
    fail(e) {
      li.classList.add("fail");
      li.querySelector(".j-ic").textContent = "✕";
      li.querySelector(".j-tx").innerHTML += `<br /><span class="mono j-why">${friendlyError(e)}</span>`;
    },
  };
}

// A step that must succeed.
async function step(list, text, fn) {
  const r = row(list, text);
  try {
    const out = await fn();
    r.ok(out?.note || "", out?.hash);
    return out;
  } catch (e) {
    r.fail(e);
    throw e;
  }
}

// A cheat attempt that must be refused (simulation fails, nothing is submitted).
async function cheat(text, fn, list = "#cheat") {
  const r = row(list, text);
  try {
    await fn();
    r.fail(new Error("Unexpectedly allowed"));
    return false;
  } catch (e) {
    const msg = String(e?.message || e);
    const why = /Error\(Auth|require_auth|not authorized|InvalidAction/i.test(msg)
      ? "this key isn't authorized to do that"
      : friendlyError(e);
    r.refused(why);
    return true;
  }
}

$("#run").onclick = async (e) => {
  const btn = e.currentTarget;
  btn.disabled = true;
  btn.textContent = "Running…";
  $("#flow").innerHTML = "";
  $("#cheat").innerHTML = "";
  $("#escrow").innerHTML = "";
  $("#done").classList.add("hide");
  const t0 = Date.now();
  const tick = setInterval(() => ($("#timer").textContent = `${Math.round((Date.now() - t0) / 1000)} s`), 500);
  const freelancer = memWallet();
  const client = memWallet();
  const stranger = memWallet();
  const bot = memWallet();
  try {
    await step("#flow", "Create three fresh test wallets: a freelancer, a client and a stranger", async () => {
      for (const w of [freelancer, client, stranger, bot]) await ensureFunded(w.address);
      return { note: `(${short(freelancer.address, 4)}, ${short(client.address, 4)}, ${short(stranger.address, 4)})` };
    });
    const vault = await step("#flow", "The freelancer creates their own vault contract (holds TUSD)", async () => {
      const v = await createVault(freelancer, TUSD);
      return { ...v, hash: v.tx, note: short(v.id, 6) };
    });
    const inv = await step("#flow", "They create invoice #1: “Logo design”, 10 TUSD", async () => {
      return await createInvoice(freelancer, vault.id, toUnits("10"), "Logo design");
    });
    const w = invoiceAddress(vault.id, inv.id);
    await step("#flow", "The client gets 500 test dollars", async () => ({ hash: (await faucet(client, "500")).hash }));
    const t1 = await step("#flow", `The client sends 4 TUSD straight to invoice #1's own address <span class="mono">${short(w, 6)}</span>, like any wallet would`, async () => {
      return await sendToAddress(client, TUSD, w, toUnits("4"));
    });
    const sync = await step("#flow", "Ally reads the transfer on Stellar and matches it to invoice #1 (no memo needed)", async () => {
      const s = await syncPayments(freelancer, vault, TUSD);
      const i = await getInvoice(vault.id, inv.id);
      return { ...s, note: `→ ${fromUnits(i.paid)} of 10 paid · ${statusOf(i)}` };
    });
    await step("#flow", "The client pays the remaining 6 TUSD in one tap on the pay page", async () => {
      const r = await payDirect(client, vault.id, inv.id, toUnits("6"));
      const i = await getInvoice(vault.id, inv.id);
      return { hash: r.hash, note: `→ ${fromUnits(i.paid)} of 10 paid · ${statusOf(i)}` };
    });

    // ---------- part 2: cheating ----------
    const credited = sync.credited[0] || { txHash: t1.hash, eventIndex: 0 };
    await cheat("Record the client's 4 TUSD payment a second time, to count it twice", () =>
      invoke(freelancer, vault.id, "record_payment",
        [sv.u64(inv.id), sv.i128(toUnits("4")), sv.bytes32(credited.txHash), sv.u32(credited.eventIndex)]));
    await cheat("Mark 1,000 TUSD as paid with a made-up transaction (the vault never received it)", () =>
      invoke(freelancer, vault.id, "record_payment",
        [sv.u64(inv.id), sv.i128(toUnits("1000")), sv.bytes32("ab".repeat(32)), sv.u32(0)]));
    await cheat("A stranger tries to record payments on the freelancer's vault", () =>
      invoke(stranger, vault.id, "record_payment",
        [sv.u64(inv.id), sv.i128(toUnits("1")), sv.bytes32("cd".repeat(32)), sv.u32(0)]));
    await cheat("A stranger tries to withdraw the vault's 10 TUSD to themselves", () =>
      payout(stranger, vault.id, stranger.address, toUnits("10")));
    const inv2 = await step("#cheat", "Setup: the freelancer creates invoice #2 and cancels it", async () => {
      const r = await createInvoice(freelancer, vault.id, toUnits("5"), "Cancelled job");
      const c = await cancelInvoice(freelancer, vault.id, r.id);
      return { id: r.id, hash: c.hash };
    });
    await cheat("The client tries to pay the cancelled invoice #2", () =>
      payDirect(client, vault.id, inv2.id, toUnits("5")));
    await step("#cheat", "Setup: the freelancer allows the Telegram bot's key to create invoices", async () =>
      ({ hash: (await setIssuer(freelancer, vault.id, bot.address)).hash }));
    await cheat("The Telegram bot's key tries to move the vault's money", () =>
      payout(bot, vault.id, bot.address, toUnits("10")));

    // ---------- part 3: escrow ----------
    const inv3 = await step("#escrow", "The freelancer creates invoice #3 with “Hold until the client approves”: 20 TUSD", async () =>
      createHeldInvoice(freelancer, vault.id, toUnits("20"), "Website (escrow)", 7));
    await step("#escrow", "The client pays 20 TUSD. It's locked in the vault, not the freelancer's", async () => {
      const r = await payDirect(client, vault.id, inv3.id, toUnits("20"));
      return { hash: r.hash, note: `→ ${fromUnits(await heldTotal(vault.id))} held` };
    });
    await cheat("The freelancer tries to cash out everything (30 TUSD), including the held 20", () =>
      payout(freelancer, vault.id, freelancer.address, toUnits("30")), "#escrow");
    await cheat("A stranger tries to release the held money early", () =>
      releaseEscrow(stranger, vault.id, inv3.id), "#escrow");
    await step("#escrow", "The work is delivered: the client taps Release", async () => ({
      hash: (await releaseEscrow(client, vault.id, inv3.id)).hash,
    }));
    await step("#escrow", "Now the freelancer can cash out all 30 TUSD", async () => {
      await ensureTrustline(freelancer, cfg.token);
      return { hash: (await payout(freelancer, vault.id, freelancer.address, toUnits("30"))).hash };
    });

    clearInterval(tick);
    const secs = Math.round((Date.now() - t0) / 1000);
    $("#timer").textContent = `done in ${secs} s`;
    $("#done-links").innerHTML = `
      <a href="${contractUrl(vault.id)}" target="_blank" rel="noopener">The vault on Stellar Expert ↗</a> ·
      <a href="/pay.html?v=${vault.id}&i=${inv.id}" target="_blank" rel="noopener">Invoice #1's pay page ↗</a> ·
      <a href="/receipt.html?v=${vault.id}&i=${inv.id}" target="_blank" rel="noopener">Its receipt ↗</a>`;
    $("#done").classList.remove("hide");
    $("#done").scrollIntoView({ behavior: "smooth" });
  } catch (err) {
    clearInterval(tick);
    console.error(err);
    toast("A step failed (testnet can be slow). Run it again.", true);
  } finally {
    btn.disabled = false;
    btn.textContent = "Run it again";
  }
};
