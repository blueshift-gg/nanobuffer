// Hand a program bytes too big for a transaction, here to check their sha256:  SIGNER=key.json RPC_URL=http://127.0.0.1:8899 npx vite-node examples/ts/send.ts <file>
import { readFileSync } from "node:fs";
import { AccountRole, address, createClient } from "@solana/kit";
import { solanaRpc } from "@solana/kit-plugin-rpc";
import { signerFromFile } from "@solana/kit-plugin-signer";
import { sendWithBuffer } from "@blueshift-gg/nanobuffer";

/** Where scripts/validator.sh loads the example program. */
const VERIFIER = address(process.env.VERIFIER ?? "Examp1e111111111111111111111111111111111111");

const client = await createClient()
    .use(signerFromFile(process.env.SIGNER!))
    .use(solanaRpc({ rpcUrl: process.env.RPC_URL ?? "https://api.devnet.solana.com" }));

const proof = readFileSync(process.argv[2]!);
const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", proof));

// Uploads the bytes, then sends your instruction and the buffer's close in one transaction.
await sendWithBuffer(client, proof, (buffer) => [
    // The program in examples/rust/nanobuffer: it reads the buffer and checks its sha256.
    { programAddress: VERIFIER, accounts: [{ address: buffer.address, role: AccountRole.READONLY }], data: hash },
]);
console.log("verified, and the deposit is back");
