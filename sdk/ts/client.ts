/**
 * The client: cut the data into chunks that each fill one transaction, create
 * the buffer with the first chunk, write the rest in parallel, then read the
 * account back and send again whatever is missing.
 */
import {
    appendTransactionMessageInstructions,
    compileTransaction,
    createAddressWithSeed,
    createTransactionMessage,
    fetchEncodedAccount,
    getAddressEncoder,
    getBase64EncodedWireTransaction,
    setTransactionMessageLifetimeUsingBlockhash,
    getTransactionMessageSize,
    getTransactionMessageSizeLimit,
    setTransactionMessageComputeUnitLimit,
    setTransactionMessageFeePayer,
    setTransactionMessageFeePayerSigner,
    setTransactionMessageLoadedAccountsDataSizeLimit,
    AccountRole,
    type AccountMeta,
    type Address,
    type Base58EncodedBytes,
    type GetAccountInfoApi,
    type GetBalanceApi,
    type GetBlockHeightApi,
    type GetLatestBlockhashApi,
    type GetProgramAccountsApi,
    type GetSignatureStatusesApi,
    type SendTransactionApi,
    type Signature,
    type Transaction,
    type Rpc,
    type Instruction,
    type TransactionMessage,
    type TransactionMessageWithFeePayer,
    type TransactionSigner,
} from "@solana/kit";
import { createBufferAccount, getAssignInstruction, getCloseInstruction, getWriteInstruction, headerSize, NANOBUFFER_PROGRAM_ADDRESS, rentExemption, toAddress } from "./program";

/** One transaction of a write: a Kit transaction message with its fee payer and limits set. */
export type BufferTransaction = TransactionMessage & TransactionMessageWithFeePayer;

export interface PlanOptions {
    /** Writes to the buffer and can close it. */
    authority: Address | TransactionSigner;
    /** Pays the fees and the deposit. Default: the authority. */
    payer?: Address | TransactionSigner;
    /** Your sigmabuffer deployment. Default: the shared nanobuffer program. */
    program?: Address;
    /**
     * Names the buffer: the same authority, seed and program always give the
     * same address. At most 32 characters. Default: derived from the data's
     * sha256.
     */
    seed?: string;
    /** `1` (default) for 4096-byte transactions; `0` for 1232-byte ones. */
    version?: 0 | 1;
}

export interface BufferPlan {
    program: Address;
    /** The buffer account. Pass it to your program. */
    address: Address;
    authority: Address | TransactionSigner;
    seed: string;
    /** The account's size: the data, after the authority in nanobuffer. */
    size: number;
    /** Lamports the buffer holds while it is open. Closing it returns them to the authority. */
    deposit: bigint;
    /** Creates the buffer and writes chunk 0 in one transaction. In nanobuffer that write claims the buffer. */
    create: BufferTransaction;
    /** `writes[i]` writes chunk `i`. Send them in any order, in parallel, as often as needed. */
    writes: BufferTransaction[];
    /** Closes the buffer: the deposit goes back to the authority. */
    close: BufferTransaction;
    /** The chunks whose bytes are not in the account yet. Throws if the account is not this buffer's size. */
    missing(accountData: Uint8Array): number[];
    /**
     * The transactions still needed, given the account's data now (`null` if
     * there is none). No account: the create, then every other write. Another
     * size: the close. Otherwise the writes still missing; none when every
     * byte is in place. Send the first before the others, read the account,
     * and ask again: a first run, a retry and a resume are the same loop.
     */
    next(accountData: Uint8Array | null): BufferTransaction[];
}

