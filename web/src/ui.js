// Tiny DOM helpers shared by both pages.
import { friendlyError } from "./net.js";

export const $ = (sel, root = document) => root.querySelector(sel);

export function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

let toastTimer;
export function toast(msg, isError = false) {
  const t = $("#toast");
  t.textContent = msg;
  t.className = "show" + (isError ? " error" : "");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.className = ""), isError ? 6000 : 3500);
}

// Runs an async action with the button showing a spinner; shows errors as a toast.
export async function busy(btn, fn) {
  const label = btn?.innerHTML;
  if (btn) { btn.disabled = true; btn.innerHTML = `<span class="spin"></span> Working…`; }
  try {
    return await fn();
  } catch (e) {
    console.error(e);
    toast(friendlyError(e), true);
    return undefined;
  } finally {
    if (btn) { btn.disabled = false; btn.innerHTML = label; }
  }
}

export async function copy(text, what = "Copied") {
  try { await navigator.clipboard.writeText(text); toast(`${what} ✓`); } catch { prompt("Copy this:", text); }
}

export function statusOf(inv) {
  if (inv.status === "Open" && inv.paid > 0n) return "Partial";
  return inv.status;
}
