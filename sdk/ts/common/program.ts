/**
 * What nanobuffer and sigmabuffer have in common: Write and Close, and the
 * System Program instructions that create a buffer account.
 */
import {
    AccountRole,
    address,
    addEncoderSizePrefix,
    getAddressEncoder,
    getBytesEncoder,
    getStructEncoder,
    getU32Encoder,
    getU64Encoder,
    getUtf8Encoder,
    type AccountMeta,
    type AccountSignerMeta,
    type Address,
    type Instruction,
    type TransactionSigner,
} from "@solana/kit";

/**
 * A buffer program and its account layout: nanobuffer keeps the 32-byte
 * authority before the data, a sigmabuffer keeps nothing but the data.
 */
export interface BufferProgram {
    address: Address;
    /** Bytes before the data in each account. */
    header: number;
}

export type BufferInstruction = Instruction & { accounts: (AccountMeta | AccountSignerMeta)[]; data: Uint8Array };

export interface BufferAccounts {
    address: Address;
    /** The buffer's authority. A `TransactionSigner` signs when Kit signs the transaction. */
    authority: Address | TransactionSigner;
    program: BufferProgram;
}

export const toAddress = (a: Address | TransactionSigner): Address => (typeof a === "string" ? a : a.address);

export function meta(account: Address | TransactionSigner, role: AccountRole): AccountMeta | AccountSignerMeta {
    const signs = role === AccountRole.WRITABLE_SIGNER || role === AccountRole.READONLY_SIGNER;
    // Only attach a signer where one is required, or Kit will try to sign with it.
    return typeof account === "string" || !signs ? { address: toAddress(account), role } : { address: account.address, role, signer: account };
}

/** @internal An instruction to `program` with `[buffer (writable), authority (writable, signer), ...extra]`. */
export const bufferInstruction = (input: Omit<BufferAccounts, "program"> & { program: Address }, data: ArrayLike<number>, extra: AccountMeta[] = []): BufferInstruction => ({
    programAddress: input.program,
    accounts: [meta(input.address, AccountRole.WRITABLE), meta(input.authority, AccountRole.WRITABLE_SIGNER), ...extra],
    data: Uint8Array.from(data),
});

/** `[bytes][tag: u32 LE]`: both programs read the tag from the end of the data. */
const writeEncoder = getStructEncoder([
    ["bytes", getBytesEncoder()],
    ["tag", getU32Encoder()],
]);

/**
 * Writes `bytes` at `offset` into the buffer's data. In nanobuffer the first
 * Write to a fresh buffer claims it for `authority`, so it must be in the
 * transaction that creates the account: in between, anyone could claim the
 * buffer and close it for the deposit. The client does this for you.
 */
export function getWriteInstruction(input: BufferAccounts & { offset: number; bytes: Uint8Array }): BufferInstruction {
    const tag = input.program.header + input.offset;
    if (!Number.isInteger(input.offset) || input.offset < 0 || tag > 0xffff_ffff) throw new RangeError("offset must fit a u32");
    return bufferInstruction({ ...input, program: input.program.address }, writeEncoder.encode({ bytes: input.bytes, tag }));
}

/** Closes the buffer. Its whole deposit goes to `authority`. */
export function getCloseInstruction(input: BufferAccounts): BufferInstruction {
    return bufferInstruction({ ...input, program: input.program.address }, []);
}

// ---------------------------------------------------------------- System Program

export const SYSTEM_PROGRAM_ADDRESS = address("11111111111111111111111111111111");

const seedEncoder = addEncoderSizePrefix(getUtf8Encoder(), getU64Encoder());
const createAccountWithSeedEncoder = getStructEncoder([["discriminator", getU32Encoder()], ["base", getAddressEncoder()], ["seed", seedEncoder], ["lamports", getU64Encoder()], ["space", getU64Encoder()], ["owner", getAddressEncoder()]]);

/**
 * System Program CreateAccountWithSeed, in one instruction. It fails on an
 * address that already holds lamports, so it is only for seeds nobody can
 * predict: the sigmabuffer deploy's.
 */
export function createAccountWithSeed(input: { payer: Address | TransactionSigner; newAccount: Address; seed: string; lamports: bigint; space: number; owner: Address }): BufferInstruction {
    const data = createAccountWithSeedEncoder.encode({ discriminator: 3, base: toAddress(input.payer), seed: input.seed, lamports: input.lamports, space: BigInt(input.space), owner: input.owner });
    return { programAddress: SYSTEM_PROGRAM_ADDRESS, accounts: [meta(input.payer, AccountRole.WRITABLE_SIGNER), meta(input.newAccount, AccountRole.WRITABLE)], data: Uint8Array.from(data) };
}

const transferEncoder = getStructEncoder([["discriminator", getU32Encoder()], ["lamports", getU64Encoder()]]);
const allocateWithSeedEncoder = getStructEncoder([["discriminator", getU32Encoder()], ["base", getAddressEncoder()], ["seed", seedEncoder], ["space", getU64Encoder()], ["owner", getAddressEncoder()]]);
const assignWithSeedEncoder = getStructEncoder([["discriminator", getU32Encoder()], ["base", getAddressEncoder()], ["seed", seedEncoder], ["owner", getAddressEncoder()]]);

/**
 * Creates `newAccount`, which must be `createAddressWithSeed(base, seed,
 * owner)`, with three System Program instructions: Transfer, AllocateWithSeed
 * and AssignWithSeed. Unlike CreateAccountWithSeed, these work on an address
 * that already holds lamports, so nobody can block a buffer's address by
 * sending it some. Only `payer` and `base` sign.
 */
export function createBufferAccount(input: {
    payer: Address | TransactionSigner;
    newAccount: Address;
    base: Address | TransactionSigner;
    seed: string;
    lamports: bigint;
    space: number;
    owner: Address;
}): BufferInstruction[] {
    const { seed, owner } = input;
    const base = toAddress(input.base);
    const seeded = [meta(input.newAccount, AccountRole.WRITABLE), meta(input.base, AccountRole.READONLY_SIGNER)];
    const system = (accounts: (AccountMeta | AccountSignerMeta)[], data: ArrayLike<number>): BufferInstruction => ({ programAddress: SYSTEM_PROGRAM_ADDRESS, accounts, data: Uint8Array.from(data) });
    return [
        system([meta(input.payer, AccountRole.WRITABLE_SIGNER), meta(input.newAccount, AccountRole.WRITABLE)], transferEncoder.encode({ discriminator: 2, lamports: input.lamports })),
        system(seeded, allocateWithSeedEncoder.encode({ discriminator: 9, base, seed, space: BigInt(input.space), owner })),
        system(seeded, assignWithSeedEncoder.encode({ discriminator: 10, base, seed, owner })),
    ];
}

/** Rent-exempt lamports for an account of `space` bytes: 6,960 per byte, 128 bytes of overhead included. */
export const rentExemption = (space: number): bigint => BigInt(space + 128) * 6_960n;
