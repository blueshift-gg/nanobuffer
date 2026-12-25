# nanobuffer

Write your Solana program as if transactions had no size limit. `no_std`, zero-copy reads, never allocates.

```rust
let proof = nanobuffer::argument(inline, accounts)?;
```

`inline` is the rest of your instruction data and `accounts` the accounts after your own. A client that sends with `sendWithArgument` (npm `@blueshift-gg/nanobuffer`) puts the argument inline when it fits the transaction, and in a buffer account whose authority signs when it doesn't. Your handler is the same either way.

For data someone publishes for programs to read, for checks spread over several transactions, for Anchor and for CPI, see the [repository](https://github.com/blueshift-gg/nanobuffer#in-your-program).

License: MIT
