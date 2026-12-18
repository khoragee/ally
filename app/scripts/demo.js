// End-to-end demo on testnet. Run from the repo root with `npm run demo`
// after `stellar contract build`.
//
// 1. Creates and funds demo accounts (owner, reconciler, 3 clients).
// 2. Issues a test dollar "TUSD" (labelled test token, NOT real USDC).
// 3. Deploys the vault and creates 3 invoices.
// 4. Clients pay: exact payment to a W-address, a partial payment, a direct
//    `pay` call that overpays, and one stray transfer with no invoice id.
// 5. The reconciler credits invoices; the owner refunds the overpayment and
//    cashes out. Contract ids and tx links go to deployments/<network>.json.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Address, Asset, Keypair, Operation } from "@stellar/stellar-sdk";
import { fromUnits, loadConfig, toUnits } from "../src/config.js";
import { fund, invoke, makeServer, submitClassic, submitSoroban, sv, view } from "../src/chain.js";
import { invoiceAddress } from "../src/waddr.js";
import { normalizeInvoice, reconcileOnce } from "../src/reconciler.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..", "..");
const WASM = process.env.VAULT_WASM || path.join(root, "target", "wasm32v1-none", "release", "ally_vault.wasm");

const cfg = loadConfig();
if (cfg.network !== "testnet") {
  console.error("The demo creates throwaway accounts with friendbot, so it only runs on testnet.");
  process.exit(1);
}
const server = makeServer(cfg);
const links = [];
const step = (msg) => console.log(`\n▸ ${msg}`);
const record = (label, hash) => {
  links.push({ label, tx: hash, url: `${cfg.explorer}/tx/${hash}` });
  console.log(`  ✓ ${label}  ${cfg.explorer}/tx/${hash}`);
  return hash;
};

