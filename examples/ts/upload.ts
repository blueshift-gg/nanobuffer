// Hand a program bytes too big for a transaction, here to check their sha256:  SIGNER=key.json RPC_URL=http://127.0.0.1:8899 npx vite-node examples/ts/upload.ts <file>
import { readFileSync } from "node:fs";
import { AccountRole, address, createClient } from "@solana/kit";
import { solanaRpc } from "@solana/kit-plugin-rpc";
import { signerFromFile } from "@solana/kit-plugin-signer";
import { getCloseInstruction, withBuffer } from "@blueshift-gg/nanobuffer";

/** Where scripts/validator.sh loads the example program. */
const VERIFIER = address(process.env.VERIFIER ?? "Examp1e111111111111111111111111111111111111");

const client = await createClient()
    .use(signerFromFile(process.env.SIGNER!))
    .use(solanaRpc({ rpcUrl: process.env.RPC_URL ?? "https://api.devnet.solana.com" }));

const proof = readFileSync(process.argv[2]!);
const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", proof));

// Uploads the bytes, runs your code, then closes the buffer: the deposit always comes back.
await withBuffer(client, proof, (buffer) =>
    client.sendTransaction([
        // The program in examples/rust/nanobuffer: it reads the buffer and checks its sha256.
        { programAddress: VERIFIER, accounts: [{ address: buffer.address, role: AccountRole.READONLY }], data: hash },
        // Closing in the same transaction returns the deposit the moment the bytes were used.
        getCloseInstruction(buffer),
    ]),
);
console.log("verified and closed");
