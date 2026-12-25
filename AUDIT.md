# nanobuffer audit

Scope: the canonical program `src/nanobuffer/nanobuffer.s` (sBPF v3, 752 bytes, deployed at `Buffer3k6hFxooeC7KURTBGgbqxdMaFZfDtuiSpfmk1f`), the single-authority program sigmabuffer, `src/sigmabuffer/sigmabuffer.s` (456 bytes, §9) with its build script, and the TypeScript SDK in `sdk/ts`. Sections 1–8 cover the canonical program; the runtime assumptions and threat model apply to both.

## 1. Runtime assumptions

The program is only correct where all of these hold. All are active on mainnet:

| Assumption | Source | What breaks without it |
|---|---|---|
| `r2` points at the instruction data | SIMD-0321 | The first load faults: fails closed |
| u64 account pointers follow the program id at `align8(r2 + len + 32)` | SIMD-0449 | The pointer load faults: fails closed (tested) |
| Registers start at 0, except r1, r2 and r10 | `solana-sbpf` `EbpfVm::new`; consensus (a lone `exit` is the canonical no-op program) | Assign/Close would return a garbage `r0` (fails, never succeeds wrongly) |
| A read past the end of the input region faults | sBPF memory map; consensus-critical, so every client must agree | See H2 |
| A failed instruction rolls back all of its account changes | runtime | Assign stores before its zero check, and a claim stores the signer's key before the write's checks (see H7) |
| `r2` is 8-aligned | the u64 instruction-data length before it is 8-aligned in every input layout | Assign (1–3 bytes, so the account slice is at `r2 + 40`) would read the new authority's pointer from the wrong place. Tested on all 3 layouts; mutation testing kills an off-by-one there |

## 2. Instruction format

Instructions are told apart by the length of their data:
- 0 bytes: Close.
- 1 to 3 bytes (any values): Assign. The new authority is account 2; with fewer than 3 accounts it fails with error 3.
- 4 bytes or more: Write, `[bytes][tag]`, where the u32 tag is the absolute account-data offset. A tag below 32 is out of bounds (error 4).

There is no Initialize: a Write to a buffer whose authority is all zeroes claims it (§7). The u32 at the end of the data is loaded on entry for every instruction, but only Write uses it: under 4 bytes the load reads into the u64 length just before `r2`, which is in bounds and ignored. Length dispatch happens only after the authority check. The program never reads the program id.

## 3. Threat model

The attacker controls every account list (count, order, duplicates, signer/writable flags, owners, executable, data length and contents, lamports) and every byte of instruction data. They can also call the program through CPI with PDA signers, and chain any instructions in one transaction. They cannot forge signatures.

## 4. Invariants

