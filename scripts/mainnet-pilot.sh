#!/usr/bin/env bash
# Small mainnet pilot for Ally, run from the repo root in Codespaces.
# Real money: keep only a few dollars on the pilot key.
#
#   ./scripts/mainnet-pilot.sh key                 make the pilot key, print its address (fund it with ~10 XLM)
#   ./scripts/mainnet-pilot.sh deploy              upload the contract and create a USDC vault on mainnet
#   ./scripts/mainnet-pilot.sh invoice 1 "Logo"    create an invoice, print its W-address to pay
#   ./scripts/mainnet-pilot.sh reconcile           match W-address payments to invoices
#   ./scripts/mainnet-pilot.sh status [id]         vault totals (and one invoice)
#   ./scripts/mainnet-pilot.sh payout G... 1       send USDC from the vault to a wallet
#   ./scripts/mainnet-pilot.sh sweep G...          LAST STEP: send all the pilot key's XLM to your wallet (closes the key)
set -euo pipefail
cd "$(dirname "$0")/.."

NET=mainnet
RPC="${STELLAR_RPC_URL:-https://mainnet.sorobanrpc.com}"
PASS="Public Global Stellar Network ; September 2015"
KEY=ally-main
USDC=CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75   # Circle USDC on Stellar mainnet
OUT=deployments/mainnet.json
LOG=deployments/mainnet-log.txt
mkdir -p deployments
# Mainnet can be busy: offer up to 0.01 XLM per transaction for inclusion
# (you pay the going rate, usually far less). Soroban resource fees are separate.
export STELLAR_INCLUSION_FEE="${STELLAR_INCLUSION_FEE:-100000}"

units() { node -e 'const [w,f=""]=process.argv[1].split(".");console.log((BigInt(w)*10000000n+BigInt((f+"0000000").slice(0,7))).toString())' "$1"; }
vault() { node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).vault)' "$OUT"; }
# Run a command: show and log all its output, stop with the error if it fails,
# and print only its last line on stdout (for VAR=$(run ...)).
run() {
  echo "\$ $*" >>"$LOG"
  local out status=0
  out=$("$@" 2>&1) || status=$?
  printf '%s\n' "$out" >>"$LOG"
  printf '%s\n' "$out" | grep -v dotenv_parent_resolution | grep -v '^\s*+\?\[settings\]' | grep -v '^\s*+dotenv' >&2
  if [ $status -ne 0 ]; then echo "✗ Failed (details above, also in $LOG)" >&2; exit $status; fi
  printf '%s\n' "$out" | tail -1
}

# XLM balance of an account (Horizon).
xlm() { node -e 'fetch("https://horizon.stellar.org/accounts/"+process.argv[1]).then(r=>r.json()).then(j=>console.log((j.balances||[]).find(b=>b.asset_type==="native")?.balance??"0"))' "$1"; }

