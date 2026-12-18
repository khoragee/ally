// Cash-out through a Stellar anchor, using the standard flows every anchor speaks:
//   SEP-1  stellar.toml   – where the anchor's servers are
//   SEP-10 web auth       – prove you own the wallet (sign a challenge, get a token)
//   SEP-24 withdraw       – anchor's own form (KYC, bank details), then you send
//                           the funds to the anchor with a memo and it pays your bank
// On testnet this is Stellar's test anchor (testanchor.stellar.org). On mainnet the
// same code would point at a licensed Naira anchor.
import { Asset, BASE_FEE, Memo, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { cfg, server } from "./net.js";

const tomlCache = new Map();

export async function anchorInfo(domain) {
  if (tomlCache.has(domain)) return tomlCache.get(domain);
  const res = await fetch(`https://${domain}/.well-known/stellar.toml`);
  if (!res.ok) throw new Error(`Couldn't reach the cash-out partner (${domain}).`);
  const toml = await res.text();
  const get = (k) => toml.match(new RegExp(`^\\s*${k}\\s*=\\s*"([^"]+)"`, "m"))?.[1];
  const info = {
    domain,
    webAuth: get("WEB_AUTH_ENDPOINT"),
    sep24: get("TRANSFER_SERVER_SEP0024"),
    signingKey: get("SIGNING_KEY"),
  };
  if (!info.webAuth || !info.sep24) throw new Error("This partner doesn't support bank cash-out.");
  tomlCache.set(domain, info);
  return info;
}

// SEP-10: the anchor sends a challenge transaction; the wallet signs it; we get a JWT.
export async function authenticate(wallet, info) {
  const c = await fetch(`${info.webAuth}?account=${wallet.address}`).then((r) => r.json());
  if (!c.transaction) throw new Error(c.error || "Sign-in with the cash-out partner failed.");
  // Check the challenge really comes from the anchor and asks for nothing but sign-in.
  const tx = TransactionBuilder.fromXDR(c.transaction, cfg.passphrase);
  if (tx.source !== info.signingKey) throw new Error("Unexpected sign-in challenge from the partner.");
  if (Number(tx.sequence) !== 0) throw new Error("Sign-in challenge is not a real challenge.");
  if (!tx.operations.every((op) => op.type === "manageData")) throw new Error("Sign-in challenge asks for more than sign-in.");
  const signed = await wallet.sign(c.transaction);
  const t = await fetch(info.webAuth, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ transaction: signed }),
  }).then((r) => r.json());
  if (!t.token) throw new Error(t.error || "The partner rejected the sign-in.");
  return t.token;
}

// SEP-24: start an interactive withdrawal; returns { id, url } for the anchor's form.
export async function startWithdraw(info, jwt, { token, account, amount }) {
  const r = await fetch(`${info.sep24}/transactions/withdraw/interactive`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${jwt}` },
    body: JSON.stringify({ asset_code: token.code, asset_issuer: token.issuer, account, amount: String(amount), lang: "en" }),
  }).then((x) => x.json());
  if (!r.url || !r.id) throw new Error(r.error || "The partner couldn't start a cash-out.");
  return r;
}

// SEP-24 /info: the partner's per-transaction limits for this currency.
export async function limits(info, code, kind = "deposit") {
  try {
    const i = await fetch(`${info.sep24}/info`).then((r) => r.json());
    const a = i?.[kind]?.[code] || {};
    return { min: Number(a.min_amount) || 0, max: Number(a.max_amount) || Infinity };
  } catch {
    return { min: 0, max: Infinity };
  }
}

// SEP-24: start an interactive deposit (money in: "bank" → wallet). Returns { id, url }.
export async function startDeposit(info, jwt, { token, account, amount }) {
  const r = await fetch(`${info.sep24}/transactions/deposit/interactive`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${jwt}` },
    body: JSON.stringify({ asset_code: token.code, asset_issuer: token.issuer, account, amount: String(amount), lang: "en" }),
  }).then((x) => x.json());
  if (!r.url || !r.id) throw new Error(r.error || "The partner couldn't start a deposit.");
  return r;
}

export async function getTransaction(info, jwt, id) {
  const r = await fetch(`${info.sep24}/transaction?id=${encodeURIComponent(id)}`, {
    headers: { authorization: `Bearer ${jwt}` },
  }).then((x) => x.json());
  if (!r.transaction) throw new Error(r.error || "Couldn't read the cash-out status.");
  return r.transaction;
}

// Wait until the anchor's status matches one of `want` (or fails).
export async function waitFor(info, jwt, id, want, { onStatus = () => {}, timeoutMs = 15 * 60_000 } = {}) {
  const until = Date.now() + timeoutMs;
  let last = "";
  while (Date.now() < until) {
    const t = await getTransaction(info, jwt, id);
    if (t.status !== last) { last = t.status; onStatus(t); }
    if (want.includes(t.status)) return t;
    if (["error", "expired", "refunded", "no_market", "too_small", "too_large"].includes(t.status)) {
      throw new Error(t.message || `Cash-out stopped: ${t.status.replace(/_/g, " ")}`);
    }
    await new Promise((r) => setTimeout(r, 4000));
  }
  throw new Error("The cash-out timed out. Check its status with the partner.");
}

// Send the funds to the anchor with the memo it asked for (classic payment).
export async function sendToAnchor(wallet, token, t) {
  const memo =
    t.withdraw_memo_type === "id" ? Memo.id(String(t.withdraw_memo))
      : t.withdraw_memo_type === "hash" ? Memo.hash(Buffer.from(t.withdraw_memo, "base64").toString("hex"))
        : t.withdraw_memo ? Memo.text(String(t.withdraw_memo)) : Memo.none();
  const acct = await server.getAccount(wallet.address);
  const tx = new TransactionBuilder(acct, { fee: BASE_FEE, networkPassphrase: cfg.passphrase, memo })
    .addOperation(Operation.payment({
      destination: t.withdraw_anchor_account,
      asset: new Asset(token.code, token.issuer),
      amount: String(t.amount_in),
    }))
    .setTimeout(120)
    .build();
  const signed = await wallet.sign(tx.toXDR());
  const res = await server.sendTransaction(TransactionBuilder.fromXDR(signed, cfg.passphrase));
  if (res.status === "ERROR") throw new Error("The payment to the partner was rejected.");
  const done = await server.pollTransaction(res.hash, { attempts: 40 });
  if (done.status !== "SUCCESS") throw new Error(`Payment to the partner ${done.status.toLowerCase()}`);
  return res.hash;
}

// Popup for the anchor's form. Mobile browsers may block it; the caller shows a link then.
export function openForm(url) {
  const w = window.open(url, "ally-cashout", "width=480,height=720");
  return w || null;
}
