// Upload a file to a buffer, then close it:  SIGNER=key.json RPC_URL=http://127.0.0.1:8899 npx vite-node examples/ts/upload.ts <file>
import { readFileSync } from "node:fs";
import { createClient } from "@solana/kit";
import { solanaRpc } from "@solana/kit-plugin-rpc";
import { signerFromFile } from "@solana/kit-plugin-signer";
import { withBuffer } from "@blueshift-gg/nanobuffer";

const client = await createClient()
    .use(signerFromFile(process.env.SIGNER!))
    .use(solanaRpc({ rpcUrl: process.env.RPC_URL ?? "https://api.devnet.solana.com" }));

// Uploads the file, runs your code, then closes the buffer: the deposit always comes back.
await withBuffer(client, readFileSync(process.argv[2]!), async (buffer) => {
    console.log("uploaded to", buffer.address);
    // Send the transaction that makes your program read buffer.address here.
    // Add getCloseInstruction(buffer) to it and the deposit returns in that same transaction.
});
console.log("closed");