export class BufferError extends Error {
    override name = "BufferError";
    constructor(
        /**
         * - `"create"`: the buffer could not be created; nothing is held.
         * - `"size"`: an account of another size is at the buffer's address and couldn't be closed.
         * - `"incomplete"`: chunks are still missing and sending them again landed nothing. Run the same call again to carry on, or close the buffer.
         * - `"send"`: your transaction failed. The buffer, if there was one, was closed and its deposit returned, unless the message says otherwise.
         *
         * `cause` is the underlying error.
         */
        readonly reason: "create" | "size" | "incomplete" | "send",
        /** The buffer this is about, or `null` when the data went inline. */
        buffer: Pick<BufferPlan, "address" | "seed" | "deposit"> | null,
        message: string,
        options?: ErrorOptions,
    ) {
        super(message, options);
        this.address = buffer?.address ?? null;
        this.seed = buffer?.seed ?? null;
        this.deposit = buffer?.deposit ?? 0n;
    }
    /** The buffer account; `null` when the data went inline. */
    readonly address: Address | null;
    /** The buffer's seed: with it and the authority, the same write finds the same buffer. */
    readonly seed: string | null;
    /** Lamports the buffer holds if it is open. */
    readonly deposit: bigint;
}

const withFeePayer = (payer: Address | TransactionSigner, m: TransactionMessage): BufferTransaction => (typeof payer === "string" ? setTransactionMessageFeePayer(payer, m) : setTransactionMessageFeePayerSigner(payer, m));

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
 * Plans a write without sending anything: the buffer's address, and one
 * ready transaction message per step. Use it to sign and send yourself, for
 * example with a wallet library of your own; `publish` carries the same
 * plan out with a client.
 */
