// Pay with any asset: Stellar's built-in exchange (path payments) converts what the
// payer holds (XLM here) into the invoice's currency, then the normal pay() runs.
import { Asset, BASE_FEE, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { cfg, ensureTrustline, fromUnits, server } from "./net.js";

const HORIZON = cfg.horizonUrl || "https://horizon-testnet.stellar.org";
const amountStr = (units) => fromUnits(units).replace(/,/g, "");
const toAsset = (r) => (r.asset_type === "native" ? Asset.native() : new Asset(r.asset_code, r.asset_issuer));

// Cheapest way to receive exactly `units` of `token`, paying in XLM.
export async function quoteXlm(token, units) {
  const q = new URLSearchParams({
    source_assets: "native",
    destination_asset_type: token.code.length <= 4 ? "credit_alphanum4" : "credit_alphanum12",
    destination_asset_code: token.code,
    destination_asset_issuer: token.issuer,
    destination_amount: amountStr(units),
  });
  const j = await fetch(`${HORIZON}/paths/strict-receive?${q}`).then((r) => r.json());
  const best = (j._embedded?.records || [])
    .filter((r) => r.source_asset_type === "native")
    .sort((a, b) => Number(a.source_amount) - Number(b.source_amount))[0];
  if (!best) return null;
  return { sendAmount: best.source_amount, path: best.path.map(toAsset) };
}

// Testnet only: the TUSD issuer keeps a standing offer on the exchange (5 XLM per
// TUSD), so there is always a market. The Ally worker places it if it's missing.
// On mainnet real market makers provide this.
export async function ensureTusdMarket(token) {
  if (token.faucet !== "issuer" || !cfg.faucetUrl) return;
  await fetch(`${cfg.faucetUrl}/market`, { method: "POST" }).catch(() => {});
}

// Swap XLM -> exactly `units` of `token` into the payer's own wallet.
export async function swapXlmFor(wallet, token, units, quote, slippage = 0.02) {
  await ensureTrustline(wallet, token);
  const acct = await server.getAccount(wallet.address);
  const sendMax = (Number(quote.sendAmount) * (1 + slippage)).toFixed(7);
  const tx = new TransactionBuilder(acct, { fee: BASE_FEE, networkPassphrase: cfg.passphrase })
    .addOperation(Operation.pathPaymentStrictReceive({
      sendAsset: Asset.native(), sendMax, destination: wallet.address,
      destAsset: new Asset(token.code, token.issuer), destAmount: amountStr(units), path: quote.path,
    }))
    .setTimeout(120).build();
  const signed = TransactionBuilder.fromXDR(await wallet.sign(tx.toXDR()), cfg.passphrase);
  const res = await server.sendTransaction(signed);
  if (res.status === "ERROR") throw new Error("The exchange rejected the swap. Try again.");
  const done = await server.pollTransaction(res.hash, { attempts: 40 });
  if (done.status !== "SUCCESS") throw new Error("The swap didn't go through (price moved?). Try again.");
  return { hash: res.hash, sent: sendMax };
}

export async function xlmBalance(address) {
  try {
    const j = await fetch(`${HORIZON}/accounts/${address}`).then((r) => r.json());
    return j.balances?.find((b) => b.asset_type === "native")?.balance ?? "0";
  } catch { return "0"; }
}
