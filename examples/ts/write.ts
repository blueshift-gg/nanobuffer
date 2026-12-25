// Send a program data of any size:
//   SIGNER=key.json RPC_URL=http://127.0.0.1:8899 npx vite-node -c vitest.config.ts examples/ts/write.ts <file>
import { readFileSync } from "node:fs";
import { address, createKeyPairSignerFromBytes, createSolanaRpc } from "@solana/kit";
import { NanoBuffer } from "@blueshift-gg/nanobuffer";

/** Where scripts/validator.sh loads the example program. */
const VERIFIER = address(process.env.VERIFIER ?? "Examp1e111111111111111111111111111111111111");

const rpc = createSolanaRpc(process.env.RPC_URL ?? "https://api.devnet.solana.com");
const signer = await createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(readFileSync(process.env.SIGNER!, "utf8"))));
const nano = new NanoBuffer({ rpc });

const proof = readFileSync(process.argv[2]!);
const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", proof));

// One transaction if the bytes fit. Otherwise they go to a buffer first, and your
// instruction and the buffer's close go in one transaction, so the deposit comes back.
const signature = await nano
    .write(proof, (data) => [
        // The program in examples/rust/nanobuffer: it checks the data's sha256.
        { programAddress: VERIFIER, accounts: data.accounts, data: Uint8Array.from([...hash, ...data.bytes]) },
    ])
    .send([signer]);
console.log("verified", signature);
