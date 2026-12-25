import { address, type TransactionSigner } from "@solana/kit";
import { SigmaBuffer } from "@blueshift-gg/sigmabuffer";
import { read, sender } from "./helpers";

const MY_SIGMABUFFER = address("MySigmaProgram11111111111111111111111111111");

export async function upload(wallet: TransactionSigner, data: Uint8Array) {
    const send = sender(wallet);
    const buf = await SigmaBuffer.create(data, { authority: wallet, programAddress: MY_SIGMABUFFER, version: 1 });
    await buf.upload({ send, read });

    // Pass buf.address to your program. When it's done, get the deposit back:
    await send(buf.close());
}
