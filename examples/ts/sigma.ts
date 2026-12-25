// Deploy your own sigmabuffer, then publish to it: only your key can ever write its accounts.
import { readFileSync } from "node:fs";
import { createClient } from "@solana/kit";
import { solanaRpc } from "@solana/kit-plugin-rpc";
import { signerFromFile } from "@solana/kit-plugin-signer";
import { getCloseInstruction, publish } from "@blueshift-gg/nanobuffer";
import { getSigmaBufferDeployment } from "@blueshift-gg/nanobuffer/sigma";

const client = await createClient()
    .use(signerFromFile(process.env.SIGNER!))
    .use(solanaRpc({ rpcUrl: process.env.RPC_URL ?? "https://api.devnet.solana.com" }));

// Once. Keep `program`: it is the address your on-chain program checks.
const deployment = await getSigmaBufferDeployment({ authority: client.payer.address, deployer: client.payer });
await client.sendTransaction(deployment.instructions);
const program = deployment.programAddress;
console.log("program", program);

// A program can be called from the slot after its deploy.
await new Promise((resolve) => setTimeout(resolve, 1000));

const table = readFileSync(process.argv[2]!);
const buffer = await publish(client, "table", table, { program });
console.log("published at", buffer.address);

await client.sendTransaction([getCloseInstruction(buffer)]);
console.log("closed");