# Show what a step will cost and ask before spending. Args: a command that accepts --build-only.
confirm_cost() {
  local what="$1"; shift
  local fee=""
  if XDR=$("$@" --build-only 2>>"$LOG" | tail -1) && SIM=$(echo "$XDR" | stellar tx simulate --network $NET 2>>"$LOG" | tail -1); then
    fee=$(node -e '
      const { TransactionBuilder } = require("./app/node_modules/@stellar/stellar-sdk");
      const tx = TransactionBuilder.fromXDR(process.argv[1], process.argv[2]);
      console.log((Number(tx.fee) / 1e7).toFixed(4));' "$SIM" "$PASS" 2>/dev/null || true)
  fi
  echo
  if [ -n "$fee" ]; then
    echo "$what will cost about $fee XLM (network fee + storage rent, not refundable)."
  else
    echo "Couldn't estimate the cost of: $what. It's usually a few XLM at most."
  fi
  echo "Pilot key balance: $(xlm "$(stellar keys address $KEY)") XLM"
  read -r -p "Go ahead? Type yes: " ok
  [ "$ok" = "yes" ] || { echo "Stopped. Nothing was spent."; exit 1; }
}

case "${1:-}" in
  key)
    stellar network add "$NET" --rpc-url "$RPC" --network-passphrase "$PASS" 2>/dev/null || true
    stellar keys ls 2>/dev/null | grep -qx "$KEY" || stellar keys generate "$KEY" --network "$NET"
    echo
    echo "Pilot key: $(stellar keys address $KEY)"
    echo "Send about 10 XLM to it (from an exchange or your wallet), then run: $0 deploy"
    ;;
  deploy)
    ME=$(stellar keys address $KEY)
    stellar contract build --package ally-vault
    WASM=target/wasm32v1-none/release/ally_vault.wasm
    confirm_cost "Uploading the contract code" stellar contract upload --wasm $WASM --source $KEY --network $NET
    HASH=$(run stellar contract upload --wasm $WASM --source $KEY --network $NET | tail -1)
    echo "code hash: $HASH"
    confirm_cost "Creating the vault" stellar contract deploy --wasm-hash "$HASH" --source $KEY --network $NET -- \
      --owner "$ME" --reconciler "$ME" --token "$USDC"
    ID=$(run stellar contract deploy --wasm-hash "$HASH" --source $KEY --network $NET -- \
      --owner "$ME" --reconciler "$ME" --token "$USDC" | tail -1)
    printf '{\n  "network": "mainnet",\n  "vault": "%s",\n  "token": "%s",\n  "wasmHash": "%s",\n  "owner": "%s"\n}\n' "$ID" "$USDC" "$HASH" "$ME" >"$OUT"
    echo
    echo "Mainnet vault: $ID"
    echo "https://stellar.expert/explorer/public/contract/$ID"
    ;;
  invoice)
    AMT=$(units "${2:?amount}"); LABEL="${3:?label}"
    V=$(vault)
    ID=$(run stellar contract invoke --id "$V" --source $KEY --network $NET -- create_invoice --amount "$AMT" --label "$LABEL" | tail -1 | tr -d '"')
    W=$(node --input-type=module -e "import { invoiceAddress } from './app/src/waddr.js'; console.log(invoiceAddress(process.argv[1], BigInt(process.argv[2])))" "$V" "$ID")
    echo
    echo "Invoice #$ID · $LABEL · $2 USDC"
    echo "Pay it by sending $2 USDC to this address (Varial supports W-addresses):"
    echo "$W"
    ;;
  reconcile)
    STELLAR_NETWORK=mainnet STELLAR_RPC_URL="$RPC" VAULT_CONTRACT_ID="$(vault)" TOKEN_CONTRACT_ID="$USDC" \
      RECONCILER_SECRET="$(stellar keys show $KEY)" node app/src/reconciler.js 2>&1 | tee -a "$LOG"
    ;;
  status)
    V=$(vault)
    stellar contract invoke --id "$V" --source $KEY --network $NET --send=no -- totals
    [ -n "${2:-}" ] && stellar contract invoke --id "$V" --source $KEY --network $NET --send=no -- get_invoice --id "$2"
    ;;
  payout)
    TO="${2:?G address}"; AMT=$(units "${3:?amount}")
    run stellar contract invoke --id "$(vault)" --source $KEY --network $NET -- payout --to "$TO" --amount "$AMT"
    ;;
  sweep)
    TO="${2:?your wallet G address (not an exchange: exchanges need a memo)}"
    echo "This closes the pilot key and sends all its XLM to $TO."
    echo "After this the key can't manage the vault any more. Pay out all USDC first."
    read -r -p "Type yes to continue: " ok; [ "$ok" = "yes" ] || exit 1
    run stellar tx new account-merge --source-account $KEY --account "$TO" --network $NET
    ;;
  *)
    sed -n '2,12p' "$0"; exit 1 ;;
esac
