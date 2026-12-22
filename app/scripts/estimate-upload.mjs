// Prints what uploading the vault contract to mainnet would cost, without sending anything.
//   node app/scripts/estimate-upload.mjs <pilot G address>
import fs from "node:fs";
import { Networks, Operation, TransactionBuilder, rpc } from "@stellar/stellar-sdk";

const RPC = process.env.STELLAR_RPC_URL || "https://mainnet.sorobanrpc.com";
const source = process.argv[2];
if (!source) throw new Error("usage: node app/scripts/estimate-upload.mjs <G address>");
const wasm = fs.readFileSync("target/wasm32v1-none/release/ally_vault.wasm");
const server = new rpc.Server(RPC);
const account = await server.getAccount(source);
const tx = new TransactionBuilder(account, { fee: "100", networkPassphrase: Networks.PUBLIC })
  .addOperation(Operation.uploadContractWasm({ wasm }))
  .setTimeout(60)
  .build();
const sim = await server.simulateTransaction(tx);
if (rpc.Api.isSimulationError(sim)) throw new Error(sim.error);
const xlm = (Number(sim.minResourceFee) + 100) / 1e7;
const res = await fetch(`https://horizon.stellar.org/accounts/${source}`).then((r) => r.json());
const bal = Number(res.balances.find((b) => b.asset_type === "native").balance);
const spendable = bal - 1; // 1 XLM minimum balance stays locked
console.log(`Contract size: ${wasm.length} bytes`);
console.log(`Upload cost:   ~${xlm.toFixed(4)} XLM`);
console.log(`Balance:       ${bal} XLM (spendable ~${spendable.toFixed(4)})`);
console.log(xlm < spendable - 2 ? "Enough for the upload. Creating the vault costs extra, keep a few XLM spare." : `Top up about ${Math.ceil(xlm - spendable + 5)} XLM before deploying.`);
