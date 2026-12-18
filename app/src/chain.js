// Small helpers around Stellar RPC: build, simulate, sign, send, wait.
import {
  Address,
  BASE_FEE,
  Keypair,
  Operation,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";

export function makeServer(cfg) {
  return new rpc.Server(cfg.rpcUrl, { allowHttp: cfg.rpcUrl.startsWith("http://") });
}

export async function fund(server, cfg, publicKey) {
  if (!cfg.friendbot) throw new Error("No friendbot on this network: fund the account yourself");
  try {
    await server.requestAirdrop(publicKey, cfg.friendbot);
  } catch (e) {
    // Already funded is fine.
    if (!/already/i.test(String(e?.message || e))) throw e;
  }
}

async function build(server, cfg, sourcePublic, ops, timeout = 60) {
  const account = await server.getAccount(sourcePublic);
  const b = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: cfg.passphrase });
  for (const op of ops) b.addOperation(op);
  return b.setTimeout(timeout).build();
}

// Classic operations (trustlines, payments). Signers: array of Keypairs.
export async function submitClassic(server, cfg, source, ops, extraSigners = []) {
  const tx = await build(server, cfg, source.publicKey(), ops);
  tx.sign(source, ...extraSigners);
  return send(server, tx);
}

// One Soroban operation: simulated first so footprint and fees are right.
export async function submitSoroban(server, cfg, source, op) {
  const tx = await build(server, cfg, source.publicKey(), [op]);
  const prepared = await server.prepareTransaction(tx);
  prepared.sign(source);
  return send(server, prepared);
}

async function send(server, tx) {
  const res = await server.sendTransaction(tx);
  if (res.status === "ERROR" || res.status === "TRY_AGAIN_LATER") {
    const detail = res.errorResult ? res.errorResult.toXDR("base64") : res.status;
    throw new Error(`sendTransaction ${res.status}: ${detail}`);
  }
  const done = await server.pollTransaction(res.hash, { attempts: 30 });
  if (done.status !== "SUCCESS") {
    throw new Error(`Transaction ${res.hash} ended ${done.status}`);
  }
  return {
    hash: res.hash,
    value: done.returnValue ? scValToNative(done.returnValue) : undefined,
  };
}

export function invokeOp(contractId, fn, args = []) {
  return Operation.invokeContractFunction({ contract: contractId, function: fn, args });
}

// Call a contract function and wait for it on-chain.
export function invoke(server, cfg, signer, contractId, fn, args = []) {
  return submitSoroban(server, cfg, signer, invokeOp(contractId, fn, args));
}

// Read-only call: simulate, never submit. Any funded account works as source.
export async function view(server, cfg, sourcePublic, contractId, fn, args = []) {
  const tx = await build(server, cfg, sourcePublic, [invokeOp(contractId, fn, args)]);
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new Error(`${fn} failed: ${sim.error}`);
  return scValToNative(sim.result.retval);
}

// ScVal helpers for contract arguments.
export const sv = {
  addr: (a) => Address.fromString(a).toScVal(), // G, C, M or W
  i128: (n) => nativeToScVal(BigInt(n), { type: "i128" }),
  u64: (n) => nativeToScVal(BigInt(n), { type: "u64" }),
  u32: (n) => nativeToScVal(Number(n), { type: "u32" }),
  str: (s) => nativeToScVal(String(s), { type: "string" }),
  bytes32: (hex) => xdr.ScVal.scvBytes(Buffer.from(hex, "hex")),
};

export const kp = (secret) => Keypair.fromSecret(secret);