export async function planWrite(data: Uint8Array, options: PlanOptions): Promise<BufferPlan> {
    const program = options.program ?? NANOBUFFER_PROGRAM_ADDRESS;
    const header = headerSize(program);
    const size = header + data.length;
    if (size > MAX_ACCOUNT_SIZE) throw new RangeError(`the buffer would exceed ${MAX_ACCOUNT_SIZE} bytes`);
    const { authority, version = 1 } = options;
    const payer = options.payer ?? authority;
    const seed = options.seed ?? Array.from(await sha256(data), (b) => SEED_ALPHABET[b % SEED_ALPHABET.length]).slice(0, 12).join("");
    const address = await createAddressWithSeed({ baseAddress: toAddress(authority), programAddress: program, seed });
    const deposit = rentExemption(size);
    // Loaded data: the buffer, the program and 64 bytes per account, in whole pages.
    const loaded = Math.ceil((size + 8 * 1024 + 8 * 64) / PAGE) * PAGE;

    const message = (instructions: Instruction[], units: number): BufferTransaction => {
        const base = appendTransactionMessageInstructions(instructions, createTransactionMessage({ version }) as TransactionMessage);
        const m = withFeePayer(payer, base);
        if (m.version === 1) {
            return setTransactionMessageLoadedAccountsDataSizeLimit(loaded, setTransactionMessageComputeUnitLimit(units, m));
        }
        // Each of the two Compute Budget instructions costs compute too.
        return setTransactionMessageLoadedAccountsDataSizeLimit(loaded, setTransactionMessageComputeUnitLimit(units + 2 * BUILTIN_UNITS, m));
    };
    const write = (offset: number, bytes: Uint8Array) => getWriteInstruction({ address, authority, program, offset, bytes });
    const createMessage = (bytes: Uint8Array) =>
        message(
            [...createBufferAccount({ payer, newAccount: address, base: authority, seed, lamports: deposit, space: size, owner: program }), write(0, bytes)],
            3 * BUILTIN_UNITS + writeUnits(bytes.length, header > 0, toAddress(authority)),
        );
    const writeMessage = (offset: number, bytes: Uint8Array) => message([write(offset, bytes)], writeUnits(bytes.length, header > 0));

    /** The most bytes `build` can carry and still fit the transaction. */
    const capacity = (build: (bytes: Uint8Array) => BufferTransaction) => {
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

    const plan: BufferPlan = {
        program,
        address,
        authority,
        seed,
        size,
        deposit,
        create: createMessage(chunks[0]!.bytes),
        writes: chunks.map((c) => writeMessage(c.offset, c.bytes)),
        close: message([getCloseInstruction({ address, authority, program })], 50),
        missing(accountData) {
            if (accountData.length !== size) throw new BufferError("size", plan, `${address} holds ${accountData.length} bytes, not the ${size} this write needs`);
            return chunks.flatMap((c, i) => (c.bytes.every((b, k) => accountData[header + c.offset + k] === b) ? [] : [i]));
        },
        next(accountData) {
            // An account without data isn't a buffer yet: at most someone sent lamports to its address.
            if (!accountData?.length) return [plan.create, ...plan.writes.slice(1)];
            if (accountData.length !== size) return [plan.close];
            return plan.missing(accountData).map((i) => plan.writes[i]!);
        },
    };
    return plan;
}

/** The RPC methods the client uses. */
export type BufferRpc = Rpc<GetAccountInfoApi & GetBalanceApi & GetBlockHeightApi & GetLatestBlockhashApi & GetProgramAccountsApi & GetSignatureStatusesApi & SendTransactionApi>;

/** Any other way to reach the network, in place of `rpc`: web3.js, a sponsor, a test. */
export interface Transport {
    /** Signs and sends one transaction, and resolves once it has landed or rejects once it can't. */
    send(transaction: BufferTransaction): Promise<unknown>;
    /** The account's data, or null if it doesn't exist. */
    read(address: Address): Promise<Uint8Array | null>;
}

/** How a client sends. */
export interface BufferOptions {
    /** A Kit RPC. The client signs with the signers you pass to `send`, sends, and waits for confirmation. */
    rpc?: BufferRpc;
    /** In place of `rpc`. It signs too, so `send` takes addresses. */
    transport?: Transport;
    /** `1` (default) for 4096-byte transactions; `0` for 1232-byte ones. */
    version?: 0 | 1;
    /** Most transactions being sent at once. Default 10. */
    concurrency?: number;
}

export interface WriteOptions {
    /**
     * Names the buffer: the same authority, seed and program always give the
     * same address. At most 32 characters. Default: derived from the data's
     * sha256, so writing the same data again finds the same buffer. Pass a
     * seed for data that changes: a table you publish, or a proof that
     * differs from run to run. Writing again then sends only what changed.
     */
    seed?: string;
    /** Called after each look at the account, with the bytes in place so far and the chunks still missing. */
    onProgress?: (progress: { written: number; total: number; missing: number[] }) => void;
}

/** The first is the buffer's authority; the last pays. One signer does both. With a `transport`, addresses. */
export type Signers = readonly (TransactionSigner | Address)[];

function parties(signers: Signers) {
    if (!signers.length) throw new Error("pass the buffer's authority");
    return { authority: signers[0]!, payer: signers.at(-1)! };
}

/** Transactions signed at once: what lands within one blockhash's lifetime, and one wallet approval. */
const BATCH = 150;
/** Batches in a row that may land nothing before a write gives up. */
const STALLS = 3;

/** Sends a batch, the first transaction before the others if `firstAlone`. Resolves to the last error, if any, and the signatures it knows; rejects if nothing could be signed. */
type SendAll = (transactions: BufferTransaction[], firstAlone?: boolean) => Promise<{ failure?: unknown; signatures: Signature[] }>;

async function pool<T>(items: T[], concurrency: number, run: (item: T) => Promise<unknown>) {
    let next = 0;
    const worker = async () => {
        while (next < items.length) await run(items[next++]!);
    };
    await Promise.all(Array.from({ length: concurrency }, worker));
}

const viaTransport = ({ send }: Transport, concurrency: number): SendAll => async (transactions, firstAlone) => {
    let failure: unknown;
    const one = (transaction: BufferTransaction) => send(transaction).catch((e: unknown) => void (failure = e ?? new Error("send rejected")));
    if (firstAlone) await one(transactions[0]!);
    if (!failure) await pool(transactions.slice(firstAlone ? 1 : 0), concurrency, one);
    return { failure, signatures: [] };
};

/** Every transaction goes to the signer in one call, so a wallet asks once per batch. */
async function signAll(signer: TransactionSigner, transactions: Transaction[]): Promise<Transaction[]> {
    if ("modifyAndSignTransactions" in signer) return [...(await signer.modifyAndSignTransactions(transactions as never))];
    if (!("signTransactions" in signer)) throw new Error(`${signer.address} only signs and sends; writing needs a signer that returns what it signed`);
    const signatures = await signer.signTransactions(transactions as never[]);
    return transactions.map((transaction, i) => ({ ...transaction, signatures: { ...transaction.signatures, ...signatures[i] } }));
}

const viaRpc = (rpc: BufferRpc, signers: TransactionSigner[], concurrency: number): SendAll => async (messages, firstAlone) => {
    const { value: lifetime } = await rpc.getLatestBlockhash({ commitment: "confirmed" }).send();
    let transactions: Transaction[] = messages.map((message) => compileTransaction(setTransactionMessageLifetimeUsingBlockhash(lifetime, message) as never));
    for (const signer of signers) transactions = await signAll(signer, transactions);

    let failure: unknown;
    const signatures: Signature[] = [];
    /** Sends, then waits until each transaction is confirmed, has failed, or can no longer land. */
    const land = async (batch: Transaction[]) => {
        let pending: Signature[] = [];
        await pool(batch, concurrency, (transaction) =>
            rpc
                .sendTransaction(getBase64EncodedWireTransaction(transaction), { encoding: "base64", preflightCommitment: "confirmed" })
                .send()
                .then((signature) => void (pending.push(signature), signatures.push(signature)), (e: unknown) => void (failure = e)),
        );
        while (pending.length) {
            await new Promise((resolve) => setTimeout(resolve, 400));
            const still: Signature[] = [];
            for (let at = 0; at < pending.length; at += 256) {
                const page = pending.slice(at, at + 256);
                const { value } = await rpc.getSignatureStatuses(page).send();
                value.forEach((status, i) => {
                    if (status?.err) failure = status.err;
                    else if (!status || status.confirmationStatus === "processed") still.push(page[i]!);
                });
            }
            pending = still;
            if (pending.length && (await rpc.getBlockHeight({ commitment: "confirmed" }).send()) > lifetime.lastValidBlockHeight) {
                failure ??= new Error(`${pending.length} transactions expired before they landed`);
                break;
            }
        }
    };
    if (firstAlone) await land(transactions.slice(0, 1));
    if (!failure) await land(transactions.slice(firstAlone ? 1 : 0));
    return { failure, signatures };
};



/** What an error says when the buffer is left holding its deposit. */
const held = (plan: BufferPlan) => `${plan.address} holds ${Number(plan.deposit) / 1e9} SOL: run the same call again to carry on (nothing is sent twice), or close it`;

/** No transaction carries more, so larger data isn't tried inline. */
const INLINE_MAX = 4096;
const COMPUTE_BUDGET = "ComputeBudget111111111111111111111111111111";

/** The runtime's maximum limits, for a transaction whose cost isn't known. */
const withMaximums = (m: BufferTransaction) => setTransactionMessageLoadedAccountsDataSizeLimit(64 * 1024 * 1024, setTransactionMessageComputeUnitLimit(1_400_000, m));

/** How your instruction carries the data: append `bytes` to its data and `accounts` to its accounts. */
export interface WriteData {
    /** The bytes, when they fit the transaction; empty when they are in a buffer. */
    bytes: Uint8Array;
    /** Empty, or the buffer, read-only. */
    accounts: AccountMeta[];
}
type Build = (data: WriteData) => Instruction[] | Promise<Instruction[]>;

/** What a write still needs, as of the last look at the chain. */
export interface WritePlan {
    /** The buffer account, or `null` when the data goes inline. */
    address: Address | null;
    /** Lamports the buffer holds while it is open. */
    deposit: bigint;
    /** How many chunks the data is cut into. */
    chunks: number;
    /**
     * The transactions the buffer still needs: the create and every write
     * when there is no account, the missing writes when there is, the close
     * when it has another size, none when every byte is in place. Send the
     * first before the others, then ask again.
     */
    transactions: BufferTransaction[];
    /**
     * With a callback: your instructions and, after a buffer, its close,
     * with the runtime's maximum limits. Send it once `transactions` is
     * empty. `null` without a callback.
     */
    last: BufferTransaction | null;
}

/** A buffer `write` left open: what `close`, `assign` and your program take. */
export interface Buffer {
    address: Address;
    authority: Address;
}

/** One program, one way to send. `NanoBuffer` and `SigmaBuffer` are this with their program. */
export class BufferClient {
    constructor(
        /** The buffer program. */
        readonly program: Address,
        public options: BufferOptions,
    ) {}

    /**
     * Writes `data` where a program can read it.
     *
     * With a callback, `data` is input for your instructions: `build`
     * returns them, given how they carry it. If everything fits one
     * transaction, that is all that is sent. Otherwise the data goes to a
     * buffer, and your instructions and the buffer's close go in one
     * transaction: your program reads the bytes and the deposit comes back,
     * or neither happens.
     *
     * Without one, the buffer stays open for programs to read. With a `seed`
     * it is one account you publish to: writing again sends only the chunks
     * that changed, and data of another size closes and recreates it.
     */
    write(data: Uint8Array, build: Build): Write<Signature | undefined>;
    write(data: Uint8Array, options: WriteOptions, build: Build): Write<Signature | undefined>;
    write(data: Uint8Array, options?: WriteOptions): Write<Buffer>;
    write(data: Uint8Array, ...rest: [Build] | [WriteOptions, Build] | [WriteOptions?]): Write<never> {
        const build = rest.find((r): r is Build => typeof r === "function");
        return new Write(this, data, (typeof rest[0] === "object" && rest[0]) || {}, build);
    }

    /** Closes buffers: their deposits go back to their authority. */
    close(...buffers: (Address | Buffer)[]): Close {
        return new Close(this, buffers.map((b) => (typeof b === "string" ? b : b.address)));
    }

    /** A buffer's data, or `null` if there is no such buffer. */
    async read(address: Address): Promise<Uint8Array | null> {
        const data = await reader(this.options)(address);
        return data?.length ? data.subarray(headerSize(this.program)) : null;
    }

    /**
     * Every account of this program that `authority` can close, largest
     * first: published data and unfinished writes alike. The chain doesn't
     * record why an account exists, so choose what to pass to `close`.
     * `size` is the account's: on nanobuffer, the data plus the 32-byte
     * authority. Needs `rpc`.
     */
    async list(authority: Address): Promise<{ address: Address; size: number; deposit: bigint }[]> {
        const { rpc } = this.options;
        if (!rpc) throw new Error("list needs options.rpc");
        const filters = headerSize(this.program) ? [{ memcmp: { offset: 0n, bytes: authority as string as Base58EncodedBytes, encoding: "base58" as const } }] : [];
        const found = await rpc.getProgramAccounts(this.program, { encoding: "base64", commitment: "confirmed", dataSlice: { offset: 0, length: 0 }, filters }).send();
        return found.map(({ pubkey, account }) => ({ address: pubkey, size: Number(account.space), deposit: BigInt(account.lamports) })).sort((a, b) => b.size - a.size);
    }

    /** @internal A transaction of `instructions` paid by `payer`, at the client's version. */
    message(payer: TransactionSigner | Address, instructions: Instruction[]): BufferTransaction {
        return withMaximums(withFeePayer(payer, appendTransactionMessageInstructions(instructions, createTransactionMessage({ version: this.options.version ?? 1 }) as TransactionMessage)));
    }

    /** @internal Signs with the signers among `signers` and sends. */
    sender(signers: Signers): SendAll {
        const { rpc, transport, concurrency = 10 } = this.options;
        if (transport) return viaTransport(transport, concurrency);
        if (!rpc) throw new Error("pass options.rpc or options.transport");
        const signing = signers.filter((who, i): who is TransactionSigner => typeof who !== "string" && signers.findIndex((other) => toAddress(other) === toAddress(who)) === i);
        if (signing.length !== new Set(signers.map(toAddress)).size) throw new Error("with options.rpc, pass signers, not addresses");
        return viaRpc(rpc, signing, concurrency);
    }
}

/** The shared nanobuffer program. */
export class NanoBuffer extends BufferClient {
    constructor(options: BufferOptions) {
        super(NANOBUFFER_PROGRAM_ADDRESS, options);
    }

    /** Hands a buffer to `newAuthority`: a buffer's authority says who can change it, not who wrote it. */
    assign(buffer: Address | Buffer, newAuthority: Address): Assign {
        return new Assign(this, typeof buffer === "string" ? buffer : buffer.address, newAuthority);
    }
}

const reader = ({ rpc, transport }: BufferOptions): Transport["read"] => {
    if (transport) return transport.read;
    if (!rpc) throw new Error("pass options.rpc or options.transport");
    return async (address) => {
        const account = await fetchEncodedAccount(rpc, address, { commitment: "confirmed" });
        return account.exists ? (account.data as Uint8Array) : null;
    };
};

export class Write<T> {
    /** @internal */
    constructor(
        private readonly client: BufferClient,
        readonly data: Uint8Array,
        private readonly options: WriteOptions,
        private readonly build?: Build,
    ) {}

    /** The buffer's plan, or none when the data goes inline, and the last transaction. Nothing is read or sent. */
    private async plan(signers: Signers): Promise<{ plan: BufferPlan | null; last: BufferTransaction | null }> {
        const { client, data, build } = this;
        const { authority, payer } = parties(signers);
        if (build && data.length <= INLINE_MAX) {
            const inline = client.message(payer, await build({ bytes: data, accounts: [] }));
            if (getTransactionMessageSize(inline) <= getTransactionMessageSizeLimit(inline)) return { plan: null, last: inline };
        }
        const { version } = client.options;
        const plan = await planWrite(data, { authority, payer, program: client.program, seed: this.options.seed, version });
        if (!build) return { plan, last: null };
        const close = getCloseInstruction({ address: plan.address, authority, program: client.program });
        const last = client.message(payer, [...(await build({ bytes: new Uint8Array(), accounts: [{ address: plan.address, role: AccountRole.READONLY }] })), close]);
        // Checked before anything is spent.
        if (getTransactionMessageSize(last) > getTransactionMessageSizeLimit(last)) throw new RangeError("your instructions don't fit one transaction, even with the data in a buffer");
        return { plan, last };
    }

    /**
     * What `send` would send now: it reads the buffer account and returns
     * the transactions still needed. Sign and send them your own way, and
     * ask again until `transactions` is empty; then send `last`.
     */
    async transactions(signers: Signers): Promise<WritePlan> {
        const { plan, last } = await this.plan(signers);
        if (!plan) return { address: null, deposit: 0n, chunks: 0, transactions: [], last };
        return { address: plan.address, deposit: plan.deposit, chunks: plan.writes.length, transactions: plan.next(await reader(this.client.options)(plan.address)), last };
    }

    /**
     * The same as `transactions`, as bare instructions: one array per
     * transaction, without the compute budget. Each array fills a
     * transaction of the client's `version`, so give it one of its own.
     */
    async instructions(signers: Signers): Promise<Omit<WritePlan, "transactions" | "last"> & { instructions: Instruction[][]; last: Instruction[] | null }> {
        const { transactions, last, ...plan } = await this.transactions(signers);
        const bare = (m: BufferTransaction) => m.instructions.filter((ix) => ix.programAddress !== COMPUTE_BUDGET);
        return { ...plan, instructions: transactions.map(bare), last: last && bare(last) };
    }

    /**
     * Carries the write out, and resolves once it is confirmed: to the
     * signature of your transaction with a callback (`undefined` with a
     * `transport`), to the buffer without one.
     *
     * It is one loop: read the account, send what is still needed, read
     * again. So after a failure, a crash or a closed tab, the recovery is
     * to run the same call again. If your own instructions fail, the buffer
     * is closed, its deposit comes back, and a `BufferError` with reason
     * `"send"` carries their error.
     */
    async send(signers: Signers): Promise<T> {
        const { client } = this;
        const { plan, last } = await this.plan(signers);
        const sendAll = client.sender(signers);
        if (plan) await execute(client.options, plan, sendAll, toAddress(parties(signers).payer), this.options.onProgress);
        if (!last) return { address: plan!.address, authority: toAddress(plan!.authority) } as T;
        const { failure, signatures } = await sendAll([last]);
        if (!failure) return signatures[0] as T;
        if (!plan) throw new BufferError("send", null, "your transaction failed", { cause: failure });
        // The close is in that transaction, so a buffer that is gone means it landed and only the reply was lost.
        if (!(await reader(client.options)(plan.address))?.length) return undefined as T;
        // Your instructions failed: get the deposit back, then say why.
        const closed = !(await sendAll([plan.close])).failure;
        throw new BufferError("send", plan, closed ? "your transaction failed; the buffer was closed and its deposit returned" : `your transaction failed, and so did closing the buffer. ${held(plan)}`, { cause: failure });
    }
}

export class Close {
    /** @internal */
    constructor(
        private readonly client: BufferClient,
        readonly buffers: Address[],
    ) {}

    /** One close per buffer, for your own transaction. The authority signs. */
    instructions(signers: Signers): Instruction[] {
        const { authority } = parties(signers);
        return this.buffers.map((address) => getCloseInstruction({ address, authority, program: this.client.program }));
    }

    /** The same closes as transactions, ten in each. */
    transactions(signers: Signers): BufferTransaction[] {
        const instructions = this.instructions(signers);
        return Array.from({ length: Math.ceil(instructions.length / 10) }, (_, i) => this.client.message(parties(signers).payer, instructions.slice(i * 10, i * 10 + 10)));
    }

    /** Sends them, one transaction after another, confirmed. */
    async send(signers: Signers): Promise<void> {
        const sendAll = this.client.sender(signers);
        for (const transaction of this.transactions(signers)) {
            const { failure } = await sendAll([transaction]);
            if (failure) throw failure;
        }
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
    instruction(signers: Signers): Instruction {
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

/**
 * Carries out a plan: reads the account, sends what `plan.next` says is
 * still needed, and reads again, until nothing is.
 */
async function execute(options: BufferOptions, plan: BufferPlan, sendAll: SendAll, payer: Address, onProgress: WriteOptions["onProgress"]): Promise<void> {
    const { address, program } = plan;
    const { rpc } = options;
    const read = () => reader(options)(address);
    const total = plan.writes.reduce((n, write) => n + chunkLength(write, program), 0);

    let account = await read();
    if (!account?.length && rpc && !options.transport) {
        // Nothing is spent until what can be checked is checked.
        if (!(await fetchEncodedAccount(rpc, program, { commitment: "confirmed" })).exists) throw new BufferError("create", plan, `the program ${program} isn't deployed on this cluster`);
        const needed = plan.deposit + 5_000n * BigInt(plan.writes.length + 1);
        const { value: balance } = await rpc.getBalance(payer, { commitment: "confirmed" }).send();
        if (balance < needed) throw new BufferError("create", plan, `${payer} needs ${Number(needed - balance) / 1e9} SOL more: ${Number(plan.deposit) / 1e9} for the deposit, which comes back, and fees`);
    }
    for (let stalls = 0; ; ) {
        const todo = plan.next(account);
        const sized = account?.length === plan.size;
        if (sized) {
            const missing = plan.missing(account!);
            const left = missing.reduce((n, i) => n + chunkLength(plan.writes[i]!, program), 0);
            onProgress?.({ written: total - left, total, missing });
        }
        if (!todo.length) return;
        const [reason, what] = sized
            ? (["incomplete", `${todo.length} of ${plan.writes.length} chunks are still missing. ${held(plan)}`] as const)
            : account?.length
              ? (["size", `${address} holds data of another size and couldn't be closed`] as const)
              : (["create", `the buffer ${address} wasn't created`] as const);
        // A create or a close goes before anything else: the create carries the first write, since alone anyone could claim the new account.
        const { failure } = await sendAll(todo.slice(0, BATCH), !sized).catch((e: unknown) => {
            throw new BufferError(reason, plan, sized ? `nothing was signed. ${held(plan)}` : what, { cause: e });
        });
        const now = await read();
        stalls = now?.length === account?.length && plan.next(now).length >= todo.length ? stalls + 1 : 0;
        if (stalls === STALLS) throw new BufferError(reason, plan, what, { cause: failure });
        account = now;
    }
}

const chunkLength = (transaction: BufferTransaction, program: Address) => transaction.instructions.find((ix) => ix.programAddress === program)!.data!.length - 4;

async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
    return new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>));
}
