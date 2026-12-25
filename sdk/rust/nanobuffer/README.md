# nanobuffer

Read, write and close [nanobuffer](https://github.com/blueshift-gg/nanobuffer) buffers from a Solana program. `no_std`, zero-copy, never allocates.

```rust
let data = nanobuffer::read(buffer, &MY_AUTHORITY)?;
```

`read` checks that nanobuffer owns the account and that `MY_AUTHORITY` wrote it. The [repository](https://github.com/blueshift-gg/nanobuffer#in-your-program) covers Anchor, CPI and sigmabuffer.

License: MIT
