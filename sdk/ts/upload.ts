/**
 * Uploading: cut the data into chunks that each fill one transaction, create
 * the buffer with the first chunk, write the rest in parallel, then read the
 * account back and resend whatever is missing.
 */
import {
    appendTransactionMessageInstructions,
    createAddressWithSeed,
    createTransactionMessage,
    fetchEncodedAccount,
    getAddressEncoder,
    getTransactionMessageSize,
    getTransactionMessageSizeLimit,
    setTransactionMessageComputeUnitLimit,
    setTransactionMessageComputeUnitPrice,
    setTransactionMessageFeePayer,
    setTransactionMessageFeePayerSigner,
    setTransactionMessageLoadedAccountsDataSizeLimit,
    setTransactionMessagePriorityFeeLamports,
    type Address,
    type ClientWithPayer,
    type ClientWithRpc,
    type Base58EncodedBytes,
    type GetAccountInfoApi,
    type GetProgramAccountsApi,
    type Rpc,
    type Instruction,
    type TransactionMessage,
    type TransactionMessageWithFeePayer,
    type TransactionSigner,
    type TransactionVersion,
} from "@solana/kit";
import { createAccountWithSeed, getWriteInstruction, headerSize, NANOBUFFER_PROGRAM_ADDRESS, rentExemption, toAddress } from "./program";

/** One transaction of an upload: a Kit transaction message with its fee payer and exact limits set. */
export type UploadTransaction = TransactionMessage & TransactionMessageWithFeePayer;

export interface PlanOptions {
    /** Writes to the buffer and can close it. */
    authority: Address | TransactionSigner;
    /** Pays the fees and the deposit. Default: the authority. */
    payer?: Address | TransactionSigner;
    /** Your sigmabuffer deployment. Default: the shared nanobuffer program. */
    program?: Address;
    /**
     * Names the buffer: the same authority, seed and program always give the
     * same address. Default: derived from the data's sha256, so uploading
     * the same data again finds the same buffer and carries on.
     */
    seed?: string;
    /** `1` (default) for 4096-byte transactions; `0` or `"legacy"` for 1232-byte ones. */
    version?: TransactionVersion;
    /** Priority fee in micro-lamports per compute unit. Default: none. */
    computeUnitPrice?: bigint;
}

export interface UploadPlan {
    /** The buffer account. Pass it to your program. */
    address: Address;
    seed: string;
    /** Lamports the buffer holds while it is open. Closing it returns them to the authority. */
    deposit: bigint;
    /** Creates the buffer and writes chunk 0 in one transaction. In nanobuffer that write claims the buffer. */
    create: UploadTransaction;
    /** `writes[i]` writes chunk `i`. Send them in any order, in parallel, as often as needed. */
    writes: UploadTransaction[];
    /** The chunks whose bytes are not in the account yet. Throws if the account is not this buffer's size. */
    missing(accountData: Uint8Array): number[];
}

export class UploadError extends Error {
    override name = "UploadError";
    constructor(
        /**
         * - `"create"`: the buffer could not be created; `cause` is the transaction's error.
         * - `"size"`: an account of another size is at the buffer's address; choose another `seed`.
         * - `"incomplete"`: chunks are still missing after every resend; upload again to carry on.
         */
        readonly reason: "create" | "size" | "incomplete",
        /** The buffer account. Unless the reason is `"create"`, it exists and holds a deposit only its authority can reclaim, by closing it. */
        readonly address: Address,
        message: string,
        options?: ErrorOptions,
    ) {
        super(message, options);
    }
}

/** Compute units of a System or Compute Budget instruction. */
const BUILTIN_UNITS = 150;
/** `sol_memcpy_` costs `max(10, n / 250)`. */
const memcpyUnits = (n: number) => Math.max(10, Math.floor(n / 250));
/** The cost model charges loaded account data per 32 KiB page. */
const PAGE = 32 * 1024;
/** Longest instruction data any transaction format carries, less the write's u32 tag. */
const MAX_CHUNK = 0xffff - 4;
const MAX_ACCOUNT_SIZE = 10 * 1024 * 1024;
const SEED_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/** Exact compute units of a nanobuffer or sigmabuffer Write of `n` bytes. */
function writeUnits(n: number, nano: boolean, claimedBy?: Address): number {
    if (!nano) return 30 + memcpyUnits(n);
    if (!claimedBy) return 31 + memcpyUnits(n);
    // A claim costs 3 CU more per leading all-zero 8-byte word of the authority's key.
    const key = getAddressEncoder().encode(claimedBy);
    let zeroWords = 0;
    while (zeroWords < 3 && key.subarray(zeroWords * 8, zeroWords * 8 + 8).every((b) => b === 0)) zeroWords++;
    return 39 + 3 * zeroWords + memcpyUnits(n);
}

