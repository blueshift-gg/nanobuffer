// Upload a file to a buffer, then close it:  SIGNER=key.json RPC_URL=http://127.0.0.1:8899 npx vite-node examples/ts/upload.ts <file>
import { readFileSync } from "node:fs";
import { createClient } from "@solana/kit";
import { solanaRpc } from "@solana/kit-plugin-rpc";
import { signerFromFile } from "@solana/kit-plugin-signer";
import { getCloseInstruction, upload } from "@blueshift-gg/nanobuffer";

const client = await createClient()
    .use(signerFromFile(process.env.SIGNER!))
    .use(solanaRpc({ rpcUrl: process.env.RPC_URL ?? "https://api.devnet.solana.com" }));

const buffer = await upload(client, readFileSync(process.argv[2]!));
console.log("buffer", buffer);

// Pass `buffer` to your program. When it's done, get the deposit back:
await client.sendTransaction(getCloseInstruction({ buffer, authority: client.payer }));
console.log("closed");
