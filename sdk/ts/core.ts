/**
 * Shared core of the nanobuffer and sigmabuffer SDKs: instruction plumbing,
 * exact transaction sizing, Compute Budget instructions and the upload
 * planner both `NanoBuffer` and `SigmaBuffer` build on.
 *
 * Everything returns Kit `Instruction`s (encoded with `@solana/codecs`),
 * which `@solana/kit` and `@solana/web3.js` v3 both accept as-is.
 */
import { address, createAddressWithSeed, getAddressEncoder, type Address } from "@solana/addresses";
import { addEncoderSizePrefix, getBytesEncoder, getStructEncoder, getU32Encoder, getU64Encoder, getU8Encoder, getUtf8Encoder } from "@solana/codecs";
import { AccountRole, type AccountMeta, type Instruction } from "@solana/instructions";
import type { TransactionSigner } from "@solana/signers";

// ---------------------------------------------------------------- constants

export const SYSTEM_PROGRAM_ADDRESS = address("11111111111111111111111111111111");
export const COMPUTE_BUDGET_PROGRAM_ADDRESS = address("ComputeBudget111111111111111111111111111111");
/** Largest account the runtime allows. */
export const MAX_ACCOUNT_SIZE = 10 * 1024 * 1024;
/** Both legacy (compact-u16) and v1 (u16) cap instruction data at 65535 bytes. */
export const MAX_INSTRUCTION_DATA = 0xffff;
export const LEGACY_TRANSACTION_SIZE_LIMIT = 1232;
export const V1_TRANSACTION_SIZE_LIMIT = 4096;
/** Compute units of a Compute Budget or System program instruction. */
export const BUILTIN_COMPUTE_UNITS = 150;

/** `sol_memcpy_` costs `max(10, n / 250)`. */
export const memcpyCost = (n: number) => Math.max(10, Math.floor(n / 250));

// ---------------------------------------------------------------- instructions

/** An address, or a Kit `TransactionSigner` that Kit will use to sign automatically. */
export type AddressOrSigner = Address | TransactionSigner;
export type BufferAccountMeta = AccountMeta & { readonly signer?: TransactionSigner };
export type BufferInstruction = Instruction & {
    readonly accounts: readonly BufferAccountMeta[];
    readonly data: Uint8Array;
};

export const toAddress = (a: AddressOrSigner): Address => (typeof a === "string" ? a : a.address);

export function meta(account: AddressOrSigner, role: AccountRole): BufferAccountMeta {
    const isSigner = role === AccountRole.WRITABLE_SIGNER || role === AccountRole.READONLY_SIGNER;
    // Only attach a signer where one is required, or Kit will try to sign with it.
    return typeof account === "string" || !isSigner ? { address: toAddress(account), role } : { address: account.address, role, signer: account };
}

export function instruction(programAddress: Address, accounts: BufferAccountMeta[], data: ArrayLike<number>): BufferInstruction {
    return { programAddress, accounts, data: data instanceof Uint8Array ? data : Uint8Array.from(data) };
}

/** `[bytes][tag: u32 LE]`: both programs read the tag from the end of the data. */
export const taggedEncoder = getStructEncoder([
    ["bytes", getBytesEncoder()],
    ["tag", getU32Encoder()],
]);

const createAccountEncoder = getStructEncoder([
    ["discriminator", getU32Encoder()],
    ["lamports", getU64Encoder()],
    ["space", getU64Encoder()],
    ["owner", getAddressEncoder()],
]);
const u32ArgEncoder = getStructEncoder([["discriminator", getU8Encoder()], ["value", getU32Encoder()]]);
const u64ArgEncoder = getStructEncoder([["discriminator", getU8Encoder()], ["value", getU64Encoder()]]);

