#!/bin/sh
# Local validator for e2e: nanobuffer at its canonical address, and a
# sigmabuffer build whose authority is the e2e signer.
#   SIGNER  keypair used by the e2e tests (required)
set -e
cd "$(dirname "$0")/.."
: "${SIGNER:?set SIGNER to a keypair file; make a throwaway with solana-keygen new -o key.json}"
sbpf build >/dev/null
SINGLE_SO="$(node scripts/sigma-build.mjs "$SIGNER")"
exec solana-test-validator --reset "$@" \
    --bpf-program Buffer3k6hFxooeC7KURTBGgbqxdMaFZfDtuiSpfmk1f deploy/nanobuffer.so \
    --bpf-program Sigma11111111111111111111111111111111111111 "$SINGLE_SO"
