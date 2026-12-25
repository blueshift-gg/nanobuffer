import type { TransactionSigner } from "@solana/kit";
import { NanoBuffer } from "@blueshift-gg/nanobuffer";
import { read, sender } from "./helpers";

export async function upload(wallet: TransactionSigner, data: Uint8Array) {
    const send = sender(wallet);
    const buf = await NanoBuffer.create(data, { authority: wallet, version: 1 });
    await buf.upload({ send, read });

    // Pass buf.address to your program. When it's done, get the deposit back:
    await send(buf.close());
}
