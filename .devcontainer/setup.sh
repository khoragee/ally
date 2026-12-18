#!/usr/bin/env bash
set -e
sudo apt-get update && sudo apt-get install -y pkg-config libdbus-1-dev libudev-dev
rustup target add wasm32v1-none
URL=$(curl -s https://api.github.com/repos/stellar/stellar-cli/releases/tags/v30.1.0 | grep -o 'https://[^"]*x86_64-unknown-linux-gnu[^"]*\.tar\.gz' | head -1)
mkdir -p ~/.local/bin && curl -sL "$URL" | tar -xz -C ~/.local/bin
grep -q '.local/bin' ~/.bashrc || echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.bashrc
cd app && npm install
