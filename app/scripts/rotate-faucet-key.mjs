// One-time: move the testnet TUSD issuer's signing power from the key that used
// to sit in web/src/testnet.json (public) to a new key kept only as a Cloudflare
// worker secret. After this, the old public key can't sign anything.
//
//   export CLOUDFLARE_API_TOKEN=...      (same token you deploy the bot with)
//   node app/scripts/rotate-faucet-key.mjs
import { execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Horizon, Keypair, Networks, Operation, TransactionBuilder, BASE_FEE } from "@stellar/stellar-sdk";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
const sh = (cmd, opts = {}) => execSync(cmd, { cwd: root, encoding: "utf8", ...opts });

// Find the old secret in the repo's history.
let oldSecret = null;
for (const c of sh("git log --format=%H -- web/src/testnet.json").trim().split("\n")) {
  try {
    const j = JSON.parse(sh(`git show ${c}:web/src/testnet.json`));
    if (j.token?.issuerSecret) { oldSecret = j.token.issuerSecret; break; }
  } catch { /* skip */ }
}
if (!oldSecret) throw new Error("Couldn't find the old issuer secret in git history.");
const old = Keypair.fromSecret(oldSecret);
const issuer = old.publicKey();
const horizon = new Horizon.Server("https://horizon-testnet.stellar.org");
const acct = await horizon.loadAccount(issuer);
if (acct.thresholds && acct.signers.find((s) => s.key === issuer)?.weight === 0) {
  console.log("Already rotated: the old key has no signing power. Nothing to do.");
  process.exit(0);
}

const fresh = Keypair.random();
const backup = path.join(os.homedir(), ".ally-faucet-secret");
fs.writeFileSync(backup, fresh.secret() + "\n", { mode: 0o600 });
console.log(`New faucet key: ${fresh.publicKey()} (secret backed up to ${backup}, not in the repo)`);

// 1. Give the worker the new secret first. If this fails, nothing on-chain changes.
console.log("Saving FAUCET_SECRET in the Cloudflare worker…");
sh("npx wrangler secret put FAUCET_SECRET", { cwd: path.join(root, "bot-worker"), input: fresh.secret() + "\n", stdio: ["pipe", "inherit", "inherit"] });

// 2. On Stellar: add the new key as the issuer's signer and switch the old key off.
const tx = new TransactionBuilder(acct, { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
  .addOperation(Operation.setOptions({ signer: { ed25519PublicKey: fresh.publicKey(), weight: 1 } }))
  .addOperation(Operation.setOptions({ masterWeight: 0, lowThreshold: 1, medThreshold: 1, highThreshold: 1 }))
  .setTimeout(120)
  .build();
tx.sign(old);
const res = await horizon.submitTransaction(tx);
console.log(`Done. The old public key is switched off: https://stellar.expert/explorer/testnet/tx/${res.hash}`);
