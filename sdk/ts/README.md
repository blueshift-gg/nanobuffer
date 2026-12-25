# @blueshift-gg/nanobuffer

Upload data to [nanobuffer](https://github.com/blueshift-gg/nanobuffer), the shared, permissionless Solana buffer program: parallel writes, exact-size transactions, self-healing uploads, sha256 verification. Every builder returns a Kit `Instruction`, which `@solana/kit` and `@solana/web3.js` v3 both accept.

```ts
import { NanoBuffer } from "@blueshift-gg/nanobuffer";

const buf = await NanoBuffer.create(data, { authority: signer, version: 1 });
await buf.upload({ send, read }); // create, write in parallel, resend what's missing, check the sha256
// ... your program reads buf.address ...
await send(buf.close());          // deposit back to the authority
```

`send(plan)` signs and sends one transaction; `read(address)` returns an account's data or null. See the [repository](https://github.com/blueshift-gg/nanobuffer) for a Kit `send`/`read` and the full API.

License: MIT
