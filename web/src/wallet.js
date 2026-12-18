// Two ways to sign:
// - "test": a throwaway testnet key kept in this browser (no extension needed,
//   works on phones). Funded by friendbot on first use.
// - "varial": the Varial (formerly Freighter) browser extension.
import { Keypair, TransactionBuilder } from "@stellar/stellar-sdk";
import { isConnected, requestAccess, signTransaction } from "@stellar/freighter-api";
import { cfg, ensureFunded } from "./net.js";

const KEY = (role) => `ally.testkey.${role}`;
const KIND = (role) => `ally.wallet.${role}`;

function storage() {
  try { return window.localStorage; } catch { return null; }
}

async function testWallet(role) {
  const s = storage();
  let secret = s?.getItem(KEY(role));
  if (!secret) {
    secret = Keypair.random().secret();
    s?.setItem(KEY(role), secret);
  }
  const kp = Keypair.fromSecret(secret);
  await ensureFunded(kp.publicKey());
  return {
    kind: "test",
    address: kp.publicKey(),
    async sign(txXdr) {
      const tx = TransactionBuilder.fromXDR(txXdr, cfg.passphrase);
      tx.sign(kp);
      return tx.toXDR();
    },
  };
}

async function varialWallet() {
  const c = await isConnected();
  if (!c.isConnected) throw new Error("Varial isn't installed in this browser. Use the test wallet instead.");
  const acc = await requestAccess();
  if (acc.error) throw new Error(acc.error.message || "Varial access was refused.");
  return {
    kind: "varial",
    address: acc.address,
    async sign(txXdr) {
      const r = await signTransaction(txXdr, { networkPassphrase: cfg.passphrase, address: acc.address });
      if (r.error) throw new Error(r.error.message || "Signature refused");
      return r.signedTxXdr;
    },
  };
}

// role: "owner" (freelancer dashboard) or "payer" (pay page) keep separate test keys.
export async function connect(kind, role) {
  const w = kind === "varial" ? await varialWallet() : await testWallet(role);
  storage()?.setItem(KIND(role), kind);
  return w;
}

export function lastKind(role) {
  return storage()?.getItem(KIND(role)) || null;
}

export function forget(role) {
  storage()?.removeItem(KIND(role));
}
