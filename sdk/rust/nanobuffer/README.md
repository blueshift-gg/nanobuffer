# nanobuffer

Read, write, assign and close [nanobuffer](https://github.com/blueshift-gg/nanobuffer) buffers from a [pinocchio](https://github.com/anza-xyz/pinocchio) program. `no_std`, zero-copy, never allocates.

nanobuffer is the shared, permissionless buffer program at `Buffer3k6hFxooeC7KURTBGgbqxdMaFZfDtuiSpfmk1f`: any wallet can create a buffer, and each buffer stores its authority in its first 32 bytes.

```rust
use nanobuffer::NanoBuffer;

let buf = NanoBuffer::from_account_view(account, &MY_AUTHORITY)?;
if buf.data() != b"gm" {
    return Err(ProgramError::InvalidAccountData);
}
```

`from_account_view` checks that nanobuffer owns the account and that its authority is the one you pass. `write`, `write_raw`, `assign` and `close` do the rest by CPI. See the [repository](https://github.com/blueshift-gg/nanobuffer) for the program reference and examples.

License: MIT
