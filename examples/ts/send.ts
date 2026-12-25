// Send a program an argument of any size, here to check its sha256:  SIGNER=key.json RPC_URL=http://127.0.0.1:8899 npx vite-node examples/ts/send.ts <file>
import { readFileSync } from "node:fs";
import { address, createClient } from "@solana/kit";
import { solanaRpc } from "@solana/kit-plugin-rpc";
import { signerFromFile } from "@solana/kit-plugin-signer";
import { sendWithArgument } from "@blueshift-gg/nanobuffer";

/** Where scripts/validator.sh loads the example program. */
const VERIFIER = address(process.env.VERIFIER ?? "Examp1e111111111111111111111111111111111111");

const client = await createClient()
    .use(signerFromFile(process.env.SIGNER!))
    .use(solanaRpc({ rpcUrl: process.env.RPC_URL ?? "https://api.devnet.solana.com" }));

const proof = readFileSync(process.argv[2]!);
const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", proof));

// One transaction if the bytes fit. Otherwise they are uploaded to a buffer, and your
// instruction and the buffer's close go in one transaction, so the deposit comes back.
await sendWithArgument(client, proof, (argument) => [
    // The program in examples/rust/nanobuffer: it checks the argument's sha256.
    { programAddress: VERIFIER, accounts: argument.accounts, data: Uint8Array.from([...hash, ...argument.data]) },
]);
console.log("verified");
