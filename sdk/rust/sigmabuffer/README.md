# sigmabuffer

Read the buffers of your own sigmabuffer deployment from a Solana program. `no_std`, zero-copy reads, never allocates.

```rust
let table = SigmaBuffer::from_account_view(buffer, &MY_SIGMABUFFER)?;
```

Only the key compiled into your deployment can write to its buffers, so checking the owner is enough. `SigmaBuffer::write` and `close` call it by CPI, each with a `_signed` twin. Deploy your own from TypeScript with `@blueshift-gg/nanobuffer/sigma`: see the [repository](https://github.com/blueshift-gg/nanobuffer#your-own-sigmabuffer).

For the shared, permissionless program, use [`nanobuffer`](https://crates.io/crates/nanobuffer).

License: MIT
