// Publish data for programs to read, update it in place, and see what a key has open:
//   SIGNER=key.json RPC_URL=http://127.0.0.1:8899 npx vite-node -c vitest.config.ts examples/ts/publish.ts <file>
import { readFileSync } from "node:fs";
import { createKeyPairSignerFromBytes, createSolanaRpc } from "@solana/kit";
import { BufferError, NanoBuffer } from "@blueshift-gg/nanobuffer";

const rpc = createSolanaRpc(process.env.RPC_URL ?? "https://api.devnet.solana.com");
const signer = await createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(readFileSync(process.env.SIGNER!, "utf8"))));
const nano = new NanoBuffer({ rpc });
const table = readFileSync(process.argv[2]!);

// No callback: the buffer stays open. Its address depends only on the signer and the seed.
const buffer = await nano.write(table, { seed: "table" }).send([signer]);
console.log("published at", buffer.address);

// Later: the same seed with new data sends only the chunks that changed.
table[0]! ^= 1;
try {
    await nano
        .write(table, {
            seed: "table",
            onProgress: ({ written, total }) => console.log(`${written} / ${total} bytes`),
        })
        .send([signer]);
} catch (e) {
    // e.address holds the deposit; e.cause is the last error. The same call again carries on.
    if (e instanceof BufferError) console.error(e.reason, e.address, e.cause);
    throw e;
}
console.log((await nano.read(buffer.address))!.length, "bytes on chain");

// Everything this key still has a deposit in: published data and unfinished writes alike.
const open = await nano.list(signer.address);
console.log(open);

// Close the ones you choose, and get their deposits back.
await nano.close(...open.map((b) => b.address)).send([signer]);

// Or take any operation apart, for your own transaction:
const instructions = nano.close(buffer).instructions([signer]);
const instruction = nano.assign(buffer, signer.address).instruction([signer]);
// Or as transactions, to sign and send your own way:
const transactions = nano.close(buffer).transactions([signer]);
const transaction = nano.assign(buffer, signer.address).transaction([signer]);
console.log(instructions.length, instruction.programAddress, transactions.length, transaction.version);
