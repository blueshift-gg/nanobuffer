# nanobuffer

Write your Solana program as if transactions had no size limit. `no_std`, zero-copy reads, never allocates.

```rust
let proof = Data::from_instruction(inline, accounts)?;
```

`inline` is the rest of your instruction data and `accounts` the accounts after your own. A client that sends with `nano.write(data, build)` (npm `@blueshift-gg/nanobuffer`) puts the data inline when it fits the transaction, and in a buffer account when it doesn't. Your handler is the same either way.

`NanoBuffer` and `SigmaBuffer` read a buffer alone and call the programs by CPI: see the [repository](https://github.com/blueshift-gg/nanobuffer#in-your-program).

License: MIT
