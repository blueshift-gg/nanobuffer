/**
 * nanobuffer: the shared program at `Buffer3k6hFxooeC7KURTBGgbqxdMaFZfDtuiSpfmk1f`.
 * Each buffer stores its authority in its first 32 bytes.
 *
 * Instructions are told apart by data length. Close is empty, Assign is one
 * to three bytes (the new authority is account 2), and Write is `[bytes][tag: u32]`
 * where the tag is the absolute account-data offset (payload offset + 32).
 * There is no Initialize: the first Write to a fresh (zeroed) buffer claims
 * it for the signer.
 */
import { address, getAddressEncoder, type Address } from "@solana/addresses";
import { AccountRole } from "@solana/instructions";
import {
    BufferPlanner,
    getBufferAddress,
    getCreateAccountInstruction,
    randomSeed,
    instruction,
    memcpyCost,
    meta,
    taggedEncoder,
    toAddress,
    type AddressOrSigner,
    type BufferInstruction,
    type BufferPlannerOptions,
    type Shard,
    type TransactionPlan,
} from "../core";

export const NANOBUFFER_PROGRAM_ADDRESS = address("Buffer3k6hFxooeC7KURTBGgbqxdMaFZfDtuiSpfmk1f");

/** Write tags are `AUTHORITY_SIZE + offset`. */
export const WRITE_TAG_BASE = 32;
/** Bytes of authority stored at the start of every buffer. */
export const AUTHORITY_SIZE = 32;
/** Write offsets are carried as `offset + 32` in a u32. */
export const MAX_OFFSET = 0xffff_ffff - 32;

/** Custom program error codes. */
export const NANOBUFFER_ERRORS: Readonly<Record<number, string>> = {
    1: "authority is not a writable signer",
    2: "signer is not the buffer authority",
    3: "Assign: no new authority account",
    4: "write is outside the buffer's data",
    5: "Assign: new authority is the zero key",
};

function leadingZeroWords(key: Address): number {
    const bytes = getAddressEncoder().encode(key);
    let words = 0;
    while (words < 3 && bytes.subarray(words * 8, words * 8 + 8).every((b) => b === 0)) words++;
    return words;
}

/** Exact compute units consumed by each instruction on success. */
export const NANOBUFFER_COMPUTE_UNITS = {
    /**
     * The first Write, which claims the fresh buffer. The claim is dispatched
     * from the first word of the authority key that differs from the (zero)
     * stored authority: +3 per leading all-zero 8-byte word of the key, which
     * essentially never happens.
     */
    claim: (byteLength: number, authority?: Address) =>
        39 + 3 * (authority ? leadingZeroWords(authority) : 0) + memcpyCost(byteLength),
    assign: 40,
    write: (byteLength: number) => 31 + memcpyCost(byteLength),
    close: 29,
} as const;

export interface NanoBufferAccounts {
    buffer: AddressOrSigner;
    authority: AddressOrSigner;
    programAddress?: Address;
}

const accounts = (input: NanoBufferAccounts) => [meta(input.buffer, AccountRole.WRITABLE), meta(input.authority, AccountRole.WRITABLE_SIGNER)];

/** Assign: one byte of data; the new authority is passed as account 2. */
export function getAssignInstruction(input: NanoBufferAccounts & { newAuthority: Address }): BufferInstruction {
    return instruction(
        input.programAddress ?? NANOBUFFER_PROGRAM_ADDRESS,
        [...accounts(input), meta(input.newAuthority, AccountRole.READONLY)],
        Uint8Array.of(0),
    );
}

/**
 * Write `bytes` at data[32 + offset..]. The first Write to a fresh buffer
 * claims it for `authority`, so send it in the transaction that creates the
 * buffer: between the two, anyone could claim it.
 */
export function getWriteInstruction(input: NanoBufferAccounts & { offset: number; bytes: Uint8Array }): BufferInstruction {
    if (!Number.isInteger(input.offset) || input.offset < 0 || input.offset > MAX_OFFSET) {
        throw new RangeError(`offset must be an integer in [0, ${MAX_OFFSET}]`);
    }
    return instruction(
        input.programAddress ?? NANOBUFFER_PROGRAM_ADDRESS,
        accounts(input),
        taggedEncoder.encode({ bytes: input.bytes, tag: WRITE_TAG_BASE + input.offset }),
    );
}

/** Close: empty data. All lamports go to the authority. */
export function getCloseInstruction(input: NanoBufferAccounts): BufferInstruction {
    return instruction(input.programAddress ?? NANOBUFFER_PROGRAM_ADDRESS, accounts(input), new Uint8Array());
}

/** System Program CreateAccount for a buffer owned by nanobuffer. */
export function getCreateBufferAccountInstruction(input: {
    payer: AddressOrSigner;
    buffer: AddressOrSigner;
    lamports: bigint;
    space: number;
    programAddress?: Address;
}): BufferInstruction {
    return getCreateAccountInstruction({
        payer: input.payer,
        newAccount: input.buffer,
        lamports: input.lamports,
        space: input.space,
        owner: input.programAddress ?? NANOBUFFER_PROGRAM_ADDRESS,
    });
}

export interface NanoBufferOptions extends BufferPlannerOptions {
    /** Defaults to the canonical deployment. */
    programAddress?: Address;
}

/**
 * Plans an upload to nanobuffer: create the account with the first shard's
 * Write (which claims it), then parallel Writes; `assign` and `close` when
 * you're done.
 */
export class NanoBuffer extends BufferPlanner {
    constructor(data: Uint8Array, opts: NanoBufferOptions) {
        super(data, opts, opts.programAddress ?? NANOBUFFER_PROGRAM_ADDRESS, AUTHORITY_SIZE);
    }

    /**
     * A buffer at a createWithSeed address: no buffer keypair to keep, and
     * the same `seed` finds it again. Picks a random seed unless you pass one.
     */
    static async create(data: Uint8Array, opts: Omit<NanoBufferOptions, "buffer">): Promise<NanoBuffer> {
        const seed = opts.seed ?? randomSeed();
        const programAddress = opts.programAddress ?? NANOBUFFER_PROGRAM_ADDRESS;
        return new NanoBuffer(data, { ...opts, seed, buffer: await getBufferAddress({ authority: opts.authority, seed, programAddress }) });
    }

    assign(newAuthority: Address): TransactionPlan {
        return this.plan([getAssignInstruction({ ...this.accounts(), newAuthority })], NANOBUFFER_COMPUTE_UNITS.assign);
    }

    close(): TransactionPlan {
        return this.plan([getCloseInstruction(this.accounts())], NANOBUFFER_COMPUTE_UNITS.close);
    }

    private accounts(): NanoBufferAccounts {
        return { buffer: this.opts.buffer, authority: this.opts.authority, programAddress: this.programAddress };
    }

    protected firstWrite(shard: Shard): [BufferInstruction, number] {
        return [
            getWriteInstruction({ ...this.accounts(), ...shard }),
            NANOBUFFER_COMPUTE_UNITS.claim(shard.bytes.length, toAddress(this.opts.authority)),
        ];
    }

    protected write(shard: Shard): [BufferInstruction, number] {
        return [getWriteInstruction({ ...this.accounts(), ...shard }), NANOBUFFER_COMPUTE_UNITS.write(shard.bytes.length)];
    }
}