async function main() {
  if (!fs.existsSync(WASM)) {
    console.error(`Contract not built: ${WASM}\nRun: stellar contract build`);
    process.exit(1);
  }

  step("Creating and funding demo accounts (friendbot)");
  const who = {
    owner: Keypair.random(),      // the freelancer
    reconciler: Keypair.random(), // the server that matches payments
    issuer: Keypair.random(),     // issues the test dollar
    acme: Keypair.random(),       // client 1
    berlin: Keypair.random(),     // client 2
    toronto: Keypair.random(),    // client 3
  };
  await Promise.all(Object.values(who).map((k) => fund(server, cfg, k.publicKey())));
  for (const [name, k] of Object.entries(who)) console.log(`  ${name.padEnd(10)} ${k.publicKey()}`);

  step("Issuing test dollar TUSD and its Stellar Asset Contract");
  const tusd = new Asset("TUSD", who.issuer.publicKey());
  const holders = [who.owner, who.acme, who.berlin, who.toronto];
  record("trustlines",
    (await submitClassic(server, cfg, who.issuer,
      holders.map((h) => Operation.changeTrust({ asset: tusd, source: h.publicKey() })), holders)).hash);
  record("mint 1,000 TUSD to each client",
    (await submitClassic(server, cfg, who.issuer,
      [who.acme, who.berlin, who.toronto].map((c) =>
        Operation.payment({ destination: c.publicKey(), asset: tusd, amount: "1000" })))).hash);
  const tokenId = tusd.contractId(cfg.passphrase);
  record("deploy TUSD asset contract",
    (await submitSoroban(server, cfg, who.issuer, Operation.createStellarAssetContract({ asset: tusd }))).hash);

  step("Deploying the Ally vault");
  const up = await submitSoroban(server, cfg, who.owner, Operation.uploadContractWasm({ wasm: fs.readFileSync(WASM) }));
  record("upload vault wasm", up.hash);
  const created = await submitSoroban(server, cfg, who.owner, Operation.createCustomContract({
    address: new Address(who.owner.publicKey()),
    wasmHash: Buffer.from(up.value),
    salt: crypto.randomBytes(32),
    constructorArgs: [sv.addr(who.owner.publicKey()), sv.addr(who.reconciler.publicKey()), sv.addr(tokenId)],
  }));
  const vaultId = created.value;
  record("create vault", created.hash);
  console.log(`  vault ${vaultId}\n  token ${tokenId}`);

  step("Freelancer creates 3 invoices");
  const plan = [
    { label: "Logo design - Acme Ltd", amount: "150", client: who.acme },
    { label: "Website build - Berlin Studio", amount: "400", client: who.berlin },
    { label: "Video edit - Toronto Media", amount: "80", client: who.toronto },
  ];
  for (const p of plan) {
    const r = await invoke(server, cfg, who.owner, vaultId, "create_invoice", [sv.i128(toUnits(p.amount)), sv.str(p.label)]);
    p.id = BigInt(r.value);
    p.w = invoiceAddress(vaultId, p.id);
    record(`invoice #${p.id} ${p.label} (${p.amount})`, r.hash);
    console.log(`    pay to ${p.w}`);
  }
  const [inv1, inv2, inv3] = plan;
  const transfer = (from, to, amount) =>
    invoke(server, cfg, from, tokenId, "transfer", [sv.addr(from.publicKey()), sv.addr(to), sv.i128(toUnits(amount))]);

  step("Clients pay");
  record("Acme pays 150 to invoice #1's W-address", (await transfer(who.acme, inv1.w, "150")).hash);
  record("Berlin pays 250 of 400 to invoice #2's W-address", (await transfer(who.berlin, inv2.w, "250")).hash);
  record("Toronto pays invoice #3 directly via pay() and overpays by 20",
    (await invoke(server, cfg, who.toronto, vaultId, "pay",
      [sv.addr(who.toronto.publicKey()), sv.u64(inv3.id), sv.i128(toUnits("100"))])).hash);
  record("Berlin sends 5 to the vault's plain address (no invoice id)", (await transfer(who.berlin, vaultId, "5")).hash);

  step("Reconciler pass 1");
  const startLedger = (await server.getLatestLedger()).sequence - 200;
  const ctx = { server, cfg, reconciler: who.reconciler, vaultId, tokenId, startLedger };
  const p1 = await reconcileOnce(ctx);
  p1.credited.forEach((c) => console.log(`  matched ${fromUnits(c.amount)} to invoice #${c.invoiceId} (${c.invoice.status})`));

  step("Berlin pays the remaining 150, reconciler pass 2");
  record("Berlin pays 150 more to invoice #2", (await transfer(who.berlin, inv2.w, "150")).hash);
  await reconcileOnce(ctx);

  step("Freelancer refunds the overpayment and cashes out");
  record("refund 20 to Toronto",
    (await invoke(server, cfg, who.owner, vaultId, "refund",
      [sv.u64(inv3.id), sv.addr(who.toronto.publicKey()), sv.i128(toUnits("20"))])).hash);
  record("payout 600 to the freelancer's wallet",
    (await invoke(server, cfg, who.owner, vaultId, "payout",
      [sv.addr(who.owner.publicKey()), sv.i128(toUnits("600"))])).hash);

  step("Result");
  const rows = [];
  for (const p of plan) {
    const inv = normalizeInvoice(await view(server, cfg, who.owner.publicKey(), vaultId, "get_invoice", [sv.u64(p.id)]));
    rows.push({ id: Number(p.id), label: inv.label, due: fromUnits(inv.amount), paid: fromUnits(inv.paid),
      refunded: fromUnits(inv.refunded), status: inv.status });
  }
  console.table(rows);
  const t = await view(server, cfg, who.owner.publicKey(), vaultId, "totals", []);
  console.log(`  vault balance ${fromUnits(t.balance)} | credited ${fromUnits(t.credited)} | sent out ${fromUnits(t.sent_out)} | unallocated ${fromUnits(t.unallocated)} (the stray 5)`);

  const out = {
    network: cfg.network, createdAt: new Date().toISOString(),
    vault: { id: vaultId, url: `${cfg.explorer}/contract/${vaultId}` },
    token: { id: tokenId, asset: `TUSD:${who.issuer.publicKey()}`, note: "test token, not real USDC" },
    invoices: plan.map((p) => ({ id: Number(p.id), label: p.label, amount: p.amount, address: p.w })),
    transactions: links,
  };
  const outPath = path.join(root, "deployments", `${cfg.network}.json`);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(out, null, 2));
  console.log(`\nSaved contract ids and ${links.length} transaction links to ${path.relative(root, outPath)}`);
}

main().catch((e) => {
  console.error(`\nDemo failed: ${e.message}`);
  process.exit(1);
});
