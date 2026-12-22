// Two ways to sign:
// - "test": a throwaway testnet key kept in this browser (no extension needed,
//   works on phones). Funded by friendbot on first use.
// - "wallet": any Stellar wallet through Stellar Wallets Kit: Varial (formerly
//   Freighter), LOBSTR, xBull, Albedo, Hana, Rabet, WalletConnect and more.
//   ("varial", the old name of this option, maps to it.)
import { Keypair, TransactionBuilder } from "@stellar/stellar-sdk";
import { StellarWalletsKit } from "@creit.tech/stellar-wallets-kit/sdk";
import { defaultModules } from "@creit.tech/stellar-wallets-kit/modules/utils";
import { SwkAppDarkTheme } from "@creit.tech/stellar-wallets-kit/types";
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

const WID = (role) => `ally.walletid.${role}`;
let kitReady = false;
function kit() {
  if (!kitReady) {
    StellarWalletsKit.init({
      modules: defaultModules(),
      network: cfg.passphrase,
      theme: { ...SwkAppDarkTheme, primary: "#b8f36b", "primary-foreground": "#0c0f10" },
    });
    kitReady = true;
  }
  return StellarWalletsKit;
}

// silent: reconnect to the wallet picked last time without opening the picker.
async function kitWallet(role, silent) {
  const k = kit();
  let address;
  if (silent) {
    const id = storage()?.getItem(WID(role));
    if (!id) throw new Error("No wallet picked yet");
    k.setWallet(id);
    ({ address } = await k.getAddress());
  } else {
    ({ address } = await k.authModal());
  }
  if (!address) throw new Error("No wallet connected.");
  // A wallet used on mainnet may not exist on testnet yet: friendbot creates it
  // there with free test XLM (testnet only; mainnet has no friendbot).
  if (cfg.friendbot) await ensureFunded(address);
  const name = k.selectedModule?.productName || "Wallet";
  storage()?.setItem(WID(role), k.selectedModule?.productId || "");
  return {
    kind: "wallet",
    name,
    address,
    async sign(txXdr) {
      try {
        const r = await k.signTransaction(txXdr, { networkPassphrase: cfg.passphrase, address });
        return r.signedTxXdr;
      } catch (e) {
        throw new Error(e?.message || `${name} didn't sign. Check that it's set to Stellar testnet.`);
      }
    },
  };
}

// role: "owner" (freelancer dashboard) or "payer" (pay page) keep separate test keys.
export async function connect(kind, role, { silent = false } = {}) {
  const k = kind === "test" ? "test" : "wallet";
  const w = k === "wallet" ? await kitWallet(role, silent) : await testWallet(role);
  storage()?.setItem(KIND(role), k);
  return w;
}

// Label for the wallet pill: "Test wallet" or the wallet's own name.
export const walletLabel = (w) => (w.kind === "test" ? "Test wallet" : w.name || "Wallet");

export function lastKind(role) {
  return storage()?.getItem(KIND(role)) || null;
}

export function forget(role) {
  storage()?.removeItem(KIND(role));
}
