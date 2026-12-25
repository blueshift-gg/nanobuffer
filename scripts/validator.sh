#!/bin/sh
# Local validator for e2e: nanobuffer at its canonical address, a sigmabuffer
# build whose authority is the e2e signer, and the example verifier
# (examples/rust/nanobuffer).
#   SIGNER  keypair used by the e2e tests (required). It is funded at genesis.
set -e
cd "$(dirname "$0")/.."
: "${SIGNER:?set SIGNER to a keypair file; make a throwaway with solana-keygen new -o key.json}"
sbpf build >/dev/null
SINGLE_SO="$(node scripts/sigma-build.mjs "$SIGNER")"
(cd examples/rust && cargo build-sbf >/dev/null 2>&1)
exec solana-test-validator --reset --mint "$(solana-keygen pubkey "$SIGNER")" "$@" \
    --bpf-program Buffer3k6hFxooeC7KURTBGgbqxdMaFZfDtuiSpfmk1f deploy/nanobuffer.so \
    --bpf-program Sigma11111111111111111111111111111111111111 "$SINGLE_SO" \
    --bpf-program Examp1e111111111111111111111111111111111111 examples/rust/target/deploy/nanobuffer_example.so
