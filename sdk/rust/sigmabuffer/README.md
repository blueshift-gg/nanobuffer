# sigmabuffer

Read, write and close buffers of your own [sigmabuffer](https://github.com/blueshift-gg/nanobuffer) deployment from a [pinocchio](https://github.com/anza-xyz/pinocchio) program. `no_std`, zero-copy, never allocates.

sigmabuffer is the permissioned variant: you deploy your own copy with one key compiled in, and its buffers hold nothing but your data.

```rust
use sigmabuffer::SigmaBuffer;

let buf = SigmaBuffer::from_account_view(account, &MY_SIGMABUFFER)?;
let data = buf.data();
```

Only your key can write, so checking that your program owns the account is the whole check. See the [repository](https://github.com/blueshift-gg/nanobuffer) for the program reference and examples.

License: MIT