/** System Program CreateAccount. */
export function getCreateAccountInstruction(input: {
    payer: AddressOrSigner;
    newAccount: AddressOrSigner;
    lamports: bigint;
    space: number;
    owner: Address;
}): BufferInstruction {
    return instruction(
        SYSTEM_PROGRAM_ADDRESS,
        [meta(input.payer, AccountRole.WRITABLE_SIGNER), meta(input.newAccount, AccountRole.WRITABLE_SIGNER)],
        createAccountEncoder.encode({ discriminator: 0, lamports: input.lamports, space: BigInt(input.space), owner: input.owner }),
    );
}

const createAccountWithSeedEncoder = getStructEncoder([
    ["discriminator", getU32Encoder()],
    ["base", getAddressEncoder()],
    ["seed", addEncoderSizePrefix(getUtf8Encoder(), getU64Encoder())],
    ["lamports", getU64Encoder()],
    ["space", getU64Encoder()],
    ["owner", getAddressEncoder()],
]);

/** Longest seed the System Program accepts. */
export const MAX_SEED_LENGTH = 32;

/**
 * System Program CreateAccountWithSeed: creates `newAccount`, which must be
 * `createAddressWithSeed(base, seed, owner)`. Only `payer` and `base` sign;
 * `base` is listed separately only when it isn't the payer.
 */
export function getCreateAccountWithSeedInstruction(input: {
    payer: AddressOrSigner;
    newAccount: Address;
    base: AddressOrSigner;
    seed: string;
    lamports: bigint;
    space: number;
    owner: Address;
}): BufferInstruction {
    const accounts = [meta(input.payer, AccountRole.WRITABLE_SIGNER), meta(input.newAccount, AccountRole.WRITABLE)];
    if (toAddress(input.base) !== toAddress(input.payer)) accounts.push(meta(input.base, AccountRole.READONLY_SIGNER));
    return instruction(
        SYSTEM_PROGRAM_ADDRESS,
        accounts,
        createAccountWithSeedEncoder.encode({ discriminator: 3, base: toAddress(input.base), seed: input.seed, lamports: input.lamports, space: BigInt(input.space), owner: input.owner }),
    );
}

const SEED_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/** A random 12-character seed (about 70 bits), short to keep the create transaction small. */
export function randomSeed(length = 12): string {
    const bytes = globalThis.crypto.getRandomValues(new Uint8Array(length));
    return Array.from(bytes, (b) => SEED_ALPHABET[b % SEED_ALPHABET.length]).join("");
}

/** The address of a buffer created with `seed` and `authority` as the base. */
export function getBufferAddress(input: { authority: AddressOrSigner; seed: string; programAddress: Address }): Promise<Address> {
    return createAddressWithSeed({ baseAddress: toAddress(input.authority), programAddress: input.programAddress, seed: input.seed });
}

export function getSetComputeUnitLimitInstruction(units: number): BufferInstruction {
    return instruction(COMPUTE_BUDGET_PROGRAM_ADDRESS, [], u32ArgEncoder.encode({ discriminator: 2, value: units }));
}
export function getSetComputeUnitPriceInstruction(microLamports: bigint): BufferInstruction {
    return instruction(COMPUTE_BUDGET_PROGRAM_ADDRESS, [], u64ArgEncoder.encode({ discriminator: 3, value: microLamports }));
}
export function getSetLoadedAccountsDataSizeLimitInstruction(bytes: number): BufferInstruction {
    return instruction(COMPUTE_BUDGET_PROGRAM_ADDRESS, [], u32ArgEncoder.encode({ discriminator: 4, value: bytes }));
}

// ---------------------------------------------------------------- transaction size

export type TransactionVersion = "legacy" | 0 | 1;

/** Same shape as Kit's / web3.js v3's `V1TransactionConfig`. */
export interface V1TransactionConfig {
    computeUnitLimit?: number;
    heapSize?: number;
    loadedAccountsDataSizeLimit?: number;
    priorityFeeLamports?: bigint;
}

const shortVecLength = (n: number) => (n < 0x80 ? 1 : n < 0x4000 ? 2 : 3);

