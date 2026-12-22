// One-time testnet setup for the web app. Run from web/: npm run setup:testnet
//
// - Reads the vault deployed by `npm run demo` (deployments/testnet.json) and
//   takes its code hash, so the web app can create new vaults from the same
//   code without uploading it again.
// - Creates a fresh issuer for the test dollar "TUSD" and deploys its asset
//   contract. The issuer secret is printed once, NOT written to the repo: put it
//   in the worker with `npx wrangler secret put FAUCET_SECRET` (bot-worker/), which
//   runs the faucet. TESTNET ONLY.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  Asset, BASE_FEE, Keypair, Networks, Operation, TransactionBuilder, hash, rpc,
} from "@stellar/stellar-sdk";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..", "..");
const RPC = "https://soroban-testnet.stellar.org";
const FRIENDBOT = "https://friendbot.stellar.org";
const server = new rpc.Server(RPC);

async function main() {
  const dep = JSON.parse(fs.readFileSync(path.join(root, "deployments", "testnet.json"), "utf8"));
  const wasm = await server.getContractWasmByContractId(dep.vault.id);
  const wasmHash = Buffer.from(hash(Buffer.from(wasm))).toString("hex");
  console.log(`vault code hash ${wasmHash} (from ${dep.vault.id})`);

  const issuer = Keypair.random();
  await server.requestAirdrop(issuer.publicKey(), FRIENDBOT);
  const asset = new Asset("TUSD", issuer.publicKey());
  const acct = await server.getAccount(issuer.publicKey());
  const tx = new TransactionBuilder(acct, { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.createStellarAssetContract({ asset }))
    .setTimeout(60)
    .build();
  const prepared = await server.prepareTransaction(tx);
  prepared.sign(issuer);
  const sent = await server.sendTransaction(prepared);
  const done = await server.pollTransaction(sent.hash, { attempts: 30 });
  if (done.status !== "SUCCESS") throw new Error(`asset contract deploy ${done.status}`);
  const tokenId = asset.contractId(Networks.TESTNET);
  console.log(`test dollar TUSD:${issuer.publicKey()}\nasset contract ${tokenId}`);

  const out = {
    network: "testnet",
    rpcUrl: RPC,
    friendbot: FRIENDBOT,
    passphrase: Networks.TESTNET,
    explorer: "https://stellar.expert/explorer/testnet",
    wasmHash,
    token: {
      code: "TUSD",
      issuer: issuer.publicKey(),
      contractId: tokenId,
    },
    // The faucet runs in the Ally worker (bot-worker), which holds the issuer key as a secret.
    faucetUrl: "https://ally-bot.rgdgtl.workers.dev",
    demoVault: dep.vault.id,
    // Currencies a vault can collect. TUSD: in-app faucet. USDC: Circle's testnet
    // USDC, which Stellar's test anchor can cash out (SEP-24).
    tokens: {
      [tokenId]: { code: "TUSD", name: "Test dollars", issuer: issuer.publicKey(), faucet: "issuer", anchor: null },
      CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA: {
        code: "USDC", name: "USDC (testnet)", issuer: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
        faucet: "anchor", anchor: "testanchor.stellar.org",
      },
    },
  };
  fs.writeFileSync(path.join(here, "..", "src", "testnet.json"), JSON.stringify(out, null, 2) + "\n");
  console.log("wrote web/src/testnet.json");
  console.log(`\nFaucet: in bot-worker/, set TOKEN_ISSUER = "${issuer.publicKey()}" in wrangler.toml and run:\n  echo ${issuer.secret()} | npx wrangler secret put FAUCET_SECRET`);
}

main().catch((e) => {
  console.error(`setup failed: ${e.message}`);
  process.exit(1);
});
