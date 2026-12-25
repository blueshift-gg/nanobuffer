# @blueshift-gg/sigmabuffer

Deploy your own [sigmabuffer](https://github.com/blueshift-gg/nanobuffer), the permissioned Solana buffer program, and upload data to it: parallel writes, exact-size transactions, self-healing uploads, sha256 verification. Works with `@solana/kit` and `@solana/web3.js` v3.

```ts
import { SigmaBuffer, getSigmaBufferDeployment } from "@blueshift-gg/sigmabuffer";

// Once: the writer's address is compiled into the program, deployed in one
// transaction that only the deployer signs. They can be the same key, or not.
const d = await getSigmaBufferDeployment({ authority: signer.address, deployer: signer, rent });
for (const instructions of d.transactions) await send(instructions);

const buf = await SigmaBuffer.create(data, { authority: signer, programAddress: d.programAddress });
await buf.upload({ send, read });
await send(buf.close());
```

See the [repository](https://github.com/blueshift-gg/nanobuffer) for the full API.

License: MIT