/**
 * Exact serialized size (signatures included) of a transaction with these
 * instructions, without address lookup tables.
 */
export function getTransactionSize(
    feePayer: Address,
    instructions: readonly Instruction[],
    version: TransactionVersion,
    config: V1TransactionConfig = {},
): number {
    const signers = new Set<Address>([feePayer]);
    const keys = new Set<Address>([feePayer]);
    for (const ix of instructions) {
        keys.add(ix.programAddress);
        for (const a of ix.accounts ?? []) {
            keys.add(a.address);
            if (a.role === AccountRole.READONLY_SIGNER || a.role === AccountRole.WRITABLE_SIGNER) signers.add(a.address);
        }
    }
    const numAccounts = (ix: Instruction) => ix.accounts?.length ?? 0;
    const dataLength = (ix: Instruction) => ix.data?.length ?? 0;

    if (version === 1) {
        const configWords =
            (config.priorityFeeLamports !== undefined ? 2 : 0) +
            (config.computeUnitLimit !== undefined ? 1 : 0) +
            (config.loadedAccountsDataSizeLimit !== undefined ? 1 : 0) +
            (config.heapSize !== undefined ? 1 : 0);
        let size = 1 + 3 + 4 + 32 + 1 + 1 + 32 * keys.size + 4 * configWords + 64 * signers.size;
        for (const ix of instructions) size += 4 + numAccounts(ix) + dataLength(ix);
        return size;
    }

    let size = shortVecLength(signers.size) + 64 * signers.size;
    size += version === 0 ? 1 : 0; // version prefix
    size += 3 + shortVecLength(keys.size) + 32 * keys.size + 32 + shortVecLength(instructions.length);
    for (const ix of instructions) {
        size += 1 + shortVecLength(numAccounts(ix)) + numAccounts(ix) + shortVecLength(dataLength(ix)) + dataLength(ix);
    }
    size += version === 0 ? 1 : 0; // empty lookup table list
    return size;
}


// ---------------------------------------------------------------- planner

export interface BufferPlannerOptions {
    /**
     * The buffer account. With `seed`, it is the seed-derived address (see
     * `create()`), and nothing extra signs. Without, it is a keypair that
     * signs its CreateAccount.
     */
    buffer: AddressOrSigner;
    /** Create the buffer with CreateAccountWithSeed, from this seed and the authority as base. */
    seed?: string;
    authority: AddressOrSigner;
    /** Pays fees (and rent on `createAccount`). Defaults to the authority. */
    payer?: AddressOrSigner;
    /** Defaults to 0. Use 1 for 4096-byte transactions. */
    version?: TransactionVersion;
    /** Defaults to 1232 for legacy/v0 and 4096 for v1. */
    maxTransactionSize?: number;
    /** Priority fee. Converted to a flat `priorityFeeLamports` for v1. */
    microLamportsPerComputeUnit?: bigint;
    /** Extra CUs on top of the exact amount. Defaults to 0. */
    computeUnitMargin?: number;
    /** Bytes of the program's executable data, for the loaded-data limit. Defaults to 8 KiB. */
    programDataSize?: number;
}

export interface Shard {
    offset: number;
    bytes: Uint8Array;
}

export interface TransactionPlan {
    /** Ready to use with Kit or web3.js v3. Includes Compute Budget instructions for legacy/v0. */
    instructions: BufferInstruction[];
    /** Set for v1 transactions only; pass to `setTransactionMessageConfig` / `transactionConfig`. */
    config?: V1TransactionConfig;
    computeUnitLimit: number;
    loadedAccountsDataSizeLimit: number;
    /** Serialized size of the signed transaction. */
    size: number;
    shard?: Shard;
}

/** Bytes the runtime adds to every account when computing rent. */
export const ACCOUNT_STORAGE_OVERHEAD = 128;
/** Rent-exempt lamports per byte: 3,480 lamports per byte-year, times the 2-year exemption threshold. */
export const RENT_EXEMPT_LAMPORTS_PER_BYTE = 6_960n;

