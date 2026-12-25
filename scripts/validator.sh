#!/bin/sh
# Local validator for e2e: nanobuffer at its canonical address, and a
# sigmabuffer build whose authority is the e2e signer.
#   SIGNER  keypair used by the e2e tests (default ~/.config/solana/id.json)
set -e
cd "$(dirname "$0")/.."
SIGNER="${SIGNER:-$HOME/.config/solana/id.json}"
sbpf build >/dev/null
SINGLE_SO="$(node scripts/sigma-build.mjs "$SIGNER")"
exec solana-test-validator --reset "$@" \
    --bpf-program Buffer3k6hFxooeC7KURTBGgbqxdMaFZfDtuiSpfmk1f deploy/nanobuffer.so \
    --bpf-program Sigma11111111111111111111111111111111111111 "$SINGLE_SO"
