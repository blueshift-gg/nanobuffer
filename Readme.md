# nanobuffer

Write your Solana program as if transactions had no size limit.

A transaction carries about 1 KB of instruction data (4 KB with version 1). An account holds 10 MB. nanobuffer puts your data in an account when it doesn't fit, and your program reads it with one line either way.

```ts
const nano = new NanoBuffer({ rpc, unitPrice: 1_000 }); // priority fee, in micro-lamports per compute unit; omit for none

await nano
    .write(proof, (data) => [
        { programAddress: VERIFIER, accounts: data.accounts, data: Uint8Array.from([...hash, ...data.bytes]) },
    ])
    .send([signer]);
```

```rust
let proof = Data::from_instruction(inline, accounts)?;
if solana_sha256_hasher::hash(&proof).as_ref() != expected {
```

If the proof fits the transaction, it travels inline. If not, it is written to a buffer account first, and your instruction and the buffer's close go in one transaction, so the deposit comes back. That example is whole in [`examples/ts/write.ts`](examples/ts/write.ts) and [`examples/rust/nanobuffer`](examples/rust/nanobuffer/src/lib.rs).

```bash
npm i @blueshift-gg/nanobuffer @solana/kit
cargo add nanobuffer
```

You don't need it to deploy a program (the loader has its own buffers), for data that always fits a transaction, or for a small value where the latest write must win: that is [doppler](https://github.com/blueshift-gg/doppler).

## Two programs

| | nanobuffer | sigmabuffer |
|---|---|---|
| Deployed at | `Buffer3k6hFxooeC7KURTBGgbqxdMaFZfDtuiSpfmk1f` | wherever you deploy your copy |
| Who can write an account | its authority, stored in its first 32 bytes | the one key compiled into your copy |
| Use it for | data your program verifies itself | data trusted because of who published it |

A nanobuffer's authority is who can change or close it now, like a loader buffer's. It doesn't say who wrote the bytes: anyone can fill a buffer and assign it to any key.

## In your program

```rust
let proof = Data::from_instruction(inline, accounts)?;
```

`inline` is the rest of your instruction data and `accounts` the accounts after your own. No accounts: the data is `inline`. Exactly `[buffer]` and nothing inline: it is the buffer's. Anything else is `InvalidArgument`. It derefs to the bytes.

A buffer alone:

```rust
let buffer = NanoBuffer::from_account_view(buffer)?;
```

`buffer.data()` and `buffer.authority()`. The only check is that nanobuffer owns the account.

**Over several transactions** the authority could rewrite the bytes in between. So the writer assigns the buffer to a PDA of your program (`nano.assign`), your program records the buffer's address at its first step, and reads with:

```rust
let proof = buffer.frozen(holder.address())?;
```

When done it hands the buffer back, so the writer can close it for the deposit:

```rust
NanoBuffer::assign_signed(buffer, holder, writer, &[Signer::from(&seeds)])
```

**Data someone publishes** (a keeper, a backend) goes in your own sigmabuffer, where the owner is the whole check:

```rust
let table = SigmaBuffer::from_account_view(buffer, &MY_SIGMABUFFER)?;
```

**CPI:** `NanoBuffer::write`, `close`, `assign`, and `SigmaBuffer::write`, `close`, each with a `_signed` twin for a PDA. **Anchor:** `nanobuffer::parse(buffer.owner, &bytes)?` returns the authority and the data.

## In your client

```ts
const rpc = createSolanaRpc(process.env.RPC_URL ?? "https://api.devnet.solana.com");
const nano = new NanoBuffer({ rpc, unitPrice: 1_000 });
```

Every call returns an operation. `.send([signer])` carries it out and resolves once confirmed; the other method takes it apart for your own transaction. The first signer is the buffer's authority and the last one pays; one signer does both.

| Call | `.send` resolves to | Taken apart |
|---|---|---|
| `nano.write(data, (data) => instructions)` | your transaction's signature | `.transactions([signer])` |
| `nano.write(data, { seed })` | the buffer, which stays open | `.transactions([signer])` |
| `nano.close(buffer)` | | `.instructions([signer])` |
| `nano.assign(buffer, newAuthority)` | | `.instruction([signer])` |
| `nano.read(address)` | the data, or `null` (no `.send`) | |
| `nano.list(authority)` | what the key has open, with deposits (no `.send`) | |

