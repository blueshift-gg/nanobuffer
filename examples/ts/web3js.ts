// Without a Kit client: give the call a way to send and a way to read.
import { readFileSync } from "node:fs";
import { Connection, Keypair, PublicKey, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { sendWithBuffer, type Transport } from "@blueshift-gg/nanobuffer";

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

const transport: Transport = {
    send: (transaction) => send(transaction.instructions),
    read: async (address) => (await connection.getAccountInfo(new PublicKey(address)))?.data ?? null,
};

// With web3.js the callback's instructions are plain Kit instructions: { programAddress, accounts, data }.
await sendWithBuffer(transport, readFileSync(process.argv[2]!), { authority, version: 0 }, (buffer) => {
    console.log("uploaded to", buffer.address);
    return []; // your program's instructions; the close is added for you
});
console.log("closed");