/**
 * The rent-exempt minimum balance for an account of `size` bytes, as
 * mainnet computes it today. Pass your RPC's `getMinimumBalanceForRentExemption`
 * to `upload` instead if your cluster differs.
 */
export function rentExemption(size: number): bigint {
    return BigInt(size + ACCOUNT_STORAGE_OVERHEAD) * RENT_EXEMPT_LAMPORTS_PER_BYTE;
}

/** How `upload` talks to the network: bring your own client. */
export interface UploadOptions {
    /**
     * Signs and sends one transaction. Resolve once it has landed (or
     * failed: failures are fine, missing writes are sent again).
     */
    send: (plan: TransactionPlan) => Promise<unknown>;
    /** The buffer account's data, or null if it doesn't exist. */
    read: (address: Address) => Promise<Uint8Array | null | undefined>;
    /** The rent-exempt minimum for `size` bytes. Defaults to `rentExemption(size)`. */
    rent?: (size: number) => Promise<bigint> | bigint;
    /** Rounds of resending missing writes before giving up. Defaults to 5. */
    rounds?: number;
    /** Most transactions in flight at once. Defaults to all of them. */
    concurrency?: number;
    /** Called after each read with how many shards are still missing. */
    onProgress?: (missing: number, total: number) => void;
}

export interface UploadResult {
    address: Address;
    /** sha256 of the data, matched against the account's payload. */
    sha256: Uint8Array;
    /** Transactions sent, resends included. */
    transactions: number;
}

/** Cost model charges loaded account data per 32 KiB page. */
const LOADED_DATA_PAGE = 32 * 1024;
/** Each loaded account counts 64 bytes on top of its data. */
const ACCOUNT_BASE_SIZE = 64;
/** Bytes every program instruction spends on its trailing u32 tag. */
const TAG_SIZE = 4;

/**
 * Plans a whole upload: shards the data so each transaction is filled to the
 * byte for the chosen format, with exact compute unit and loaded-data limits.
 */
export abstract class BufferPlanner {
    readonly data: Uint8Array;
    /** Account size: `header + data.length`. */
    readonly size: number;
    readonly shards: readonly Shard[];
    readonly version: TransactionVersion;
    readonly maxTransactionSize: number;
    readonly programAddress: Address;
    protected readonly opts: BufferPlannerOptions;

    protected constructor(
        data: Uint8Array,
        opts: BufferPlannerOptions,
        programAddress: Address,
        /** Bytes before the payload in the account. */
        readonly header: number,
    ) {
        this.opts = opts;
        this.data = data;
        this.programAddress = programAddress;
        this.size = header + data.length;
        if (this.size > MAX_ACCOUNT_SIZE) throw new RangeError(`buffer would exceed ${MAX_ACCOUNT_SIZE} bytes`);
        this.version = opts.version ?? 0;
        this.maxTransactionSize = opts.maxTransactionSize ?? (this.version === 1 ? V1_TRANSACTION_SIZE_LIMIT : LEGACY_TRANSACTION_SIZE_LIMIT);
        this.shards = this.computeShards();
    }

    /** The first shard's instruction and its exact compute units. */
    protected abstract firstWrite(shard: Shard): [BufferInstruction, number];
    /** A Write of `shard` and its exact compute units. */
    protected abstract write(shard: Shard): [BufferInstruction, number];

    /** The buffer account's address. */
    get address(): Address {
        return toAddress(this.opts.buffer);
    }

    get payer(): AddressOrSigner {
        return this.opts.payer ?? this.opts.authority;
    }

