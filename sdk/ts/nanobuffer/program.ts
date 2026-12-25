/**
 * nanobuffer, the shared program: a buffer is `[authority: 32][data]`, and
 * the first Write to a fresh buffer claims it for the signer.
 */
import { AccountRole, address, type Address } from "@solana/kit";
import { BufferClient, parties, type Buffer, type BufferOptions, type BufferTransaction, type Signers } from "../common/client";
import { bufferInstruction, type BufferAccounts, type BufferInstruction, type BufferProgram } from "../common/program";

/** The shared nanobuffer program. */
export const NANOBUFFER_PROGRAM_ADDRESS = address("Buffer3k6hFxooeC7KURTBGgbqxdMaFZfDtuiSpfmk1f");

/** nanobuffer and its account layout: the authority's 32 bytes, then the data. */
export const NANOBUFFER: BufferProgram = { address: NANOBUFFER_PROGRAM_ADDRESS, header: 32 };

/** nanobuffer's custom program errors, by code. */
export const NANOBUFFER_ERRORS: Readonly<Record<number, string>> = {
    1: "authority is not a writable signer",
    2: "signer is not the buffer authority",
    3: "Assign: no new authority account",
    4: "write is outside the buffer's data",
    5: "Assign: new authority is the zero key",
};

/** Hands a buffer to `newAuthority`, which needn't sign: a buffer's authority says who controls it, not who wrote it. */
export function getAssignInstruction(input: Omit<BufferAccounts, "program"> & { newAuthority: Address }): BufferInstruction {
    return bufferInstruction({ ...input, program: NANOBUFFER_PROGRAM_ADDRESS }, [0], [{ address: input.newAuthority, role: AccountRole.READONLY }]);
}

/** The shared nanobuffer program. */
export class NanoBuffer extends BufferClient {
    constructor(options: BufferOptions) {
        super(NANOBUFFER, options);
    }

    /** Hands a buffer to `newAuthority`: a buffer's authority says who can change it, not who wrote it. */
    assign(buffer: Address | Buffer, newAuthority: Address): Assign {
        return new Assign(this, typeof buffer === "string" ? buffer : buffer.address, newAuthority);
    }
}

export class Assign {
    /** @internal */
    constructor(
        private readonly client: BufferClient,
        readonly buffer: Address,
        readonly newAuthority: Address,
    ) {}

    /** For your own transaction. The current authority signs. */
    instruction(signers: Signers): BufferInstruction {
        return getAssignInstruction({ address: this.buffer, authority: parties(signers).authority, newAuthority: this.newAuthority });
    }

    /** The same, as a transaction. */
    transaction(signers: Signers): BufferTransaction {
        return this.client.message(parties(signers).payer, [this.instruction(signers)]);
    }

    async send(signers: Signers): Promise<void> {
        const { failure } = await this.client.sender(signers)([this.transaction(signers)]);
        if (failure) throw failure;
    }
}
