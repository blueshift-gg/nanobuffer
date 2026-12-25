# @blueshift-gg/nanobuffer

Send a Solana program an argument of any size, or publish data for programs to read.

```ts
await sendWithArgument(client, proof, (argument) => [
    { programAddress: VERIFIER, accounts: argument.accounts, data: Uint8Array.from([...hash, ...argument.data]) },
]);
```

If the argument fits the transaction it travels inline. If not, it is uploaded to a buffer account, and your instructions and the buffer's close go in one transaction, so the deposit comes back. The program reads it with `nanobuffer::argument` (crate `nanobuffer`).

```ts
const buffer = await publish(client, "table", table, { program });
```

`program` is your own copy of sigmabuffer, so only your key can write the account. `client` is a Kit client with a payer and an RPC. Options, errors, recovery, wallets, web3.js and the plan layer are in the [repository](https://github.com/blueshift-gg/nanobuffer#in-your-client). `@blueshift-gg/nanobuffer/sigma` deploys your own single-writer copy.

License: MIT