    /**
     * Uploads the data: creates the account (or picks up where an earlier
     * upload stopped, if it exists), sends every write in parallel, then
     * reads the account back and resends whatever is missing until its
     * sha256 matches. Works with any client through `send` and `read`.
     */
    async upload(options: UploadOptions): Promise<UploadResult> {
        const { send, read, onProgress } = options;
        const rounds = options.rounds ?? 5;
        let transactions = 0;
        const sendAll = async (plans: TransactionPlan[]) => {
            transactions += plans.length;
            const width = options.concurrency ?? plans.length;
            for (let i = 0; i < plans.length; i += width) {
                await Promise.all(plans.slice(i, i + width).map((plan) => send(plan).catch(() => undefined)));
            }
        };
        const fetch = async () => (await read(this.address)) ?? null;

        let account = await fetch();
        if (!account) {
            const lamports = await (options.rent?.(this.size) ?? rentExemption(this.size));
            let failure: unknown;
            transactions++;
            await send(this.createAccount(lamports)).catch((e) => (failure = e));
            account = await fetch();
            if (!account) throw failure ?? new Error("the buffer account wasn't created");
        }
        if (account.length !== this.size) throw new Error(`${this.address} already exists with a different size`);

        for (let round = 0; ; round++) {
            const pending = this.pendingWrites(account);
            onProgress?.(pending.length, this.shards.length);
            if (pending.length === 0) break;
            if (round > rounds) throw new Error(`${pending.length} of ${this.shards.length} writes still missing after ${rounds} resends`);
            await sendAll(pending);
            account = await fetch();
            if (!account) throw new Error("the buffer account disappeared");
        }
        const { ok, expected } = await this.verify(account);
        if (!ok) throw new Error("the buffer's sha256 doesn't match the data");
        return { address: this.address, sha256: expected, transactions };
    }

    /** Creates the account with the first shard written. `lamports` = rent exemption for `size`. */
    createAccount(lamports: bigint): TransactionPlan {
        return this.createPlan(this.shards[0]!, lamports);
    }

    /** One Write per remaining shard; they can be sent in parallel. */
    writes(): TransactionPlan[] {
        return this.shards.slice(1).map((s) => this.writePlan(s));
    }

    /** Indices into `shards` whose bytes are not yet on chain. */
    missingShards(accountData: Uint8Array): number[] {
        const missing: number[] = [];
        this.shards.forEach((s, i) => {
            const start = this.header + s.offset;
            if (!equal(accountData.subarray(start, start + s.bytes.length), s.bytes)) missing.push(i);
        });
        return missing;
    }

    /** A plain Write of `shards[index]`, for (re)sending it into an existing buffer. */
    shardWrite(index: number): TransactionPlan {
        return this.writePlan(this.shards[index]!);
    }

    /** Write plans for every shard whose bytes are not yet on chain (self-healing). */
    pendingWrites(accountData: Uint8Array): TransactionPlan[] {
        return this.missingShards(accountData).map((i) => this.shardWrite(i));
    }

    /** True when the account holds exactly this data. */
    isComplete(accountData: Uint8Array): boolean {
        return accountData.length === this.size && equal(accountData.subarray(this.header), this.data);
    }

    /** sha256 of the data this planner uploads. */
    expectedHash(): Promise<Uint8Array> {
        return sha256(this.data);
    }

    /**
     * Hashes the account's payload (after the header) and compares it with
     * the sha256 of the input. `ok` also requires the exact account size.
     */
    async verify(accountData: Uint8Array): Promise<{ ok: boolean; expected: Uint8Array; actual: Uint8Array }> {
        const [expected, actual] = await Promise.all([this.expectedHash(), sha256(accountData.subarray(this.header))]);
        return { ok: accountData.length === this.size && equal(expected, actual), expected, actual };
    }

    /** The seed the buffer is created from, if it uses one. */
    get seed(): string | undefined {
        return this.opts.seed;
    }

