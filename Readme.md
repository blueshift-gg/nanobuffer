# nanobuffer

Write your Solana program as if transactions had no size limit.

```ts
const nano = new NanoBuffer({ rpc });

await nano
    .write(proof, (data) => [
        { programAddress: VERIFIER, accounts: data.accounts, data: Uint8Array.from([...hash, ...data.bytes]) },
    ])
    .send([signer]);
```

```rust
let proof = Data::from_instruction(inline, accounts)?;
```

If the data fits the transaction, it travels inline. If not, it is written to a buffer account first, and your instructions and the buffer's close go in one transaction, so the deposit comes back. Whole example: [`examples/ts/write.ts`](examples/ts/write.ts), [`examples/rust/nanobuffer`](examples/rust/nanobuffer/src/lib.rs).

```bash
npm i @blueshift-gg/nanobuffer @solana/kit
cargo add nanobuffer
```

Not for deploying programs (the loader has its own buffers), nor for a small value where the latest write must win: that is [doppler](https://github.com/blueshift-gg/doppler).

## Two programs

| | nanobuffer | sigmabuffer |
|---|---|---|
| Deployed at | `Buffer3k6hFxooeC7KURTBGgbqxdMaFZfDtuiSpfmk1f` | wherever you deploy your copy |
| Who can write an account | its authority, stored in its first 32 bytes | the one key compiled into your copy |
| Use it for | data your program verifies itself | data trusted because of who published it |

A nanobuffer's authority is who can change or close it now, like a loader buffer's. It doesn't say who wrote the bytes.

## In your client

| Call | `.send([signer])` resolves to | Or take it as |
|---|---|---|
| `nano.write(data, (data) => instructions)` | your transaction's signature | `.transactions([signer])`, `.instructions([signer])` |
| `nano.write(data, { seed })` | the buffer, which stays open | `.transactions([signer])`, `.instructions([signer])` |
| `nano.close(buffer)` | | `.transactions([signer])`, `.instructions([signer])` |
| `nano.assign(buffer, newAuthority)` | | `.transaction([signer])`, `.instruction([signer])` |
| `nano.read(address)` | the data, or `null` (no `.send`) | |
| `nano.list(authority)` | open buffers and their deposits (no `.send`) | |

Every operation comes as transactions, ready to sign, or as bare instructions for your own. A write's instructions are one array per transaction, already cut to fill it.

Options: `rpc`, `version` (`1` by default, `0` for wallets that can't sign version 1), `concurrency` (10). For web3.js or any other sender, pass `transport` in place of `rpc`: [`web3js.ts`](examples/ts/web3js.ts). Sending the transactions yourself: [`plan.ts`](examples/ts/plan.ts).

**If it fails, run the same call again.** `send` reads the buffer and sends only what is missing, so a retry and a resume after a crash are the same call. If your own instructions fail, the buffer is closed and the deposit comes back. A `BufferError` carries `reason`, `address`, `seed`, `deposit` and `cause`. To get back deposits a killed process left behind:

```ts
const open = await nano.list(signer.address);
await nano.close(...open.map((b) => b.address)).send([signer]);
```

**A buffer that stays open** is not atomic across transactions: a reader can see an update half done, and a late write overwrites a newer one.

## In your program

```rust
let proof = Data::from_instruction(inline, accounts)?;      // inline, or `[buffer]` after your own accounts
let buffer = NanoBuffer::from_account_view(buffer)?;        // owner check; data(), authority()
let proof = buffer.frozen(holder.address())?;               // the authority is your PDA: nobody else can change it
let table = SigmaBuffer::from_account_view(buffer, &MY_SIGMABUFFER)?;   // sigmabuffer crate
```

CPI: `NanoBuffer::write`, `close`, `assign` and `SigmaBuffer::write`, `close`, each with a `_signed` twin. Without pinocchio: `nanobuffer::parse(owner, &bytes)?`. `SigmaBuffer` is in its own crate, `cargo add sigmabuffer`.

## Your own sigmabuffer

One transaction deploys a copy with your key compiled in. No toolchain is needed.

```bash
npm i @blueshift-gg/sigmabuffer @solana/kit
cargo add sigmabuffer
```

```ts
const sigma = await SigmaBuffer.deploy({ authority: signer.address }, { rpc }).send([signer]);
const again = new SigmaBuffer(sigma.program, { rpc });
```

`authority` is the only key that can ever write or close its buffers. The deployer pays `SIGMABUFFER_DEPOSIT` and keeps the upgrade authority unless you pass `upgradeAuthority` or `immutable: true`.

A `SigmaBuffer` client has the same calls as `NanoBuffer` (`write`, `close`, `read`, `list`) but no `assign`, since only the compiled-in key can ever write.

## The programs

Hand-written sBPF assembly. nanobuffer's [Codama](https://github.com/codama-idl/codama) IDL is [`idl/nanobuffer.json`](idl/nanobuffer.json), published on mainnet and devnet with the [Program Metadata](https://github.com/solana-program/program-metadata) program (seed `idl`). They need [SIMD-0321](https://github.com/solana-foundation/solana-improvement-documents/blob/main/proposals/0321-vm-r2-instruction-data-pointer.md) and [SIMD-0449](https://github.com/solana-foundation/solana-improvement-documents/blob/main/proposals/0449-direct-account-pointers-in-program-input.md). Design and security review: [AUDIT.md](AUDIT.md).

**nanobuffer.** Accounts: `buffer` (writable), `authority` (writable signer), `new authority` (Assign only). Data layout: `[authority: 32][payload]`. Instructions are told apart by the length of their data:

| Instruction | Data | Notes | CU |
|---|---|---|---|
| Write | `[bytes][tag: u32]` | `tag >= 32` is the absolute offset in the account | 41 for 1 KB, 47 for 4 KB, 291 for 64 KB |
| Assign | 1 to 3 bytes | the new authority is account 2; zero key rejected | 40 |
| Close | empty | all lamports to the authority | 29 |

There is no Initialize: the first Write to a zeroed buffer claims it for the signer (49 CU). Create the buffer and send its first Write in one transaction, as the SDK does.

| Error | Meaning |
|---|---|
| 1 | authority is not a writable signer |
| 2 | signer is not the buffer authority |
| 3 | Assign: no new authority account |
| 4 | write is outside the buffer's data |
| 5 | Assign: new authority is the zero key |

**sigmabuffer.** Accounts: `buffer` (writable, owned by your deployment), `authority` (writable signer, the compiled-in key). The account holds only your data. Write is `[bytes][offset: u32]` (40 CU for 1 KB), Close is empty data (28 CU). One error, `Custom(1)`.

## Development

Needs Node, Yarn, Rust 1.98.1, the Solana CLI and [sbpf](https://github.com/blueshift-gg/sbpf) 0.3.1 (`cargo install --locked sbpf --version 0.3.1`).

```bash
yarn install
sbpf build && cargo test --release     # both programs on Mollusk, the fuzzer, the crates and examples
yarn test                              # the SDK
yarn build:sdk                         # both npm packages, in sdk/ts/*/dist
SIGNER=key.json yarn validator         # local validator with both programs; funds SIGNER
SIGNER=key.json yarn test:e2e          # in another terminal
```

MIT. See [LICENSE](LICENSE).
