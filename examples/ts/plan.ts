// The same job as write.ts, taken apart: get the transactions and send them yourself.
//   SIGNER=key.json RPC_URL=http://127.0.0.1:8899 npx vite-node -c vitest.config.ts examples/ts/plan.ts <file>
import { readFileSync } from "node:fs";
import { address, createClient } from "@solana/kit";
import { solanaRpc } from "@solana/kit-plugin-rpc";
import { signerFromFile } from "@solana/kit-plugin-signer";
import { NanoBuffer } from "@blueshift-gg/nanobuffer";

const VERIFIER = address(process.env.VERIFIER ?? "Examp1e111111111111111111111111111111111111");
// Any sender will do. Here: a Kit client with its own way to sign and send.
const client = await createClient()
    .use(signerFromFile(process.env.SIGNER!))
    .use(solanaRpc({ rpcUrl: process.env.RPC_URL ?? "https://api.devnet.solana.com" }));
const signer = client.payer;
const nano = new NanoBuffer({ rpc: client.rpc });

const proof = readFileSync(process.argv[2]!);
const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", proof));
const write = nano.write(proof, (data) => [
    { programAddress: VERIFIER, accounts: data.accounts, data: Uint8Array.from([...hash, ...data.bytes]) },
]);

// Whatever is on chain, send what is still needed. A first run and a resume are the same loop.
let plan = await write.transactions([signer]);
console.log("buffer", plan.address, "deposit", plan.deposit, "chunks", plan.chunks);
while (plan.transactions.length) {
    await client.sendTransaction(plan.transactions[0]!); // the first goes alone: it may be the create
    await Promise.allSettled(plan.transactions.slice(1).map((transaction) => client.sendTransaction(transaction)));
    plan = await write.transactions([signer]);
}
// Yours to extend, simulate or hand to another sender. After a buffer it also closes it.
await client.sendTransaction(plan.last!);
console.log("verified");