/**
 * Plans an upload without sending anything: the buffer's address, and one
 * ready transaction message per step. Use it to sign and send yourself, for
 * example to sign many chunks with one wallet approval; `upload` does the
 * same steps with a client.
 */
export async function planUpload(data: Uint8Array, options: PlanOptions): Promise<UploadPlan> {
    const program = options.program ?? NANOBUFFER_PROGRAM_ADDRESS;
    const header = headerSize(program);
    const size = header + data.length;
    if (size > MAX_ACCOUNT_SIZE) throw new RangeError(`the buffer would exceed ${MAX_ACCOUNT_SIZE} bytes`);
    const { authority, version = 1, computeUnitPrice: price } = options;
    const payer = options.payer ?? authority;
    const seed = options.seed ?? Array.from(await sha256(data), (b) => SEED_ALPHABET[b % SEED_ALPHABET.length]).slice(0, 12).join("");
    const address = await createAddressWithSeed({ baseAddress: toAddress(authority), programAddress: program, seed });
    const deposit = rentExemption(size);
    // Loaded data: the buffer, the program and 64 bytes per account, in whole pages.
    const loaded = Math.ceil((size + 8 * 1024 + 8 * 64) / PAGE) * PAGE;

    const message = (instructions: Instruction[], units: number): UploadTransaction => {
        const base = appendTransactionMessageInstructions(instructions, createTransactionMessage({ version }) as TransactionMessage);
        const m = typeof payer === "string" ? setTransactionMessageFeePayer(payer, base) : setTransactionMessageFeePayerSigner(payer, base);
        if (m.version === 1) {
            const limited = setTransactionMessageLoadedAccountsDataSizeLimit(loaded, setTransactionMessageComputeUnitLimit(units, m));
            return price ? setTransactionMessagePriorityFeeLamports((BigInt(units) * price + 999_999n) / 1_000_000n, limited) : limited;
        }
        // Each Compute Budget instruction costs compute too.
        const total = units + (price ? 3 : 2) * BUILTIN_UNITS;
        const limited = setTransactionMessageLoadedAccountsDataSizeLimit(loaded, setTransactionMessageComputeUnitLimit(total, m));
        return price ? setTransactionMessageComputeUnitPrice(price, limited) : limited;
    };
    const write = (offset: number, bytes: Uint8Array) => getWriteInstruction({ buffer: address, authority, program, offset, bytes });
    const createMessage = (bytes: Uint8Array) =>
        message(
            [createAccountWithSeed({ payer, newAccount: address, base: authority, seed, lamports: deposit, space: size, owner: program }), write(0, bytes)],
            BUILTIN_UNITS + writeUnits(bytes.length, header > 0, toAddress(authority)),
        );
    const writeMessage = (offset: number, bytes: Uint8Array) => message([write(offset, bytes)], writeUnits(bytes.length, header > 0));

    /** The most bytes `build` can carry and still fit the transaction. */
    const capacity = (build: (bytes: Uint8Array) => UploadTransaction) => {
        const empty = build(new Uint8Array());
        const room = getTransactionMessageSizeLimit(empty) - getTransactionMessageSize(empty);
        let n = Math.min(MAX_CHUNK, room);
        while (n > 0 && getTransactionMessageSize(build(new Uint8Array(n))) > getTransactionMessageSizeLimit(empty)) n--;
        if (n <= 0) throw new Error("the transaction has no room for data");
        return n;
    };
    const first = capacity(createMessage);
    const rest = capacity((bytes) => writeMessage(0, bytes));
    const chunks = [{ offset: 0, bytes: data.subarray(0, first) }];
    for (let offset = first; offset < data.length; offset += rest) chunks.push({ offset, bytes: data.subarray(offset, offset + rest) });

    return {
        address,
        seed,
        deposit,
        create: createMessage(chunks[0]!.bytes),
        writes: chunks.map((c) => writeMessage(c.offset, c.bytes)),
        missing(accountData) {
            if (accountData.length !== size) throw new UploadError("size", address, `${address} holds ${accountData.length} bytes, not the ${size} this upload needs`);
            return chunks.flatMap((c, i) => (c.bytes.every((b, k) => accountData[header + c.offset + k] === b) ? [] : [i]));
        },
    };
}

/** A Kit client: `createClient().use(payer(signer)).use(solanaRpc({ rpcUrl }))`. */
export type KitClient = ClientWithPayer &
    ClientWithRpc<GetAccountInfoApi> & { sendTransaction(transaction: UploadTransaction): Promise<unknown> };

