# @blueshift-gg/sigmabuffer

Your own Solana buffer program, with one writer compiled in. Deploy it from a browser, then publish data of any size to it.

```ts
const sigma = await SigmaBuffer.deploy({ authority: signer.address }, { rpc }).send([signer]);
const buffer = await sigma.write(table, { seed: "table" }).send([signer]);
```

One transaction deploys the program, and no toolchain is needed. `authority` is the only key that can ever write to or close its buffers, so your program trusts a buffer by checking that your deployment owns it: `SigmaBuffer::from_account_view` (crate `sigmabuffer`). With a `seed`, writing again sends only the chunks that changed.

For data your program verifies itself, from anyone, use the shared program: [`@blueshift-gg/nanobuffer`](https://www.npmjs.com/package/@blueshift-gg/nanobuffer). More in the [repository](https://github.com/blueshift-gg/nanobuffer#your-own-sigmabuffer).

License: MIT
