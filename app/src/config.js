// Network settings. Everything can be overridden with environment variables;
// see .env.example at the repo root.
import { Networks } from "@stellar/stellar-sdk";

const NETWORKS = {
  testnet: {
    rpcUrl: "https://soroban-testnet.stellar.org",
    passphrase: Networks.TESTNET,
    friendbot: "https://friendbot.stellar.org",
    explorer: "https://stellar.expert/explorer/testnet",
  },
  mainnet: {
    rpcUrl: "https://mainnet.sorobanrpc.com",
    passphrase: Networks.PUBLIC,
    friendbot: null,
    explorer: "https://stellar.expert/explorer/public",
  },
};

export function loadConfig(env = process.env) {
  const network = env.STELLAR_NETWORK || "testnet";
  const base = NETWORKS[network];
  if (!base) throw new Error(`Unknown STELLAR_NETWORK "${network}" (use testnet or mainnet)`);
  return {
    network,
    rpcUrl: env.STELLAR_RPC_URL || base.rpcUrl,
    passphrase: base.passphrase,
    friendbot: base.friendbot,
    explorer: base.explorer,
    vaultId: env.VAULT_CONTRACT_ID || null,
    tokenId: env.TOKEN_CONTRACT_ID || null,
    reconcilerSecret: env.RECONCILER_SECRET || null,
    telegram: {
      token: env.TELEGRAM_BOT_TOKEN || null,
      chatId: env.TELEGRAM_CHAT_ID || null,
    },
    // Token amounts use 7 decimals (Stellar classic assets and their SACs).
    decimals: 7,
  };
}

export function toUnits(amount, decimals = 7) {
  const [whole, frac = ""] = String(amount).split(".");
  const padded = (frac + "0".repeat(decimals)).slice(0, decimals);
  return BigInt(whole) * 10n ** BigInt(decimals) + BigInt(padded || "0");
}

export function fromUnits(units, decimals = 7) {
  const u = BigInt(units);
  const neg = u < 0n;
  const abs = neg ? -u : u;
  const base = 10n ** BigInt(decimals);
  const frac = (abs % base).toString().padStart(decimals, "0").replace(/0+$/, "");
  return (neg ? "-" : "") + (abs / base).toString() + (frac ? "." + frac : "");
}