    protected createPlan(shard: Shard, lamports: bigint): TransactionPlan {
        const { seed } = this.opts;
        if (seed !== undefined && new TextEncoder().encode(seed).length > MAX_SEED_LENGTH) throw new RangeError(`seed is over ${MAX_SEED_LENGTH} bytes`);
        const create =
            seed === undefined
                ? getCreateAccountInstruction({ payer: this.payer, newAccount: this.opts.buffer, lamports, space: this.size, owner: this.programAddress })
                : getCreateAccountWithSeedInstruction({ payer: this.payer, newAccount: this.address, base: this.opts.authority, seed, lamports, space: this.size, owner: this.programAddress });
        const [first, units] = this.firstWrite(shard);
        return this.plan([create, first], BUILTIN_COMPUTE_UNITS + units, shard);
    }

    protected writePlan(shard: Shard): TransactionPlan {
        const [ix, units] = this.write(shard);
        return this.plan([ix], units, shard);
    }

    protected plan(programInstructions: BufferInstruction[], programUnits: number, shard?: Shard): TransactionPlan {
        const margin = this.opts.computeUnitMargin ?? 0;
        const price = this.opts.microLamportsPerComputeUnit;
        const loadedAccountsDataSizeLimit = this.loadedDataLimit();
        const feePayer = toAddress(this.payer);

        if (this.version === 1) {
            const computeUnitLimit = programUnits + margin;
            const config: V1TransactionConfig = { computeUnitLimit, loadedAccountsDataSizeLimit };
            if (price) config.priorityFeeLamports = (BigInt(computeUnitLimit) * price + 999_999n) / 1_000_000n;
            const size = getTransactionSize(feePayer, programInstructions, 1, config);
            return { instructions: programInstructions, config, computeUnitLimit, loadedAccountsDataSizeLimit, size, shard };
        }

        const budgetCount = price ? 3 : 2;
        const computeUnitLimit = programUnits + budgetCount * BUILTIN_COMPUTE_UNITS + margin;
        const budget = [
            getSetComputeUnitLimitInstruction(computeUnitLimit),
            getSetLoadedAccountsDataSizeLimitInstruction(loadedAccountsDataSizeLimit),
            ...(price ? [getSetComputeUnitPriceInstruction(price)] : []),
        ];
        const instructions = [...budget, ...programInstructions];
        const size = getTransactionSize(feePayer, instructions, this.version);
        return { instructions, computeUnitLimit, loadedAccountsDataSizeLimit, size, shard };
    }

    /**
     * Loaded data = buffer + program + 64 bytes per account, rounded up to the
     * 32 KiB page the cost model charges for anyway.
     */
    private loadedDataLimit(): number {
        const estimate = this.size + (this.opts.programDataSize ?? 8 * 1024) + 8 * ACCOUNT_BASE_SIZE;
        return Math.ceil(estimate / LOADED_DATA_PAGE) * LOADED_DATA_PAGE;
    }

    /** Largest payload that keeps `build(n)` within the transaction size limit. */
    private capacity(build: (n: number) => TransactionPlan): number {
        const max = this.maxTransactionSize;
        let n = Math.min(MAX_INSTRUCTION_DATA - TAG_SIZE, Math.max(0, max - build(0).size));
        while (n > 0 && build(n).size > max) n--;
        if (build(n).size > max) throw new Error("transaction size limit too small for a buffer instruction");
        return n;
    }

    private computeShards(): Shard[] {
        const zeros = (n: number) => new Uint8Array(n);
        const firstCap = this.capacity((n) => this.createPlan({ offset: 0, bytes: zeros(n) }, 0n));
        const writeCap = this.capacity((n) => this.writePlan({ offset: 0, bytes: zeros(n) }));
        if (writeCap === 0) throw new Error("transaction size limit too small for a write");

        const shards: Shard[] = [{ offset: 0, bytes: this.data.subarray(0, firstCap) }];
        for (let offset = firstCap; offset < this.data.length; offset += writeCap) {
            shards.push({ offset, bytes: this.data.subarray(offset, offset + writeCap) });
        }
        return shards;
    }
}

/** sha256 via Web Crypto (browsers, Node 19+, Deno, Bun). */
export async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
    return new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>));
}

export const toHex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

export function equal(a: Uint8Array, b: Uint8Array): boolean {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
}
