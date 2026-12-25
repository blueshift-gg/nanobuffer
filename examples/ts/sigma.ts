// Deploy your own sigmabuffer, then upload to it.
import { readFileSync } from "node:fs";
import { createClient } from "@solana/kit";
import { solanaRpc } from "@solana/kit-plugin-rpc";
import { signerFromFile } from "@solana/kit-plugin-signer";
import { getCloseInstruction, upload } from "@blueshift-gg/nanobuffer";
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

const buffer = await upload(client, readFileSync(process.argv[2]!), { program });
console.log("buffer", buffer);

await client.sendTransaction(getCloseInstruction({ buffer, authority: client.payer, program }));
console.log("closed");