Options: `rpc`, `unitPrice`, `version` (`1` by default; `0` for 1232-byte transactions and wallets that can't sign version 1) and `concurrency` (10). `nano.options` is public, so you can follow the fee market.

### Publishing

Without a callback the buffer stays open for programs to read. With a `seed` it is one account at a fixed address:

```ts
const buffer = await nano.write(table, { seed: "table" }).send([signer]);
```

Writing again under the same seed sends only the chunks that changed. Three things to know: only one transaction is atomic, so an update of several chunks can be read half done; nothing orders writes, so one that lands late overwrites a newer one; and data of another size closes and recreates the account, which for a moment doesn't exist.

### When it goes wrong

`send` is a loop over the same steps you can call yourself: read the buffer account, get the transactions still needed, sign them (one call to the signer per 150), send, read again. So a first run, a retry and a resume after a crash are the same thing: **run the same call again**. The seed is the job's key, and by default it comes from the data's sha256.

Before anything is spent, the last transaction is built and must fit, the program must be on the cluster, and the payer must cover the deposit and fees. If your own instructions fail, the buffer is closed and the deposit comes back. A `BufferError` carries `reason`, `address`, `seed`, `deposit` and `cause`:

| `reason` | What happened |
|---|---|
| `create` | the buffer wasn't created; nothing is held |
| `incomplete` | chunks are missing, and three batches in a row landed nothing; the buffer holds its deposit |
| `send` | your transaction failed; the buffer was closed, unless the message says otherwise |
| `size` | an account of another size is at that address and couldn't be closed |

A process killed midway can't clean up, and the chain doesn't record why an account exists. So list, and close what you choose:

```ts
const open = await nano.list(signer.address);
await nano.close(...open.map((b) => b.address)).send([signer]);
```

### The steps, yourself

```ts
let plan = await write.transactions([signer]);
while (plan.transactions.length) {
    await client.sendTransaction(plan.transactions[0]!); // the first goes alone: it may be the create
    await Promise.allSettled(plan.transactions.slice(1).map((transaction) => client.sendTransaction(transaction)));
    plan = await write.transactions([signer]);
}
await client.sendTransaction(plan.last!);
```

`transactions` reads the chain and returns what this write still needs: `address`, `deposit`, `chunks`, `transactions` and `last` (your instructions and the close). They are Kit transaction messages, so you can add instructions, simulate, or hand them to a sponsor. For web3.js or any other sender, pass `transport` in place of `rpc` ([`web3js.ts`](examples/ts/web3js.ts)).

### What it does not do

- Order writes, version data, or make an update of several transactions atomic.
- Close anything you didn't pass to `close`, or tell an abandoned write from published data.
- Keep state outside the chain, or hand back signed transactions after an error: a rerun asks the signer again for what is missing.
- Guard an inline send: run it twice and it sends twice. After a buffer, the last transaction closes it, so it can land only once.
- Check the balance or the program when you use a `transport`.

## Your own sigmabuffer

One transaction deploys a copy with your key compiled in. No toolchain is needed.

```ts
const sigma = await SigmaBuffer.deploy({ authority: signer.address }, { rpc }).send([signer]);
```

`authority` is the only key that can ever write to or close the program's buffers; it doesn't sign the deploy. The deployer signs, pays `SIGMABUFFER_DEPOSIT` and keeps the upgrade authority unless you pass `upgradeAuthority` or `immutable: true`. `.instructions([signer])` returns the raw instructions and the program's address. Later:

```ts
const again = new SigmaBuffer(sigma.program, { rpc });
```

It has the same `write`, `close`, `read` and `list`. With the toolchain: `yarn build:sigma <PUBKEY or keypair.json>`, then `solana program deploy deploy/sigmabuffer-<PUBKEY>.so`.

## The programs

Both are hand-written sBPF assembly (SBPFv3), and rely on two runtime features active on mainnet: [SIMD-0321](https://github.com/solana-foundation/solana-improvement-documents/blob/main/proposals/0321-vm-r2-instruction-data-pointer.md) and [SIMD-0449](https://github.com/solana-foundation/solana-improvement-documents/blob/main/proposals/0449-direct-account-pointers-in-program-input.md). A local validator needs both. [AUDIT.md](AUDIT.md) has the invariants, the review and why each instruction is there.

### nanobuffer, the shared program

- **Write**: Write data at any offset. The first Write to a freshly created buffer claims it for the signer.
- **Assign**: Assign buffer authority to another address.
- **Close**: Close the buffer and return its lamports to the authority.

##### Accounts

| # | Account | Flags |
|---|---------|-------|
| 0 | buffer | writable |
| 1 | authority | writable signer |
| 2 | new authority | Assign only |

Buffer data layout: `[authority: 32][payload ...]`.

##### Instructions

Instructions are told apart by the length of their data. Only Write carries a **tag**, a u32 LE in its last 4 bytes:

| Instruction | Data | Notes |
|-------------|------|-------|
| Close | empty | all lamports to the authority; the runtime deletes the account at the end of the transaction |
| Assign | 1 to 3 bytes (any values) | the new authority is account 2; zero key rejected |
| Write | `[bytes][tag: u32]` | `tag >= 32` is the absolute account-data offset (`payload offset + 32`); `bytes` go to `data[tag..]` and must fit inside the account |

There is no Initialize. A freshly created buffer is all zeroes, and nobody can sign as the all-zero key, so a Write from a signer who doesn't match a zero authority claims the buffer: it stores the signer's key, then writes. The buffer doesn't need to sign, so buffers can live at `createWithSeed` addresses. Create the buffer and send its first Write in the same transaction, as the SDK does: in between, anyone could claim it. Assign refuses the zero key, or anyone's next Write could claim the buffer.

Making Write's tag the absolute offset folds the offset and the bound that protects the authority into one load and one compare, and putting it last lets the copy read straight from the start of the instruction data.

Instruction data can be any length (1232-byte transactions, 4096-byte version 1 ones and beyond).

##### Errors

| Code | Meaning |
|------|---------|
| 1 | authority is not a writable signer |
| 2 | signer is not the buffer authority |
| 3 | Assign: no new authority account |
| 4 | write is outside the buffer's data (a tag below 32, or past the end) |
| 5 | Assign: new authority is the zero key |

##### Compute units

| Instruction | CU |
|-------------|----|
| First Write, claiming the buffer (1 KB) | 49 |
| Write (1 KB) | 41 |
| Write (4 KB, txv1) | 47 |
| Write (64 KB) | 291 |
| Assign | 40 |
| Close | 29 |

The signer is checked against the stored authority once, before dispatch. A claim branches off that check's mismatch path, so it costs 3 CU more for each leading all-zero 8-byte word of the authority key, which the SDK accounts for. Write costs 31 instructions plus `sol_memcpy_` (`max(10, len / 250)`). See [AUDIT.md](AUDIT.md) for why each instruction is necessary, and for the security review.

### sigmabuffer, your own deployment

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

## Development

Needs Node, Yarn, Rust (tested with 1.98.1), the Solana CLI with `cargo-build-sbf`, and [sbpf](https://github.com/blueshift-gg/sbpf) 0.3.1 exactly (`cargo install --locked sbpf --version 0.3.1`); with another version, or none on `PATH`, the sigmabuffer tests failed for us.

```bash
yarn install
sbpf build && cargo test --release     # both programs on Mollusk, the fuzzer, the Rust crate and examples
yarn test                              # the SDK: transaction sizes for versions 0 and 1; the embedded sigmabuffer
SIGNER=key.json yarn validator         # a local validator with both programs and the example verifier; it funds SIGNER
SIGNER=key.json yarn test:e2e          # in another terminal: everything above, against it
node scripts/check-docs.mjs            # every code sample in the docs is a line of a compiled example
```

`SIGNER` is a keypair file for tests; make one with `solana-keygen new -o key.json`. Longer fuzz runs: `FUZZ_CASES=2000000 cargo test --release fuzz`. Mutation testing: `scripts/mutate.py nanobuffer`.

The website is [blueshift-gg/nanobuffer-frontend](https://github.com/blueshift-gg/nanobuffer-frontend). `yarn deploy` and `yarn finalize` deploy nanobuffer and drop its upgrade authority. Pushing a `v*` tag publishes the crate and the npm package.

MIT. See [LICENSE](LICENSE).