/** Any other way to reach the network. */
export interface Transport {
    /** Signs and sends one transaction, and resolves once it has landed. It may reject: what is missing is sent again. */
    send(transaction: UploadTransaction): Promise<unknown>;
    /** The account's data, or null if it doesn't exist. */
    read(address: Address): Promise<Uint8Array | null>;
}

export interface UploadOptions extends Partial<PlanOptions> {
    /** Most transactions in flight at once. Default 10. */
    concurrency?: number;
    /** Called after each look at the account, with the bytes in place so far. */
    onProgress?: (progress: { written: number; total: number }) => void;
}

/** Times the missing chunks are sent again before giving up. */
const RESENDS = 5;

/**
 * Puts `data` in a buffer account and resolves to its address once every
 * byte is there. Safe to run again: it finds the same buffer (see `seed`)
 * and sends only what is missing.
 *
 * With a Kit client, the client's payer pays and is the authority unless
 * you pass another. With a `Transport`, pass `authority`.
 */
export async function upload(client: KitClient, data: Uint8Array, options?: UploadOptions): Promise<Address>;
export async function upload(transport: Transport, data: Uint8Array, options: UploadOptions & Pick<PlanOptions, "authority">): Promise<Address>;
export async function upload(client: KitClient | Transport, data: Uint8Array, options: UploadOptions = {}): Promise<Address> {
    const kit = "sendTransaction" in client ? client : undefined;
    const { send, read }: Transport = kit
        ? {
              send: (transaction) => kit.sendTransaction(transaction),
              read: async (address) => {
                  const account = await fetchEncodedAccount(kit.rpc, address, { commitment: "confirmed" });
                  return account.exists ? (account.data as Uint8Array) : null;
              },
          }
        : (client as Transport);
    const plan = await planUpload(data, { ...options, authority: options.authority ?? kit!.payer, payer: kit?.payer ?? options.payer });
    const sendAll = async (transactions: UploadTransaction[]) => {
        let next = 0;
        const worker = async () => {
            while (next < transactions.length) await send(transactions[next++]!).catch(() => {}); // the account says what landed
        };
        await Promise.all(Array.from({ length: options.concurrency ?? 10 }, worker));
    };

    let account = await read(plan.address);
    if (!account) {
        const failure = await send(plan.create).then(() => undefined, (e: unknown) => e ?? new Error("send rejected"));
        account = await read(plan.address);
        if (!account) throw new UploadError("create", plan.address, `the buffer ${plan.address} wasn't created`, { cause: failure });
    }
    for (let round = 0; ; round++) {
        const missing = plan.missing(account);
        const left = missing.reduce((n, i) => n + chunkLength(plan.writes[i]!, options.program ?? NANOBUFFER_PROGRAM_ADDRESS), 0);
        options.onProgress?.({ written: data.length - left, total: data.length });
        if (missing.length === 0) return plan.address;
        if (round > RESENDS) throw new UploadError("incomplete", plan.address, `${missing.length} of ${plan.writes.length} chunks are still missing from ${plan.address}`);
        await sendAll(missing.map((i) => plan.writes[i]!));
        account = await read(plan.address);
        if (!account) throw new UploadError("incomplete", plan.address, `the buffer ${plan.address} was closed during the upload`);
    }
}

/**
 * Every open buffer of `authority`, largest first: each holds a deposit until
 * it is closed. With `program`, every buffer of that sigmabuffer, which all
 * belong to its one authority.
 */
export async function findBuffers(rpc: Rpc<GetProgramAccountsApi>, input: { authority: Address; program?: Address }): Promise<{ address: Address; size: number; deposit: bigint }[]> {
    const program = input.program ?? NANOBUFFER_PROGRAM_ADDRESS;
    const filters = headerSize(program) ? [{ memcmp: { offset: 0n, bytes: input.authority as string as Base58EncodedBytes, encoding: "base58" as const } }] : [];
    const found = await rpc.getProgramAccounts(program, { encoding: "base64", commitment: "confirmed", dataSlice: { offset: 0, length: 0 }, filters }).send();
    return found.map(({ pubkey, account }) => ({ address: pubkey, size: Number(account.space), deposit: BigInt(account.lamports) })).sort((a, b) => b.size - a.size);
}

/** Payload bytes of a write transaction: its Write's data, less the tag. */
const chunkLength = (transaction: UploadTransaction, program: Address) => transaction.instructions.find((ix) => ix.programAddress === program)!.data!.length - 4;

async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
    return new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>));
}
