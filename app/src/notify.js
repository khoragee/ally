// "You got paid" alerts. Telegram if TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID
// are set; otherwise the message is only printed.
import { fromUnits } from "./config.js";

export function paidMessage({ invoice, credit, explorer }) {
  const paid = fromUnits(invoice.paid);
  const due = fromUnits(invoice.amount);
  const got = fromUnits(credit.amount);
  const state =
    invoice.status === "Paid"
      ? `Invoice #${credit.invoiceId} is fully paid (${paid}/${due}).`
      : invoice.status === "Cancelled"
        ? `Invoice #${credit.invoiceId} was cancelled: refund ${got}.`
        : `Invoice #${credit.invoiceId}: ${paid}/${due} paid, ${fromUnits(invoice.amount - invoice.paid)} still due.`;
  return [
    `You got paid ${got} USDC for "${invoice.label}".`,
    state,
    `${explorer}/tx/${credit.txHash}`,
  ].join("\n");
}

export async function notify(cfg, text) {
  console.log(`\n[alert] ${text.replace(/\n/g, "\n        ")}`);
  const { token, chatId } = cfg.telegram;
  if (!token || !chatId) return;
  const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true }),
  });
  if (!res.ok) console.error(`[alert] Telegram send failed: ${res.status}`);
}
