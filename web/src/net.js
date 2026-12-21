// Browser-side Stellar helpers: config, units, W-addresses, reads, writes.
import "./polyfill.js";
import {
  Account,
  Address,
  Asset,
  BASE_FEE,
  Keypair,
  Operation,
  StrKey,
  TransactionBuilder,
  encodeMuxedContractAddress,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import cfg from "./testnet.json";

export { cfg };
export const server = new rpc.Server(cfg.rpcUrl);

// The public testnet RPC sometimes answers "Account not found" for an account that
// exists (a lagging node). Retry twice before believing it.
const rawGetAccount = server.getAccount.bind(server);
server.getAccount = async (address) => {
  for (let i = 0; ; i++) {
    try {
      return await rawGetAccount(address);
    } catch (e) {
      if (i >= 2 || !/not found/i.test(String(e?.message))) throw e;
      await new Promise((r) => setTimeout(r, 1200));
    }
  }
};

// ---------- units: 7 decimals ----------
export function toUnits(amount) {
  const s = String(amount).trim();
  if (!/^\d+(\.\d{1,7})?$/.test(s)) throw new Error(`Not a valid amount: "${amount}"`);
  const [w, f = ""] = s.split(".");
  return BigInt(w) * 10_000_000n + BigInt((f + "0000000").slice(0, 7));
}
export function fromUnits(u) {
  const n = BigInt(u);
  const neg = n < 0n;
  const a = neg ? -n : n;
  const frac = (a % 10_000_000n).toString().padStart(7, "0").replace(/0+$/, "");
  return (neg ? "-" : "") + (a / 10_000_000n).toLocaleString("en-US") + (frac ? "." + frac : "");
}

// ---------- addresses ----------
export const invoiceAddress = (vaultId, id) => encodeMuxedContractAddress(vaultId, BigInt(id).toString());
export const short = (a, n = 6) => (a ? `${a.slice(0, n)}…${a.slice(-4)}` : "");
export const txUrl = (h) => `${cfg.explorer}/tx/${h}`;
export const contractUrl = (c) => `${cfg.explorer}/contract/${c}`;
export const isAccount = (a) => StrKey.isValidEd25519PublicKey(a);

// ---------- contract arguments ----------
export const sv = {
  addr: (a) => Address.fromString(a).toScVal(),
  i128: (n) => nativeToScVal(BigInt(n), { type: "i128" }),
  u64: (n) => nativeToScVal(BigInt(n), { type: "u64" }),
  u32: (n) => nativeToScVal(Number(n), { type: "u32" }),
  str: (s) => nativeToScVal(String(s), { type: "string" }),
  bytes32: (hex) => xdr.ScVal.scvBytes(Buffer.from(hex, "hex")),
};

// ---------- contract errors ----------
const ERRORS = {
  1: "Amount must be more than zero.",
  2: "That invoice doesn't exist.",
  3: "This invoice was cancelled.",
  4: "That payment was already recorded.",
  5: "Can't credit more than the vault received.",
  6: "That's more than can be refunded.",
  7: "Not enough funds in the vault.",
  8: "Invoice id 0 is reserved.",
  9: "That key isn't allowed to create invoices on this vault.",
  10: "This invoice is held in escrow, so it can only be paid on its pay page.",
  11: "Only the wallet that paid this held invoice can do that.",
  12: "This payment was already released.",
  13: "There's no held payment on this invoice yet.",
  14: "Part of the vault's money is held in escrow for clients. You can cash out the rest.",
  15: "Hold time must be between 1 and 90 days.",
};
export function friendlyError(e) {
  const msg = String(e?.message || e);
  const m = msg.match(/Error\(Contract, #(\d+)\)/);
  if (m && ERRORS[m[1]]) return ERRORS[m[1]];
  if (/User declined|rejected/i.test(msg)) return "You cancelled the signature.";
  if (/trustline|TrustLine/i.test(msg)) return "This wallet can't hold this currency yet. Get some first.";
  if (/resulting balance is not within the allowed range|balance/i.test(msg)) return "Not enough funds in this wallet.";
  return msg.length > 160 ? msg.slice(0, 160) + "…" : msg;
}

// ---------- reads (simulation only, nothing is signed) ----------
export async function view(contractId, fn, args = []) {
  // Any existing account works as the simulation source; the issuer always exists.
  const src = new Account(cfg.token.issuer, "0");
  const tx = new TransactionBuilder(src, { fee: BASE_FEE, networkPassphrase: cfg.passphrase })
    .addOperation(Operation.invokeContractFunction({ contract: contractId, function: fn, args }))
    .setTimeout(30)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new Error(sim.error);
  return scValToNative(sim.result.retval);
}

const STATUS = ["Open", "Paid", "Cancelled"];
export function normInvoice(id, raw) {
  return {
    id: BigInt(id),
    amount: BigInt(raw.amount),
    paid: BigInt(raw.paid),
    refunded: BigInt(raw.refunded),
    status: typeof raw.status === "number" ? STATUS[raw.status] : String(raw.status),
    label: raw.label,
    createdAt: Number(raw.created_at),
  };
}

// ---------- currencies ----------
// The currency a vault collects, from the vault itself (so links work anywhere).
export async function vaultToken(vaultId) {
  const id = await view(vaultId, "token");
  const info = cfg.tokens?.[id];
  if (info) return { contractId: id, ...info };
  let code = "TOKEN";
  try { code = String(await view(id, "symbol")); } catch { /* not a token we know */ }
  return { contractId: id, code, name: code, issuer: null, faucet: null, anchor: null };
}

export const tokenOptions = () =>
  Object.entries(cfg.tokens || {}).map(([contractId, t]) => ({ contractId, ...t }));

export async function tokenBalance(address, tokenId = cfg.token.contractId) {
  try {
    return BigInt(await view(tokenId, "balance", [sv.addr(address)]));
  } catch {
    return 0n; // no trustline yet
  }
}

async function hasTrustline(address, token) {
  try {
    const r = await server.getSACBalance(address, new Asset(token.code, token.issuer), cfg.passphrase);
    return Boolean(r.balanceEntry);
  } catch {
    return false;
  }
}

// Classic accounts must opt in to a token before holding it.
export async function ensureTrustline(wallet, token) {
  if (!token.issuer) return null;
  await ensureFunded(wallet.address);
  if (await hasTrustline(wallet.address, token)) return null;
  const acct = await server.getAccount(wallet.address);
  const tx = new TransactionBuilder(acct, { fee: BASE_FEE, networkPassphrase: cfg.passphrase })
    .addOperation(Operation.changeTrust({ asset: new Asset(token.code, token.issuer) }))
    .setTimeout(120)
    .build();
  const signed = await wallet.sign(tx.toXDR());
  return sendAndWait(TransactionBuilder.fromXDR(signed, cfg.passphrase));
}

// ---------- writes ----------
async function sendAndWait(signed) {
  const res = await server.sendTransaction(signed);
  if (res.status === "ERROR") throw new Error(`Transaction rejected: ${res.errorResult?.toXDR("base64") || "error"}`);
  const done = await server.pollTransaction(res.hash, { attempts: 40 });
  if (done.status !== "SUCCESS") throw new Error(`Transaction ${done.status.toLowerCase()}`);
  return {
    hash: res.hash,
    ledger: done.ledger,
    value: done.returnValue ? scValToNative(done.returnValue) : undefined,
  };
}

// Soroban call signed by a wallet ({ address, sign(xdr) => signedXdr }).
export async function submitOp(wallet, op) {
  const acct = await server.getAccount(wallet.address);
  const tx = new TransactionBuilder(acct, { fee: BASE_FEE, networkPassphrase: cfg.passphrase })
    .addOperation(op)
    .setTimeout(120)
    .build();
  const prepared = await server.prepareTransaction(tx);
  const signedXdr = await wallet.sign(prepared.toXDR());
  return sendAndWait(TransactionBuilder.fromXDR(signedXdr, cfg.passphrase));
}

export const invoke = (wallet, contractId, fn, args) =>
  submitOp(wallet, Operation.invokeContractFunction({ contract: contractId, function: fn, args }));

// Test-dollar faucet: adds the TUSD trustline (if missing) and sends `amount`.
// The issuer key lives in testnet.json on purpose; it only controls a test token.
export async function faucet(wallet, amount = "500") {
  await ensureFunded(wallet.address);
  const issuer = Keypair.fromSecret(cfg.token.issuerSecret);
  const asset = new Asset(cfg.token.code, cfg.token.issuer);
  let hasLine = true;
  try {
    await server.getSACBalance(wallet.address, asset, cfg.passphrase).then((r) => {
      if (!r.balanceEntry) hasLine = false;
    });
  } catch {
    hasLine = false;
  }
  const acct = await server.getAccount(issuer.publicKey());
  const b = new TransactionBuilder(acct, { fee: BASE_FEE, networkPassphrase: cfg.passphrase });
  if (!hasLine) b.addOperation(Operation.changeTrust({ asset, source: wallet.address }));
  b.addOperation(Operation.payment({ destination: wallet.address, asset, amount: String(amount) }));
  const tx = b.setTimeout(120).build();
  tx.sign(issuer);
  if (hasLine) return sendAndWait(tx);
  const signedXdr = await wallet.sign(tx.toXDR());
  return sendAndWait(TransactionBuilder.fromXDR(signedXdr, cfg.passphrase));
}

export async function ensureFunded(address) {
  try {
    await server.getAccount(address);
  } catch {
    await server.requestAirdrop(address, cfg.friendbot);
  }
}
