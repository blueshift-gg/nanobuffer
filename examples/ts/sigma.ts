// Deploy your own sigmabuffer, publish to it, close:
//   SIGNER=key.json RPC_URL=http://127.0.0.1:8899 npx vite-node -c vitest.config.ts examples/ts/sigma.ts <file>
import { readFileSync } from "node:fs";
import { createKeyPairSignerFromBytes, createSolanaRpc } from "@solana/kit";
import { SigmaBuffer } from "@blueshift-gg/nanobuffer/sigma";

const rpc = createSolanaRpc(process.env.RPC_URL ?? "https://api.devnet.solana.com");
const signer = await createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(readFileSync(process.env.SIGNER!, "utf8"))));

// Once. Keep `sigma.program`: it is the address your on-chain program checks.
const sigma = await SigmaBuffer.deploy({ authority: signer.address }, { rpc }).send([signer]);
console.log("program", sigma.program);

// A program can be called from the slot after its deploy.
await new Promise((resolve) => setTimeout(resolve, 1000));

const table = readFileSync(process.argv[2]!);
const buffer = await sigma.write(table, { seed: "table" }).send([signer]);
console.log("published at", buffer.address);

// Any time later, from the address alone:
const again = new SigmaBuffer(sigma.program, { rpc });
await again.close(buffer).send([signer]);
console.log("closed");
