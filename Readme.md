# nanobuffer

Temporary data buffers for Solana programs: proofs, signature sets, bytecode, any payload too big for one transaction. Fill a buffer in parallel, have your program read it, then close it and take the rent back.

## Features

nanobuffer is hand-written sBPF assembly with _parallel broadcast, optimal instruction size, self-healing uploads and priority fee support_. It comes in two variants:

| | **nanobuffer** | **sigmabuffer** |
|---|---|---|
| Deployed at | `Buffer3k6hFxooeC7KURTBGgbqxdMaFZfDtuiSpfmk1f` | wherever you deploy it |
| Authority | per buffer, stored in its first 32 bytes; transferable | one key, baked in at build time |
| Instructions | Write, Assign, Close | Write, Close |
| Write (1 KB / 4 KB) | **41 / 47 CU** | **40 / 46 CU** |
| Close | 29 CU | 28 CU |
| Account data | `[authority: 32][payload]` | `[payload]` |
| Size | 752 bytes | 456 bytes |
| Source | `src/nanobuffer/nanobuffer.s` | `src/sigmabuffer/sigmabuffer.s` |

**nanobuffer** is the shared program: one canonical address, with each buffer's authority stored in the account. **sigmabuffer** is yours alone: you deploy your own copy with one key baked in, and its accounts hold nothing but your bytes.

### Runtime requirements

Both programs rely on two runtime features that are active on mainnet:

