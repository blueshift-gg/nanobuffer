// With web3.js, or any other sender: give the client a way to send and a way to read.
import { readFileSync } from "node:fs";
import { Connection, Keypair, PublicKey, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { address } from "@solana/kit";
import { NanoBuffer, type Transport } from "@blueshift-gg/nanobuffer";

const connection = new Connection(process.env.RPC_URL ?? "https://api.devnet.solana.com", "confirmed");
const keypair = await Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(process.env.SIGNER!, "utf8"))));
const authority = keypair.publicKey.toBase58();

async function send(instructions: Parameters<Transport["send"]>[0]["instructions"]) {
    const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash();
    const message = new TransactionMessage({ payerKey: keypair.publicKey, instructions: [...instructions], recentBlockhash: blockhash });
    const transaction = new VersionedTransaction(message.compileToV0Message());
    await transaction.sign([keypair], { lastValidBlockHeight: BigInt(lastValidBlockHeight) });
    const signature = await connection.sendRawTransaction(transaction.serialize());
    const { value } = await connection.confirmTransaction({ signature, blockhash, lastValidBlockHeight });
    if (value.err) throw new Error(JSON.stringify(value.err));
}

const VERIFIER = address(process.env.VERIFIER ?? "Examp1e111111111111111111111111111111111111");
const proof = readFileSync(process.argv[2]!);
const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", proof));

const transport: Transport = {
    send: (transaction) => send(transaction.instructions),
    read: async (address) => (await connection.getAccountInfo(new PublicKey(address)))?.data ?? null,
};

// The transport signs, so `send` takes the authority's address.
const nano = new NanoBuffer({ transport, version: 0 });
// Your instructions are plain Kit instructions: { programAddress, accounts, data }.
await nano
    .write(proof, (data) => [{ programAddress: VERIFIER, accounts: data.accounts, data: Uint8Array.from([...hash, ...data.bytes]) }])
    .send([address(authority)]);
console.log("verified");
