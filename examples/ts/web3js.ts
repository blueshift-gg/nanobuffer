// Without a Kit client: give the call a way to send and a way to read.
import { readFileSync } from "node:fs";
import { Connection, Keypair, PublicKey, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { address } from "@solana/kit";
import { sendWithArgument, type Transport } from "@blueshift-gg/nanobuffer";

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

// Your instructions are plain Kit instructions: { programAddress, accounts, data }.
await sendWithArgument(transport, proof, { authority, version: 0 }, (argument) => [
    { programAddress: VERIFIER, accounts: argument.accounts, data: Uint8Array.from([...hash, ...argument.data]) },
]);
console.log("verified");