- [SIMD-0321](https://github.com/solana-foundation/solana-improvement-documents/blob/main/proposals/0321-vm-r2-instruction-data-pointer.md): `r2` points at the instruction data.
- [SIMD-0449](https://github.com/solana-foundation/solana-improvement-documents/blob/main/proposals/0449-direct-account-pointers-in-program-input.md): account pointers are serialized after the program id.

Make sure any cluster you deploy to (including a local test validator) has both enabled. Both programs are built as SBPFv3.

### nanobuffer

- **Write**: Write data at any offset. The first Write to a freshly created buffer claims it for the signer.
- **Assign**: Assign buffer authority to another address.
- **Close**: Close the buffer and return its lamports to the authority.

#### Accounts

| # | Account | Flags |
|---|---------|-------|
| 0 | buffer | writable |
| 1 | authority | writable signer |
| 2 | new authority | Assign only |

Buffer data layout: `[authority: 32][payload ...]`.

#### Instructions

Instructions are told apart by the length of their data. Only Write carries a **tag**, a u32 LE in its last 4 bytes:

| Instruction | Data | Notes |
|-------------|------|-------|
| Close | empty | all lamports to the authority; the runtime deletes the account at the end of the transaction |
| Assign | 1 to 3 bytes (any values) | the new authority is account 2; zero key rejected |
| Write | `[bytes][tag: u32]` | `tag >= 32` is the absolute account-data offset (`payload offset + 32`); `bytes` go to `data[tag..]` and must fit inside the account |

There is no Initialize. A freshly created buffer is all zeroes, and nobody can sign as the all-zero key, so a Write from a signer who doesn't match a zero authority claims the buffer: it stores the signer's key, then writes. The buffer doesn't need to sign, so buffers can live at `createWithSeed` addresses. Create the buffer and send its first Write in the same transaction, as the SDK does: in between, anyone could claim it. Assign refuses the zero key, or anyone's next Write could claim the buffer.

Making Write's tag the absolute offset folds the offset and the bound that protects the authority into one load and one compare, and putting it last lets the copy read straight from the start of the instruction data.

Instruction data can be any length (legacy 1232-byte transactions, 4096-byte txv1 and beyond).

#### Errors

| Code | Meaning |
|------|---------|
| 1 | authority is not a writable signer |
| 2 | signer is not the buffer authority |
| 3 | Assign: no new authority account |
| 4 | write is outside the buffer's data (a tag below 32, or past the end) |
| 5 | Assign: new authority is the zero key |

#### Compute units

| Instruction | CU |
|-------------|----|
| First Write, claiming the buffer (1 KB) | 49 |
| Write (1 KB) | 41 |
| Write (4 KB, txv1) | 47 |
| Write (64 KB) | 291 |
| Assign | 40 |
| Close | 29 |

The signer is checked against the stored authority once, before dispatch. A claim branches off that check's mismatch path, so it costs 3 CU more for each leading all-zero 8-byte word of the authority key, which the SDK accounts for. Write costs 31 instructions plus `sol_memcpy_` (`max(10, len / 250)`). See [AUDIT.md](AUDIT.md) for why each instruction is necessary, and for the security review.

### sigmabuffer

The smallest buffer program: one authority fixed when you build it, nothing in the account but your data, and no discriminators. Anyone can deploy their own copy:

```bash
yarn build:sigma <PUBKEY or keypair.json>      # -> deploy/sigmabuffer-<PUBKEY>.so
solana program deploy deploy/sigmabuffer-<PUBKEY>.so
```

The committed `src/sigmabuffer/authority.s` is the zero key, which nobody can sign for, so a plain `sbpf build` never produces a live program. The build script refuses the zero key, and checks that a keypair file's public half matches its secret half.

| # | Account | Flags |
|---|---------|-------|
| 0 | buffer | writable, owned by your deployment (create it with the System Program; nothing to initialize) |
| 1 | authority | writable signer, the baked-in key |

| Instruction | Data | Notes | CU |
|-------------|------|-------|----|
| Write | `[bytes][offset: u32]` | `bytes` go to `data[offset..]` and must fit inside the account | 30 + memcpy (40 for 1 KB, 46 for 4 KB) |
| Close | empty | all lamports to the authority; the runtime deletes the account at the end of the transaction | 28 |

Data shorter than the 4-byte offset carries no Write, so it closes. There is one error, `Custom(1)`: not the authority, not a writable signer, or a write past the end of the buffer.

## Installation

To use `nanobuffer`, you'll need to have the following installed:

- [Node.js](https://nodejs.org/)
- [Solana CLI](https://docs.solana.com/cli/install-solana-cli-tools)
- [Yarn](https://yarnpkg.com/getting-started/install)
- [sbpf](https://github.com/blueshift-gg/sbpf) (assembler) and Rust (for the Mollusk tests)

### Clone the Repository

```bash
git clone https://github.com/blueshift-gg/nanobuffer.git
cd nanobuffer
```

### Install Dependencies

```bash
yarn install
```

## SDK

Two framework-agnostic TypeScript packages, built on `@solana/codecs`. Every builder returns a Kit `Instruction`, which both `@solana/kit` and `@solana/web3.js` v3 accept as-is.

| Package | Source | For |
|---|---|---|
| `@blueshift-gg/nanobuffer` | `sdk/ts/nanobuffer` | the shared program |
| `@blueshift-gg/sigmabuffer` | `sdk/ts/sigmabuffer` | your own deployment, including deploying it from the SDK |

Both share `sdk/ts/core.ts`, which each package bundles. `yarn build:sdk` builds both into `sdk/ts/*/dist`.

```ts
import { NanoBuffer } from "@blueshift-gg/nanobuffer";

const buf = await NanoBuffer.create(data, { authority: signer, version: 1 });
await buf.upload({ send, read });   // create, write in parallel, resend what's missing, check the sha256
// ... your program reads buf.address ...
await send(buf.close());            // deposit back to the authority
```

`upload` works with any client through two functions you pass in:
- `send(plan)` signs and sends one transaction, and resolves once it has landed. Failures are fine: missing writes are sent again.
- `read(address)` returns the account's data, or null if it doesn't exist.

It creates the account (or picks up where an earlier upload stopped, if the account exists), sends every write at once, then reads the account back and resends whatever is missing, up to `rounds` times (default 5). Finally it checks the account's sha256 against your data. The deposit defaults to `rentExemption(size)`, mainnet's formula; pass `rent` to use your RPC's `getMinimumBalanceForRentExemption` instead. `concurrency` caps the transactions in flight, and `onProgress` reports how many are still missing.

`SigmaBuffer` is the same, with your `programAddress`: `await SigmaBuffer.create(data, { authority, programAddress })`.

#### The pieces `upload` uses

Both planners extend `BufferPlanner`, which:
- shards the data so every transaction is filled to the byte for the chosen format (`"legacy"`, `0`, or `1` for 4096-byte txv1);
- requests the exact compute units each transaction consumes;
- sets a loaded-accounts-data limit, rounded up to the 32 KiB page the cost model charges for, instead of the 64 MiB default.

For legacy/v0 these limits are Compute Budget instructions inside `plan.instructions`. For v1 they're in `plan.config`.

- `createAccount(lamports)`: creates the account with the first shard written (in nanobuffer, that write claims it).
- `writes()`: one Write per remaining shard, to send in parallel.
- `missingShards(accountData)`, `shardWrite(i)` and `pendingWrites(accountData)`: what hasn't landed yet, for resending.
- `verify(accountData)`: compares the sha256 of the account's payload with the sha256 of the input (Web Crypto, no dependency).
- `NanoBuffer` also has `assign(newAuthority)`; both have `close()`.

Use these directly to control signing yourself. The website does, so that one wallet approval signs the create and the first writes together, and it rebroadcasts the same signed transactions until their blockhash expires.

### Buffer addresses

By default a buffer lives at a `createWithSeed` address: the System Program derives it from the authority, a seed and the program, so there is no buffer keypair to sign or keep. `create()` picks a random 12-character seed unless you pass `seed`, and `buf.seed` gives it back, so you can find the same buffer again later (the website uses this to resume an interrupted upload). To use a keypair instead, pass it as `buffer` to the constructor.

nanobuffer's first Write claims the buffer without the buffer's signature, which is what makes seeded buffers possible. Always create a nanobuffer buffer and send its first Write in the same transaction, as `createAccount()` does: in between, anyone could claim it with their own key and close it for the deposit (AUDIT.md, A1).

### Deploying a sigmabuffer without a toolchain

`getSigmaBufferProgram(authority)` returns sigmabuffer's bytecode with your key compiled in, with no `sbpf` needed. The SDK embeds one build made with a placeholder key, and the function swaps that key's four `lddw` immediates for yours. A test checks the result is byte-identical to `sbpf build` for random keys. Regenerate the embedded build with `yarn build:sigma-template` after changing `sigmabuffer.s`.

`getSigmaBufferDeployment` plans the upgradeable-loader deploy as one transaction (it fits a legacy one): create, initialize and fill the loader buffer, create the program account and deploy. Nothing depends on an earlier transaction, so wallets can simulate it before signing.

Two keys are involved, and they can differ:

- `authority`: the program's only writer, compiled into it. It's just an address and never signs the deploy, so it can be a key that lives on a server.
- `deployer`: signs and pays for the deploy, and keeps the upgrade authority, so it can close the program later and recover its deposit. Pass `upgradeAuthority` to hand that to another address in the same transaction, or `immutable: true` to drop it so the program can never change.

By default the program and the loader's buffer live at addresses derived from `deployer` (`createAccountWithSeed`), so `deployer` is the only signer. Pass `program` and `loaderBuffer` keypairs to deploy at a keypair's address instead. `getSigmaBufferAuthority(bytes)` reads the writer back out of a deployed program's bytecode.

```ts
const d = await getSigmaBufferDeployment({ authority: writerAddress, deployer: wallet, rent });
for (const instructions of d.transactions) await send(instructions); // in order
```

### With Kit

A `send` and `read` for `upload`:

```ts
const send = async (plan) => {
    const { value: latestBlockhash } = await rpc.getLatestBlockhash().send();
    const message = pipe(
        createTransactionMessage({ version: 1 }),
        (m) => setTransactionMessageFeePayerSigner(signer, m),
        (m) => setTransactionMessageLifetimeUsingBlockhash(latestBlockhash, m),
        (m) => (plan.config ? setTransactionMessageConfig(plan.config, m) : m),
        (m) => appendTransactionMessageInstructions(plan.instructions, m),
    );
    await sendAndConfirm(await signTransactionMessageWithSigners(message), { commitment: "confirmed" });
};
const read = async (address) => {
    const account = await fetchEncodedAccount(rpc, address, { commitment: "confirmed" });
    return account.exists ? account.data : null;
};
```

### With web3.js v3

```ts
const plan = buf.close();
const message = new TransactionMessage({
    payerKey: new PublicKey(signer.address),
    instructions: plan.instructions,   // Kit instructions, accepted directly
    recentBlockhash: blockhash,
    transactionConfig: plan.config,    // v1 only
}).compileToV0Message();
const tx = new VersionedTransaction(message);
await tx.sign([signer], { lastValidBlockHeight });
await connection.sendRawTransaction(tx.serialize());
```

### Using a buffer from your program (Rust)

Two small `no_std` crates for pinocchio programs, `nanobuffer` and `sigmabuffer` (in `sdk/rust`, soon on crates.io). They are zero-copy and never allocate.

- **Read:** `from_account_view` borrows the buffer zero-copy and checks it in the same call. `NanoBuffer::from_account_view(account, &authority)` checks that nanobuffer owns it and that `authority` is its authority: anyone can create a nanobuffer buffer, so the authority is what makes it yours. `SigmaBuffer::from_account_view(account, &program_id)` checks that your program owns it, which is the whole check, since only your key can write. Then `data()` gives the bytes (and `authority()` the key, for nanobuffer).
- **`from_account_view_unchecked`** is `unsafe` and skips every check, borrow tracking included, like pinocchio-token's. Use it only when you have already checked the account.
- **Write, assign, close** by CPI. Write data is `[bytes][u32 tag]`, so `write` takes your bytes followed by 4 spare bytes (`TAG`) and fills in the tag in place. In both programs the first write to a fresh buffer is a plain write (in nanobuffer it also claims the buffer).
- **`write_raw`** takes data that already ends in its tag, such as a slice of your own instruction data, and passes it through read-only, with no copy. It refuses anything shorter than the tag, which nanobuffer would read as another instruction.
- **`NanoBuffer::assign(buffer, authority, new_authority)`** hands a nanobuffer buffer to another key.

```rust
let buf = NanoBuffer::from_account_view(buffer, &MY_AUTHORITY)?;
if buf.data() != b"gm" {
    return Err(ProgramError::InvalidAccountData);
}

// sigmabuffer: only your key can write, so the owner check is the whole check
let buf = SigmaBuffer::from_account_view(buffer, &MY_SIGMABUFFER)?;

// By CPI: the data is the bytes plus 4 spare bytes
NanoBuffer::write(buffer, authority, 0, &mut *b"g\0\0\0\0")?; // claims a fresh buffer
NanoBuffer::write(buffer, authority, 1, &mut *b"m\0\0\0\0")?;
NanoBuffer::close(buffer, authority)?; // drop any borrow of the buffer first
```

Complete example programs, in Rust and TypeScript, are in `examples/`. `cargo test examples` builds the Rust ones and runs them against both programs, along with a test program (`examples/rust/sdk-tests`) that drives every CPI helper.

## Testing

Program tests (Mollusk, no validator needed). These cover every instruction, every rejection path and large instruction data, across the current and legacy input layouts, for both programs. They also include a differential fuzzer against a reference model of each program, and print CU tables. The single-authority tests build the program from source with a test key (`sbpf` must be on `PATH`):

```bash
sbpf build && cargo test --release -- --nocapture
FUZZ_CASES=2000000 FUZZ_SEED=7 cargo test --release fuzz -- --nocapture   # long fuzz run, both programs
scripts/mutate.py nanobuffer   # mutation testing; also: scripts/mutate.py sigmabuffer
```

SDK tests (vitest). These check that every planned transaction's size matches what Kit and web3.js v3 actually serialize, for legacy, v0 and v1:

```bash
yarn test
```

End-to-end against a local validator (Kit and web3.js v3). `yarn validator` loads the canonical program at its real address, plus a sigmabuffer build for your signer (`SIGNER`, default `~/.config/solana/id.json`):

```bash
yarn validator        # in one terminal
yarn test:e2e         # in another
```

## Website

The website lives in its own repository, [blueshift-gg/nanobuffer-frontend](https://github.com/blueshift-gg/nanobuffer-frontend). With it, anyone can fill a nanobuffer buffer from their wallet and close it to reclaim the rent, or deploy their own sigmabuffer in the browser and upload to it.

## Deploying a sigmabuffer without a toolchain

`getSigmaBufferProgram(authority)` returns sigmabuffer's bytecode with your key compiled in, with no `sbpf` needed. The SDK embeds one build made with a placeholder key, and the function swaps that key's four `lddw` immediates for yours. A test checks the result is byte-identical to `sbpf build` for random keys. Regenerate the embedded build with `yarn build:sigma-template` after changing `sigmabuffer.s`.

`getSigmaBufferDeployment` plans the upgradeable-loader deploy as one transaction (it fits a legacy one): create, initialize and fill the loader buffer, create the program account and deploy. Nothing depends on an earlier transaction, so wallets can simulate it before signing.

Two keys are involved, and they can differ:

- `authority`: the program's only writer, compiled into it. It's just an address and never signs the deploy, so it can be a key that lives on a server.
- `deployer`: signs and pays for the deploy, and keeps the upgrade authority, so it can close the program later and recover its deposit. Pass `upgradeAuthority` to hand that to another address in the same transaction, or `immutable: true` to drop it so the program can never change.

By default the program and the loader's buffer live at addresses derived from `deployer` (`createAccountWithSeed`), so `deployer` is the only signer. Pass `program` and `loaderBuffer` keypairs to deploy at a keypair's address instead. `getSigmaBufferAuthority(bytes)` reads the writer back out of a deployed program's bytecode.

```ts
const d = await getSigmaBufferDeployment({ authority: writerAddress, deployer: wallet, rent });
for (const instructions of d.transactions) await send(instructions); // in order
```

### With Kit

A `send` and `read` for `upload`:

```ts
const send = async (plan) => {
    const { value: latestBlockhash } = await rpc.getLatestBlockhash().send();
    const message = pipe(
        createTransactionMessage({ version: 1 }),
        (m) => setTransactionMessageFeePayerSigner(signer, m),
        (m) => setTransactionMessageLifetimeUsingBlockhash(latestBlockhash, m),
        (m) => (plan.config ? setTransactionMessageConfig(plan.config, m) : m),
        (m) => appendTransactionMessageInstructions(plan.instructions, m),
    );
    await sendAndConfirm(await signTransactionMessageWithSigners(message), { commitment: "confirmed" });
};
const read = async (address) => {
    const account = await fetchEncodedAccount(rpc, address, { commitment: "confirmed" });
    return account.exists ? account.data : null;
};
```

### With web3.js v3

```ts
const plan = buf.close();
const message = new TransactionMessage({
    payerKey: new PublicKey(signer.address),
    instructions: plan.instructions,   // Kit instructions, accepted directly
    recentBlockhash: blockhash,
    transactionConfig: plan.config,    // v1 only
}).compileToV0Message();
const tx = new VersionedTransaction(message);
await tx.sign([signer], { lastValidBlockHeight });
await connection.sendRawTransaction(tx.serialize());
```

### Using a buffer from your program (Rust)

Two small `no_std` crates for pinocchio programs, `nanobuffer` and `sigmabuffer` (in `sdk/rust`, soon on crates.io). They are zero-copy and never allocate.

- **Read:** `from_account_view` borrows the buffer zero-copy and checks it in the same call. `NanoBuffer::from_account_view(account, &authority)` checks that nanobuffer owns it and that `authority` is its authority: anyone can create a nanobuffer buffer, so the authority is what makes it yours. `SigmaBuffer::from_account_view(account, &program_id)` checks that your program owns it, which is the whole check, since only your key can write. Then `data()` gives the bytes (and `authority()` the key, for nanobuffer).
- **`from_account_view_unchecked`** is `unsafe` and skips every check, borrow tracking included, like pinocchio-token's. Use it only when you have already checked the account.
- **Write, assign, close** by CPI. Write data is `[bytes][u32 tag]`, so `write` takes your bytes followed by 4 spare bytes (`TAG`) and fills in the tag in place. In both programs the first write to a fresh buffer is a plain write (in nanobuffer it also claims the buffer).
- **`write_raw`** takes data that already ends in its tag, such as a slice of your own instruction data, and passes it through read-only, with no copy. It refuses anything shorter than the tag, which nanobuffer would read as another instruction.
- **`NanoBuffer::assign(buffer, authority, new_authority)`** hands a nanobuffer buffer to another key.

```rust
let buf = NanoBuffer::from_account_view(buffer, &MY_AUTHORITY)?;
if buf.data() != b"gm" {
    return Err(ProgramError::InvalidAccountData);
}

// sigmabuffer: only your key can write, so the owner check is the whole check
let buf = SigmaBuffer::from_account_view(buffer, &MY_SIGMABUFFER)?;

// By CPI: the data is the bytes plus 4 spare bytes
NanoBuffer::write(buffer, authority, 0, &mut *b"g\0\0\0\0")?; // claims a fresh buffer
NanoBuffer::write(buffer, authority, 1, &mut *b"m\0\0\0\0")?;
NanoBuffer::close(buffer, authority)?; // drop any borrow of the buffer first
```

Complete example programs, in Rust and TypeScript, are in `examples/`. `cargo test examples` builds the Rust ones and runs them against both programs, along with a test program (`examples/rust/sdk-tests`) that drives every CPI helper.

## Testing

Program tests (Mollusk, no validator needed). These cover every instruction, every rejection path and large instruction data, across the current and legacy input layouts, for both programs. They also include a differential fuzzer against a reference model of each program, and print CU tables. The single-authority tests build the program from source with a test key (`sbpf` must be on `PATH`):

```bash
sbpf build && cargo test --release -- --nocapture
FUZZ_CASES=2000000 FUZZ_SEED=7 cargo test --release fuzz -- --nocapture   # long fuzz run, both programs
scripts/mutate.py nanobuffer   # mutation testing; also: scripts/mutate.py sigmabuffer
```

SDK tests (vitest). These check that every planned transaction's size matches what Kit and web3.js v3 actually serialize, for legacy, v0 and v1:

```bash
yarn test
```

End-to-end against a local validator (Kit and web3.js v3). `yarn validator` loads the canonical program at its real address, plus a sigmabuffer build for your signer (`SIGNER`, default `~/.config/solana/id.json`):

```bash
yarn validator        # in one terminal
yarn test:e2e         # in another
```

## Website

`web/` is a Vite + React app. With it, anyone can:
- fill a nanobuffer buffer with a file or some text from their wallet, then close it to reclaim the rent;
- deploy their own sigmabuffer in the browser, then upload to it.

It uses Wallet Standard wallets, and each batch of writes needs one wallet approval. On devnet and localnet it also offers a throwaway wallet funded by the faucet.

```bash
yarn web          # dev server; add ?cluster=localnet|devnet|mainnet
yarn web:build    # static files in web/dist, host anywhere
```

The site checks that nanobuffer is deployed on the chosen network, and blocks uploads with an explanation if it isn't.

## Deploying

- **nanobuffer:** `yarn deploy` deploys `deploy/nanobuffer.so` with `deploy/nanobuffer-keypair.json` as the program id. Put the `Buffer3k6…` keypair there first (`deploy/*-keypair.json` is gitignored). Once it's live and checked, `yarn finalize` drops the upgrade authority so it can never change.
- **sigmabuffer:** see [sigmabuffer](#sigmabuffer).

## Releasing

Pushing a `v*` tag publishes both crates (`nanobuffer`, `sigmabuffer`) to crates.io and both packages (`@blueshift-gg/nanobuffer`, `@blueshift-gg/sigmabuffer`) to npm, through trusted publishing (no tokens stored in GitHub). The tag must match every crate and package version; a version that's already published is skipped. An `npm-v*` tag publishes only the npm packages.

```bash
git tag v0.1.0 && git push origin v0.1.0
```

## Contributing

Contributions to `nanobuffer` are welcome! If you have any ideas for improvements or have found bugs, feel free to open an issue or submit a pull request.

## License

This project is licensed under the MIT License. See the [LICENSE](LICENSE) file for details.
