// Plumbing for the examples: sending a planned transaction and reading an
// account with Kit. Any client works; the SDK's plans are plain instructions.
import {
    appendTransactionMessageInstructions,
    assertIsTransactionWithBlockhashLifetime,
    createSolanaRpc,
    createSolanaRpcSubscriptions,
    createTransactionMessage,
    fetchEncodedAccount,
    pipe,
    sendAndConfirmTransactionFactory,
    setTransactionMessageConfig,
    setTransactionMessageFeePayerSigner,
    setTransactionMessageLifetimeUsingBlockhash,
    signTransactionMessageWithSigners,
    type Address,
    type TransactionSigner,
} from "@solana/kit";
import type { TransactionPlan } from "@blueshift-gg/nanobuffer";

const url = process.env.RPC_URL ?? "https://api.devnet.solana.com";
const rpc = createSolanaRpc(url);
const rpcSubscriptions = createSolanaRpcSubscriptions(process.env.WS_URL ?? url.replace(/^http/, "ws"));
const sendAndConfirm = sendAndConfirmTransactionFactory({ rpc, rpcSubscriptions });

/** Signs and sends one planned transaction, paid by `payer`. */
export function sender(payer: TransactionSigner) {
    return async (plan: TransactionPlan) => {
        const { value: blockhash } = await rpc.getLatestBlockhash().send();
        const message = pipe(
            createTransactionMessage({ version: 1 }),
            (m) => setTransactionMessageFeePayerSigner(payer, m),
            (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
            (m) => (plan.config ? setTransactionMessageConfig(plan.config, m) : m),
            (m) => appendTransactionMessageInstructions(plan.instructions, m),
        );
        const tx = await signTransactionMessageWithSigners(message);
        assertIsTransactionWithBlockhashLifetime(tx);
        await sendAndConfirm(tx, { commitment: "confirmed" });
    };
}

/** An account's bytes, or null if it doesn't exist. */
export async function read(address: Address): Promise<Uint8Array | null> {
    const account = await fetchEncodedAccount(rpc, address, { commitment: "confirmed" });
    return account.exists ? account.data : null;
}
