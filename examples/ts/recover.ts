// What to do when an upload fails, and how to find deposits you left behind.
import { readFileSync } from "node:fs";
import { createClient } from "@solana/kit";
import { solanaRpc } from "@solana/kit-plugin-rpc";
import { signerFromFile } from "@solana/kit-plugin-signer";
import { UploadError, findBuffers, getCloseInstruction, upload } from "@blueshift-gg/nanobuffer";

const client = await createClient()
    .use(signerFromFile(process.env.SIGNER!))
    .use(solanaRpc({ rpcUrl: process.env.RPC_URL ?? "https://api.devnet.solana.com" }));
const data = readFileSync(process.argv[2]!);

try {
    await upload(client, data, {
        version: 0, // 1232-byte transactions, for wallets that can't sign version 1 yet
        computeUnitPrice: 1_000n, // priority fee, in micro-lamports per compute unit
        concurrency: 20, // transactions in flight at once
        onProgress: ({ written, total }) => console.log(`${written} / ${total} bytes`),
    });
} catch (e) {
    // e.address holds your deposit. Run the same upload again to carry on, or close it.
    if (e instanceof UploadError) console.error(e.reason, e.address);
    throw e;
}

// Every buffer this key still has a deposit in.
for (const { address, size, deposit } of await findBuffers(client.rpc, { authority: client.payer.address })) {
    console.log(address, size, deposit);
    await client.sendTransaction(getCloseInstruction({ buffer: address, authority: client.payer }));
}
