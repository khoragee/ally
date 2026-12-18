// Invoice deposit addresses (CAP-84 muxed contract addresses, "W...").
// W = the vault's C-address + a 64-bit id. Id 0 is reserved by the vault.
import { encodeMuxedContractAddress, extractBaseAddress, StrKey } from "@stellar/stellar-sdk";

export function invoiceAddress(vaultId, invoiceId) {
  if (!StrKey.isValidContract(vaultId)) throw new Error(`Not a contract address: ${vaultId}`);
  const id = BigInt(invoiceId);
  if (id <= 0n || id >= 2n ** 64n) throw new Error(`Invoice id out of range: ${invoiceId}`);
  return encodeMuxedContractAddress(vaultId, id.toString());
}

// Returns { contractId, id } for a W-address, or null if it is not one.
export function parseInvoiceAddress(w) {
  if (!StrKey.isValidMuxedContract(w)) return null;
  const raw = StrKey.decodeMuxedContract(w); // 32-byte contract id + 8-byte big-endian id
  const id = Buffer.from(raw.slice(32, 40)).readBigUInt64BE(0);
  return { contractId: extractBaseAddress(w), id };
}

// SEP-7 style pay link a wallet or QR code can open.
export function payUri({ destination, amount, assetCode, assetIssuer, memo }) {
  const q = new URLSearchParams({ destination, amount: String(amount) });
  if (assetCode) q.set("asset_code", assetCode);
  if (assetIssuer) q.set("asset_issuer", assetIssuer);
  if (memo) q.set("msg", memo);
  return `web+stellar:pay?${q.toString()}`;
}
