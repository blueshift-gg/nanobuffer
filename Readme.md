# nanobuffer

Write your Solana program as if transactions had no size limit.

A program has two inputs: instruction data, which a transaction limits to about 1 KB (4 KB with version 1 transactions), and accounts, which hold up to 10 MB. nanobuffer turns an account into an input, for two jobs.

**An argument of any size.** One call sends your instructions. If the argument fits the transaction, it travels inline. If not, it is uploaded to a buffer account first, and your instructions and the buffer's close go in one transaction, so the deposit comes back. Your program reads it with one line either way.

```ts
await sendWithArgument(client, proof, (argument) => [
    { programAddress: VERIFIER, accounts: argument.accounts, data: Uint8Array.from([...hash, ...argument.data]) },
]);
```

```rust
let proof = nanobuffer::argument(inline, accounts)?;
```

**Data you publish for programs to read.** One account at a fixed address that only you can write: `program` is your own copy of sigmabuffer, with your key compiled in. The first call creates the account; later calls send only the chunks that changed.

```ts
const buffer = await publish(client, "table", table, { program });
```

```rust
let data = nanobuffer::sigma::read(buffer, &MY_SIGMABUFFER)?;
```

## When you don't need it

- You are deploying a program: the loader has its own buffers (`solana program deploy`).
- You publish a small value and the latest write must win (a price, a rate): use [doppler](https://github.com/blueshift-gg/doppler), which orders writes by a sequence number. Nothing here orders writes.
- Your argument always fits a transaction and always will: plain instruction data is enough.

## Install

```bash
npm i @blueshift-gg/nanobuffer @solana/kit @solana/kit-plugin-rpc @solana/kit-plugin-signer   # your client
cargo add nanobuffer                         # your program
```

## Two programs

| | nanobuffer | sigmabuffer |
|---|---|---|
| Deployed at | `Buffer3k6hFxooeC7KURTBGgbqxdMaFZfDtuiSpfmk1f` | wherever you deploy your copy |
| Who can write an account | its authority, stored in its first 32 bytes | the one key compiled into your copy |
| The authority can change | yes: Assign hands the account to any key | never |
| In the TypeScript calls | the default | pass `program` |

On nanobuffer the authority is who can change or close an account now, like a loader buffer's. It doesn't say who wrote the bytes: anyone can fill a buffer and assign it to any key. When a program must know who published the data, that is sigmabuffer. The reads below are named for what they show.

## In your program

`argument` takes the rest of your instruction data and the accounts after your own. With no accounts, the argument is the inline bytes (which may be empty). With exactly `[buffer]` and nothing inline, it is the buffer's data. Any other shape is `InvalidArgument`, so nobody can supply both. [`examples/rust/nanobuffer`](examples/rust/nanobuffer/src/lib.rs) is a whole program built on it.

When a buffer is not an argument, pick the read by why your program trusts the bytes:

| Your program trusts the bytes because | Read with |
|---|---|
| it verifies them itself, in this instruction (a proof, a hash it knows) | `nanobuffer::read(buffer)` |
| it verifies them over several transactions, and they must not change in between | `nanobuffer::read_frozen(buffer, holder)` |
| of who published them (a keeper, a backend) | `nanobuffer::sigma::read(buffer, &MY_SIGMABUFFER)` |

Each returns the data without copying it, and fails with `IllegalOwner` if the account belongs to another program.

**Several transactions.** Between two of your transactions the authority can rewrite the buffer. To rule that out, the uploader assigns the buffer to a PDA of your program (`getAssignInstruction`), and your program records the buffer's address at its first step. From then on only your program can change it:

```rust
let proof = nanobuffer::read_frozen(buffer, holder.address())?;
```

When done, your program hands the buffer back, so the uploader can close it for the deposit:

```rust
let seeds = [Seed::from(b"hold".as_slice()), Seed::from(bump)];
Assign { buffer, authority: holder, new_authority: uploader }.invoke_signed(&[Signer::from(&seeds)])
```

**Anchor**, or any program without pinocchio's `AccountView`: `parse` takes the owner and the bytes, and returns the authority and the data. There is no one-line `argument` for Anchor yet.

```rust
let bytes = buffer.try_borrow_data()?;
let (_authority, proof) = nanobuffer::parse(buffer.owner, &bytes)?;
```

**Writing from a program.** `Write`, `Close` and `Assign` call nanobuffer by CPI, and `sigma::Write` and `sigma::Close` your own deployment; each has `invoke()` and `invoke_signed(&[Signer])`. A write copies its bytes next to their offset on the stack, 1,024 at a time, one CPI per chunk.

```rust
Write { buffer, authority, offset, bytes }.invoke()
```

## In your client

`client` is a Kit client with a payer and an RPC:

```ts
import { address, createClient } from "@solana/kit";
import { solanaRpc } from "@solana/kit-plugin-rpc";
import { signerFromFile } from "@solana/kit-plugin-signer";
import { sendWithArgument } from "@blueshift-gg/nanobuffer";

const client = await createClient()
    .use(signerFromFile(process.env.SIGNER!))
    .use(solanaRpc({ rpcUrl: process.env.RPC_URL ?? "https://api.devnet.solana.com" }));
```

The examples run as they are: [`send.ts`](examples/ts/send.ts), [`plan.ts`](examples/ts/plan.ts), [`publish.ts`](examples/ts/publish.ts), [`sigma.ts`](examples/ts/sigma.ts), [`web3js.ts`](examples/ts/web3js.ts).

There are three layers, and each is the one above with a step handed to you:

| Layer | Calls | You do |
|---|---|---|
| One call | `sendWithArgument`, `publish`, `closeBuffers` | nothing |
| Plan | `planSend`, `planUpload` | sign and send the transactions |
| Instructions | `getWriteInstruction`, `getCloseInstruction`, `getAssignInstruction` | build the transactions too |

### sendWithArgument

`sendWithArgument(client, data, options?, build)` calls `build(argument)` for your instructions, and resolves to whatever your client's `sendTransaction` resolves to. Append `argument.data` to your instruction's data and `argument.accounts` to its accounts, as above. For the example's instruction the argument travels inline up to 980 bytes (version 0) or 3,882 (version 1). In our test program `argument` costs 192 compute units against 178 for `read`.

Everything that can be checked is checked before anything is spent: the final transaction is built first and must fit. With a Kit client, the program must also be on the cluster, and a payer that cannot cover the deposit and fees is told how much is missing; a `Transport` has no way to ask.

After that, the only recovery you need is to run the same call again. The call is one loop: read the account, send what is still needed, read again. So a first run, a retry and a resume after a crash are the same thing. The buffer's address comes from the authority and the data's sha256, so a rerun finds the buffer and uploads only what is missing. If your data differs from run to run (a randomised proof), pass `seed` to name the buffer: a rerun then replaces what it holds.

If your own instructions fail, the buffer is closed, the deposit comes back, and their error is thrown as it is. If the upload itself gives up, the buffer keeps its deposit and the `UploadError` says so:

| `reason` | What happened | `cause` |
|---|---|---|
| `create` | the buffer wasn't created; nothing is held | the transaction's error, or the wallet's refusal |
| `incomplete` | chunks are missing, and three batches in a row landed nothing | the last error |
| `send` | your transaction failed, and so did closing the buffer | your transaction's error |
| `size` | an account of another size is at that address and couldn't be closed | the last error |

`error.address` is the buffer. A transaction that closes a buffer can land only once, so rerunning a call that failed cannot run your instructions twice. If only the reply was lost and the buffer is gone, the call resolves to `undefined` instead of failing. Two limits:

- A call that resolved is done. Calling again with the same data is a new upload and a new transaction, and your instructions run again.
- An inline argument has no such guard: it is an ordinary transaction. Run the call twice and it sends twice; whether that is safe is up to your program.

Don't run two calls for the same buffer at once: each resends what the other is writing, and with a named buffer a late write from one can overwrite the other's data.

What the one call does, in order, with nothing hidden:

1. **Look**: read the buffer account.
2. **Decide**: `upload.next(accountData)`, the transactions still needed.
3. **Sign**: one call to your signer per batch of up to 150.
4. **Send**, wait until each transaction is confirmed or its blockhash has expired, and look again.

When nothing is needed, your transaction goes out. A batch whose transactions expire is signed again, missing ones only; after three batches in a row that land nothing the call stops with `incomplete` instead of asking again. One key names the whole job: the buffer's address, which comes from the authority, the program and the seed. A plan is a pure function of the data and the options, so to carry on in another process or after a reload you keep the seed (or nothing, when it comes from the data) and plan again.

### publish

`publish(client, name, data, options?)` resolves to `{ address, authority, program? }`, which is what the instruction builders take. The address depends only on the authority, the name (at most 32 characters) and the program, so your program can hold it as a constant.

```ts
table[0]! ^= 1;
```

Publishing the changed table again sends one transaction. Two things to know:

- Only one transaction is atomic. An update of several chunks can be read half done.
- Nothing orders writes. One that lands late overwrites a newer one.

An account's size is fixed when it is created. Publishing data of another size closes the account and creates it again at the same address, so for a moment it doesn't exist. You can also patch bytes yourself:

```ts
await client.sendTransaction([getWriteInstruction({ ...buffer, offset: 0, bytes: new Uint8Array([7]) })]);
```

### Getting deposits back

An account holds its deposit until its authority closes it. A process killed mid-upload cannot clean up, and the chain doesn't record why an account exists: an unfinished upload and a published table look the same. So `findBuffers` lists them, with each account's address, size (on nanobuffer, your data plus the 32-byte authority) and deposit, and you choose what `closeBuffers` closes. It resolves to the sum of the deposits you passed:

```ts
const open = await findBuffers(client.rpc, { authority: client.payer.address });
const refunded = await closeBuffers(client, open);
```

### Options

`sendWithArgument` and `publish` take the same options.

```ts
    await publish(client, "table", table, {
        version: 0, // 1232-byte transactions, for wallets that can't sign version 1
        computeUnitPrice: 1_000n, // priority fee, in micro-lamports per compute unit
        concurrency: 20, // transactions being sent at once
        onProgress: ({ written, total }) => console.log(`${written} / ${total} bytes`),
    });
```

Also `authority` and `payer` (default: the client's payer) and `program` (your sigmabuffer). `version` defaults to `1`: about four times fewer transactions. `onProgress` also reports `missing`, the chunks not yet in place.

Every upload transaction asks for exactly the compute units it uses. The create carries the first write, because a nanobuffer account created without one could be claimed by anyone. It is a transfer, an allocate and an assign with seed, which also work on an address that already holds lamports.

### Wallets

Upload transactions are signed up to 150 at a time, in one call to the signer, so a wallet asks once per batch. The signer must accept several transactions per call: Kit's keypair signers do, and so does Wallet Standard's `solana:signTransaction`, but `@solana/react`'s wallet signers (8.7.0) refuse more than one. Not every wallet signs version 1 transactions; a wallet lists what it signs in `supportedTransactionVersions`, so pass `version` from there.

### Without a Kit client

Give any of the calls a way to send one transaction and a way to read an account, and pass `authority`:

```ts
const transport: Transport = {
    send: (transaction) => send(transaction.instructions),
    read: async (address) => (await connection.getAccountInfo(new PublicKey(address)))?.data ?? null,
};
```

### The plan layer

`planSend` returns what `sendWithArgument` would do: the upload, or `null` when the argument fits, and the final transaction. Each is a Kit transaction message, so you can add instructions, simulate, or hand it to a sponsor or a multisig.

`upload.next(accountData)` is the decision the one-call functions loop over: given what the account holds now, the transactions still needed. No account: the create and the writes. Partly filled: the writes still missing. Another size: the close. Complete: none.

```ts
    for (let todo; (todo = upload.next(await read())).length; ) {
        await client.sendTransaction(todo[0]!); // the first goes alone: it may be the create
        await Promise.allSettled(todo.slice(1).map((write) => client.sendTransaction(write)));
    }
```

```ts
await client.sendTransaction(transaction);
```

`planUpload(data, options)` is the upload alone, which is what `publish` carries out: `address`, `deposit`, `create`, `writes[]`, `close`, `missing(accountData)` and `next(accountData)`. Never send a nanobuffer create without a write in the same transaction. `NANOBUFFER_ERRORS` turns a custom error code into a message.

### What the SDK does not do

- It does not order writes, version data, or make a multi-transaction update atomic.
- It does not close anything you didn't pass to it, and it cannot tell an abandoned upload from a published account.
- It does not keep state outside the chain: no files, no local storage. A process that dies leaves its buffer for the next run.
- It does not hand back signed transactions after an error. Rerunning asks the signer again for what is still missing.
- It does not set a priority fee (pass `computeUnitPrice`), pick a transaction version for a wallet (pass `version`), or cancel on a signal.

## Your own sigmabuffer

One transaction deploys a copy with your key compiled in. No toolchain is needed: the package carries the bytecode and patches the key.

```ts
const deployment = await getSigmaBufferDeployment({ authority: client.payer.address, deployer: client.payer });
await client.sendTransaction(deployment.instructions);
const program = deployment.programAddress;
```

- `authority` is the only key that can ever write to or close the program's accounts. It doesn't sign the deploy, so it can live elsewhere.
- `deployer` signs, pays `SIGMABUFFER_DEPOSIT` and keeps the upgrade authority; pass `upgradeAuthority` to hand that over, or `immutable: true` to drop it.
- `getSigmaBufferAuthority(programData)` reads the key back out of a deployed program, and `getSigmaBufferProgram(authority)` is the bytecode itself.

With the toolchain: `yarn build:sigma <PUBKEY or keypair.json>`, then `solana program deploy deploy/sigmabuffer-<PUBKEY>.so`.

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
