// The same job as send.ts, one layer down: get the transactions and send them yourself.
//   SIGNER=key.json RPC_URL=http://127.0.0.1:8899 npx vite-node examples/ts/plan.ts <file>
import { readFileSync } from "node:fs";
import { address, createClient } from "@solana/kit";
import { solanaRpc } from "@solana/kit-plugin-rpc";
import { signerFromFile } from "@solana/kit-plugin-signer";
import { planSend } from "@blueshift-gg/nanobuffer";

const VERIFIER = address(process.env.VERIFIER ?? "Examp1e111111111111111111111111111111111111");
const client = await createClient()
    .use(signerFromFile(process.env.SIGNER!))
    .use(solanaRpc({ rpcUrl: process.env.RPC_URL ?? "https://api.devnet.solana.com" }));
const proof = readFileSync(process.argv[2]!);
const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", proof));

const { upload, transaction } = await planSend(proof, { authority: client.payer }, (argument) => [
    { programAddress: VERIFIER, accounts: argument.accounts, data: Uint8Array.from([...hash, ...argument.data]) },
]);
if (upload) {
    console.log("buffer", upload.address, "deposit", upload.deposit);
    await client.sendTransaction(upload.create); // the create carries the first write
    await Promise.all(upload.writes.slice(1).map((write) => client.sendTransaction(write)));
}
// Yours to extend, simulate or hand to another sender. After an upload it also closes the buffer.
await client.sendTransaction(transaction);
console.log("verified");
