# @blueshift-gg/nanobuffer

Write data of any size where a Solana program can read it.

```ts
const nano = new NanoBuffer({ rpc });

await nano
    .write(proof, (data) => [
        { programAddress: VERIFIER, accounts: data.accounts, data: Uint8Array.from([...hash, ...data.bytes]) },
    ])
    .send([signer]);
```

If the proof fits the transaction it travels inline. If not, it is written to a buffer account, and your instruction and the buffer's close go in one transaction, so the deposit comes back. The program reads it with `Data::from_instruction` (crate `nanobuffer`).

```ts
const buffer = await nano.write(table, { seed: "table" }).send([signer]);
```

Without a callback the buffer stays open for programs to read. Recovery, wallets, web3.js and your own sigmabuffer ([`@blueshift-gg/sigmabuffer`](https://www.npmjs.com/package/@blueshift-gg/sigmabuffer)) are in the [repository](https://github.com/blueshift-gg/nanobuffer#in-your-client).

License: MIT
