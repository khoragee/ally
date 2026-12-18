// Naira equivalents. TUSD and USDC are both dollar tokens, so we show USD → NGN
// at a live market rate (open.er-api.com, cached for an hour). Display only.
const KEY = "ally.fx.ngn";
let pending = null;

export async function ngnRate() {
  try {
    const c = JSON.parse(localStorage.getItem(KEY) || "null");
    if (c && Date.now() - c.at < 3_600_000) return c.rate;
  } catch { /* ignore */ }
  pending ??= fetch("https://open.er-api.com/v6/latest/USD")
    .then((r) => r.json())
    .then((j) => {
      const rate = Number(j?.rates?.NGN);
      if (!rate) throw new Error("no NGN rate");
      try { localStorage.setItem(KEY, JSON.stringify({ rate, at: Date.now() })); } catch { /* ignore */ }
      return rate;
    })
    .catch(() => null)
    .finally(() => { pending = null; });
  return pending;
}

// "≈ ₦15,240" for a dollar amount given as a decimal string (commas allowed).
export function ngn(amount, rate) {
  const n = Number(String(amount).replace(/,/g, ""));
  if (!rate || !Number.isFinite(n)) return "";
  return "≈ ₦" + Math.round(n * rate).toLocaleString("en-US");
}
