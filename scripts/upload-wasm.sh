#!/usr/bin/env bash
# Build the vault contract, upload its code to testnet, and point the web app at it.
# New vaults created from the dashboard then use this code. Existing vaults keep theirs.
set -euo pipefail
cd "$(dirname "$0")/.."
stellar keys ls 2>/dev/null | grep -qx ally-deployer || stellar keys generate ally-deployer --network testnet --fund
stellar contract build --package ally-vault
WASM=target/wasm32v1-none/release/ally_vault.wasm
HASH=$(stellar contract upload --wasm "$WASM" --source ally-deployer --network testnet | tail -1)
echo "uploaded code hash: $HASH"
node -e '
const fs = require("fs"); const p = "web/src/testnet.json";
const j = JSON.parse(fs.readFileSync(p, "utf8")); j.wasmHash = process.argv[1];
fs.writeFileSync(p, JSON.stringify(j, null, 2) + "\n"); console.log("web/src/testnet.json updated");
' "$HASH"
