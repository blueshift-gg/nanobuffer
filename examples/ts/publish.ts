// Publish data for programs to read, update it in place, and see what a key has open:
//   SIGNER=key.json RPC_URL=http://127.0.0.1:8899 npx vite-node examples/ts/publish.ts <file>
import { readFileSync } from "node:fs";
import { createClient } from "@solana/kit";
import { solanaRpc } from "@solana/kit-plugin-rpc";
import { signerFromFile } from "@solana/kit-plugin-signer";
import { UploadError, closeBuffers, findBuffers, getWriteInstruction, publish } from "@blueshift-gg/nanobuffer";

const client = await createClient()
    .use(signerFromFile(process.env.SIGNER!))
    .use(solanaRpc({ rpcUrl: process.env.RPC_URL ?? "https://api.devnet.solana.com" }));
const table = readFileSync(process.argv[2]!);

// The first call creates the account. Its address never changes: give it to your program.
const buffer = await publish(client, "table", table);
console.log("published at", buffer.address);

// Later: the same name with new data sends only the chunks that changed.
table[0]! ^= 1;
try {
    await publish(client, "table", table, {
        version: 0, // 1232-byte transactions, for wallets that can't sign version 1
        computeUnitPrice: 1_000n, // priority fee, in micro-lamports per compute unit
        concurrency: 20, // transactions being sent at once
        onProgress: ({ written, total }) => console.log(`${written} / ${total} bytes`),
    });
} catch (e) {
    // e.address holds the deposit; e.cause is the last error. The same call again carries on.
    if (e instanceof UploadError) console.error(e.reason, e.address, e.cause);
    throw e;
}

// Or patch bytes yourself. Writes in one transaction land together.
await client.sendTransaction([getWriteInstruction({ ...buffer, offset: 0, bytes: new Uint8Array([7]) })]);

// Everything this key still has a deposit in: published accounts and unfinished uploads alike.
const open = await findBuffers(client.rpc, { authority: client.payer.address });
console.log(open);

// Close the ones you choose, and get their deposits back.
const refunded = await closeBuffers(client, open);
console.log("refunded", refunded);