| # | Invariant | Enforced by |
|---|---|---|
| I1 | Only the stored authority, as a writable non-executable signer, can Write, Assign or Close | 4-byte flags compare at `ptr[1]`; 4-word authority compare |
| I2 | A Write claims a buffer (stores the signer's key) only if its authority is all zeroes, and the buffer needn't sign, so buffers can live at `createWithSeed` addresses. Creating an account this program owns always takes a signature (createAccount: the new account; createAccountWithSeed: the base; assign: the account), so a client that creates the buffer and sends its first Write in one transaction leaves nothing to front-run. The SDK always does | the claim's 4-word zero check; see A1 |
| I3 | A claimed buffer (authority ≠ 0) can never be claimed again, and the authority can never be set to 0 | claim zero check (every word: an authority zero in some words is still someone's key); Assign zero check (every word) |
| I4 | Every byte written lands inside `data[32 .. data_len]`. The authority bytes are only written by a claim and by Assign | Write: `tag >= 32` and unsigned `tag + n <= data_len` (`< 2^33`, no overflow) |
| I5 | Every instruction validates its data length before reading | Write ≥ 4; Assign is 1–3 bytes, reads none of them, and reads account 2's key only after checking there are ≥ 3 accounts; Close = 0 and reads no data |
| I6 | Close moves every lamport from the buffer to the authority, and nothing else | `authority += buffer; buffer = 0`. The runtime deletes the 0-lamport account at the end of the transaction. If someone refunds it within the same transaction, it survives as the same buffer with the same authority, so nobody gains anything. A duplicate authority would write 2L and is rejected (H3) |
| I7 | Fewer than 2 accounts, or a duplicate authority, can never be misparsed | SIMD-0449 pointers: duplicates point at the original record; `ptr[1]` is past the input region when there are < 2 accounts |

## 5. Findings

### Fixed vs. the original Rust program

| Severity | Issue | Fix |
|---|---|---|
| High | Anyone could Init someone else's freshly created buffer (front-running) | I2: closed when the buffer is created and first written in one transaction; see A1 |
| High | Assigning to the zero key made the buffer look uninitialized, so anyone could re-Init it and take it over | I3 |
| Medium | Init and Write weren't bounds-checked. Writes past `data_len` were silently dropped, and larger transactions could corrupt the input region | I4 |
| Medium | A short Assign read the program id into the authority (bricked the buffer); short data underflowed | I5 |
| Medium | A duplicate buffer account shifted every later offset, so "buffer" fields (including the authority) were read from instruction data. Writes then went to memory the runtime discards, so no victim state was reachable | I7 |
| Info | 100 CU of `sol_log` per instruction | removed; numbered errors |

### This audit

No exploitable issue was found by the independent adversarial review, the fuzzer, or mutation testing. Observations and dispositions:

| ID | Observation | Disposition |
|---|---|---|
| A1 | Claiming a buffer doesn't require the buffer's signature (Init did, until `createWithSeed` became the default and Init was folded into Write). A client that creates a buffer in one transaction and writes it in a later one leaves a window in which anyone can claim it with a Write and then Close it, taking the deposit. This is the same model as SPL Token's InitializeAccount | Accepted: the SDK and the website create and write atomically, and the README says to. Requiring the buffer's signature would make seed-derived buffers impossible |
| H1 | A Write of 0 bytes, or an Assign to the current authority, "succeeds" on a buffer the program doesn't own, if its first 32 bytes equal the signer's key. Nothing changes; every real change is rejected by the runtime (`ExternalAccountDataModified` / `ExternalAccountLamportSpend`) | Accepted: no state change is possible. An owner check would cost 4 loads and 4 branches on every instruction |
| H2 | With 0 or 1 accounts, safety comes from `ptr[1]` being past the end of the input region, so the load faults | Accepted. Memory-map faults are consensus behavior. Tested on all 3 agave layouts |
| H3 | Close with the authority as a duplicate of the buffer writes 2L lamports | Fails closed (`UnbalancedInstruction`); tested |
| H4 | Assign doesn't require the new authority to sign; a typo locks the buffer | By design (same as the original). Assigning to yourself or to the buffer's own address is allowed and tested; duplicates resolve to the original account |
| H5 | Legacy contiguous layout only: for a buffer shorter than 32 bytes, the authority's tail is read from zero padding | Unreachable. A short buffer can only ever hold zeros, so the only "matching" key is the System Program id, which cannot sign. A claim on it stores into the padding and then fails the bounds check. On mainnet's direct-mapping layout the read faults. Modeled precisely by the fuzzer |
| H6 | The runtime no longer rejects writes to executable accounts (SIMD-0162); Write/Assign/Close don't check the buffer's executable flag | Unreachable: only loaders can mark accounts executable |
| H7 | Assign stores the new key before checking it's non-zero (saves 1 CU), and a claim stores the signer's key before the write's tag and bounds checks | A failed instruction is rolled back, so a failed claim leaves the buffer fresh (tested). On a foreign buffer the store faults first, so the error code differs, but it's still a failure |

## 6. Assurance

| Layer | What it shows |
|---|---|
| 30 Mollusk tests (`src/lib.rs`) | Each instruction, each error, every boundary, claims (any offset, failed claims roll back, only an all-zero authority), Assign by account (duplicates, partially-zero keys, missing account), length dispatch, txv1-size and 65 KB payloads; on 3 runtime layouts |
| Differential fuzzer (`src/fuzz.rs`) | A reference model of the spec, including the exact error-code order, agrees with the program on 300,000 cases of the current format (claim-on-write, length dispatch), and on 4,000,000+ across earlier formats. Coverage includes: 0–3 accounts, duplicates, every flag combination, foreign/system/executable owners, authorities with data, near-collision authority keys (one byte off), partially-zero keys, short buffers with zero-tailed authorities, boundary/overflow/sub-32/low-byte-zero tags, every data length from 0 to 3, Assign to the zero key, to duplicates and with too few accounts. Successful cases are compared byte for byte, with lamport conservation and untouched unrelated accounts |
| Mutation testing (`scripts/mutate.py nanobuffer`) | 111 mutants (error exits included): every instruction deleted, every branch removed, every immediate ±1, signed/unsigned and `>`/`>=` swaps, tag-load offsets, flag-bit flips. All killed except 2 provably equivalent ones: `jgt`→`jsgt` where both operands are below 2^33, and a 64-bit immediate the assembler truncates to the same 32-bit value |
| Independent security audits | Reviewers with no access to the author's reasoning attacked each program with their own tests (11 for nanobuffer, plus a targeted suite for sigmabuffer). Every attack failed closed or was a no-op |
| Independent CU audit | A second reviewer found the tag format (Write −3, Init −2, Assign −1), adopted here after verification. The later move to claim-on-write and length dispatch has not had an independent review |
| e2e (`tests/e2e.test.ts`) | Real validator (agave 4.4.1) with the program loaded at its canonical address, v0 and legacy: 100 KB upload, self-heal, verify and close with Kit + web3.js v3. Each write consumed exactly the CU limit the SDK requested |
| SDK (`tests/sdk.test.ts`) | Planned transaction sizes match Kit's and web3.js v3's real serialization, byte for byte, for legacy, v0 and v1 |

Reproduce:

```bash
sbpf build
cargo test --release                                            # unit + 30k fuzz cases
FUZZ_CASES=2000000 FUZZ_SEED=7 cargo test --release fuzz -- --nocapture
scripts/mutate.py nanobuffer && scripts/mutate.py sigmabuffer        # mutation testing
yarn test                                                       # SDK
yarn validator &                                                # both programs
yarn test:e2e
```

## 7. Compute units

| Instruction | Instructions executed | Total CU |
|---|---|---|
| Write | 31 + `sol_memcpy_` | 41 (1 KB), 47 (4 KB), 291 (64 KB) |
| First Write (claims the buffer) | 39 + `sol_memcpy_` (+3 per leading zero word of the authority key) | 49 (1 KB) |
| Assign | 40 | 40 |
| Close | 29 | 29 |

`sol_memcpy_` costs `max(10, n / 250)`. Inline copying costs 2 CU per 8 bytes, so it only wins below ~40 bytes.

### Validation before dispatch

The authority's flags and the 32-byte authority compare run once, before any instruction is dispatched. A fresh buffer's authority is all zeros, and a zero stored authority never equals a signer's key, because the zero key has no private key. So claiming is dispatched from the compare's mismatch branch: only a Write (4+ bytes) gets there, it checks all four words of the stored authority are zero (so a different signer can't take over a claimed buffer), stores the signer's key and jumps into the normal Write path.

Compared with one compare per path, this cut the program from 1,024 to 936 bytes, and Assign and Close by 1 CU each. Making Close empty data then cut it to 928 bytes and Close to 34 CU. Then two more changes cut it to 832 bytes and Close to 29 CU. The error exits became a ladder of `add64 r0, 1` falling into one `exit` (`r0` is still 0 on every error path). And Close stopped clearing the data length and owner (I6). Dropping Init's buffer-signer check (A1) then cut it to 816 bytes.

Then Init was folded into Write as a claim, and Assign moved from `[key][2]` to a short instruction with the key as account 2, so no instruction but Write carries a tag. That cut the program to 784 bytes. Write is unchanged at 31 + copy. The claiming first Write costs 39 + copy, against Init's 36 + copy. Finally the error codes were renumbered without gaps (the unused 5 and 6 cost one instruction each in the exit ladder), a Write tag below 32 joined "out of bounds", and Assign took all of 1–3 bytes, which dropped the "malformed" error altogether: 752 bytes, and Assign at 40 CU (38 before the redesign, since it now checks the account count and loads the key through an account pointer). Assign is a rare, one-off instruction.

### Why each Write instruction is needed

| Instrs | Purpose | Why it can't be cheaper |
|---|---|---|
| 1 | load `len` | needed for the end pointer, the length check and `n` |
| 2 | `end = r2 + len` | no 3-operand add |
| 1 | load tag `[end-4]` | offset and lower bound in one load |
| 2 | `align8(end + 32)` | `len` is client-controlled, so alignment can't be assumed |
| 1 | load `ptr[1]` | walking from `data_len` instead needs an account-count check (+2) |
| 2 | flags `== 0x0101ff` | one 4-byte load covers dup, signer, writable and executable |
| 12 | 32-byte authority compare | 4 × (2 loads + 1 branch). sBPF has no wider loads; an XOR/OR accumulator costs 16; `sol_memcmp_` costs ≥ 10 + setup. Shared by every instruction: a claim branches off its mismatch path |
| 1 | `len >= 4` | routes Close and Assign away; without it, `n` goes negative |
| 1 | `tag >= 32` | the lower bound that protects the authority |
| 1 | load `data_len` | |
| 1 | `n = len - 4` | `sol_memcpy_` needs `n` in r3 |
| 2 | `tag + n`, `jgt` | the bias in the tag removes the `-32` |
| 2 | `dst = r1 + tag + 96` | the data region starts 96 bytes into the account record; the tag bias can only absorb one of the two constants |
| 2 | `call`, `exit` | `src = r2` needs no setup; `r0 = 0` comes from the syscall |

### Options deliberately not taken

| Idea | Saving | Why not |
|---|---|---|
| Require each authority's first 8 bytes to be non-zero, so the zero tests read one word | claim −5, Assign −3 | Changes which keys are accepted (practically unreachable at ~2^64 work, but still a semantic change) |
| Assign as `[key: 32]` with no account (32 bytes of data) | Assign −3 or so | A 28-byte Write plus its tag is also 32 bytes, so a client sending one would silently reassign the buffer to a garbage key |
| Drop the bounds check | Write −3 | Data loss on non-direct-mapping layouts |
| Owner check on the buffer (H1) | — | Costs CU on every instruction for no reachable state change |

## 8. Residual risk

- **Firedancer conformance** for SIMD-0321/0449 and the region-end fault (H2) was reasoned about, not tested. There's no Firedancer build here.
- **txv1** isn't active on mainnet or in agave 4.4.1. v1 transactions are verified for size against Kit/web3.js serialization only, not executed.

## 9. sigmabuffer

The smallest buffer program, 456 bytes. One authority is fixed at build time (`authority.s`, four little-endian u64 words of its key), so anyone can deploy their own copy. The account holds only payload, and nothing needs initializing. There are no discriminators:
- `[bytes][offset: u32]` writes `bytes` to `data[offset..]`;
- empty data closes, and so does anything shorter than the 4-byte offset.

Every error is `Custom(1)`.

### Invariants

| # | Invariant | Enforced by |
|---|---|---|
| S1 | Only the baked-in key, as a writable, non-executable signer, can Write or Close | 4-byte flags compare at `ptr[1]`; its key compared with 4 `lddw` immediates. This runs before anything else |
| S2 | Every byte written lands inside `data[0 .. data_len]` | unsigned `offset + n <= data_len`, where `offset < 2^32` and `n < 2^32`, so no overflow |
| S3 | Close moves every lamport from the buffer to the authority and nothing else | `authority += buffer; buffer = 0`. A duplicate authority (same account) would write 2L and is rejected by the runtime (`UnbalancedInstruction`). A buffer the program doesn't own can't be debited (`ExternalAccountLamportSpend`) |
| S4 | An unconfigured build is inert | The committed `authority.s` is the zero key, which has no private key. `sigma-build.mjs` refuses the zero key and mismatched keypairs, and writes its key to a temp copy, never the committed file. A test checks the committed file still holds the zero key |
| S5 | Fewer than 2 accounts, or duplicates, can never be misparsed | as I7 |

**Why Close doesn't clear the account.** It leaves the data, length and owner in place. The runtime deletes any account with 0 lamports at the end of the transaction. Within the same transaction, someone could fund it again, and it would survive as a program-owned buffer holding the old data. That data was already public, and only the authority can write to the account, so nothing is exposed or gained. With no stored state, there is no Initialize to front-run, no re-initialization, and no Assign to misuse.

The baked-in key can be a PDA, in which case only its program can sign, through CPI. That's a deployment choice, not a bypass.

Notes from the independent review of the earlier format. Nothing exploitable was found, and these notes still apply:
- **Any account the deployment owns counts as a buffer.** If someone creates one, the authority's Close collects its rent. That's the single-owner model working as designed.
- **Some calls succeed without changing anything.** A zero-byte Write at an in-range offset succeeds on any account. So does Close on an empty, zero-lamport account the program owns. Only the authority can send either. An `Ok` is not proof that a buffer existed.

### Assurance

| Layer | Result |
|---|---|
| 5 Mollusk tests (`src/sigma.rs`) | Write, exact-end and one-past-end bounds (including zero-byte writes), Close with 0–3 bytes, wrong signer, missing signature, the zero-key default build, pinned CU; on 3 runtime layouts. The tests build the program from source with a test key, so they always test the current source |
| Differential fuzzer | Agrees with a reference model on 2,000,000 cases. Coverage: 0–3 accounts, duplicates, every flag combination, foreign/system/executable owners, one-byte-off and partially-zero attacker keys, boundary and overflow offsets, data shorter than the offset |
| Mutation testing (`scripts/mutate.py sigmabuffer`) | 55 mutants, including a bit flip in each word of the baked-in key. All killed except the same 2 equivalent ones |
| e2e | Built by `sigma-build.mjs` for the test signer. 100 KB upload, self-heal, verify and close (v0 and legacy), plus a Write signed by another key rejected without changing the buffer |

### Compute units

| Instruction | CU | Breakdown |
|---|---|---|
| Write | 30 + `sol_memcpy_` (40 for 1 KB, 46 for 4 KB) | 7 prologue, 2 flags, 12 key compare (each `lddw` costs 1), 1 length check that also routes Close, 6 bounds and destination, `call`, `exit`. Comparing 4-byte words against 32-bit immediates would take 16 for the key |
| Close | 28 | the 22 checks, then 5 to move lamports, and `exit` |
