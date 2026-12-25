/**
 * Uploading: cut the data into chunks that each fill one transaction, create
 * the buffer with the first chunk, write the rest in parallel, then read the
 * account back and resend whatever is missing.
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
    setTransactionMessageComputeUnitPrice,
    setTransactionMessageFeePayer,
    setTransactionMessageFeePayerSigner,
    setTransactionMessageLoadedAccountsDataSizeLimit,
    setTransactionMessagePriorityFeeLamports,
    AccountRole,
    type AccountMeta,
    type AccountSignerMeta,
    type Address,
    type ClientWithPayer,
    type ClientWithRpc,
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
    type TransactionVersion,
} from "@solana/kit";
import { createBufferAccount, getCloseInstruction, getWriteInstruction, headerSize, meta, NANOBUFFER_PROGRAM_ADDRESS, rentExemption, toAddress, type BufferAccounts } from "./program";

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
     * same address. At most 32 characters. Default: derived from the data's
     * sha256, so sending the same data again finds the same buffer. If your
     * data differs from run to run (a randomised proof), pass a seed: a
     * rerun then replaces what the buffer holds instead of leaving it behind.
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
    authority: Address | TransactionSigner;
    seed: string;
    /** The account's size: the data, after the authority in nanobuffer. */
    size: number;
    /** Lamports the buffer holds while it is open. Closing it returns them to the authority. */
    deposit: bigint;
    /** Creates the buffer and writes chunk 0 in one transaction. In nanobuffer that write claims the buffer. */
    create: UploadTransaction;
    /** `writes[i]` writes chunk `i`. Send them in any order, in parallel, as often as needed. */
    writes: UploadTransaction[];
    /** Closes the buffer: the deposit goes back to the authority. */
    close: UploadTransaction;
    /** The chunks whose bytes are not in the account yet. Throws if the account is not this buffer's size. */
    missing(accountData: Uint8Array): number[];
    /**
     * The transactions still needed, given the account's data now (`null` if
     * there is none). No account: the create, then every other write. Another
     * size: the close. Otherwise the writes still missing; none when the
     * upload is complete. Send the first before the others, read the account,
     * and ask again: a first run, a retry and a resume are the same loop.
     */
    next(accountData: Uint8Array | null): UploadTransaction[];
}

export class UploadError extends Error {
    override name = "UploadError";
    constructor(
        /**
         * - `"create"`: the buffer could not be created; `cause` is the transaction's error.
         * - `"size"`: an account of another size is at the buffer's address; choose another `seed`.
         * - `"incomplete"`: chunks are still missing and sending them again landed nothing; `cause` is the last error. Run the same call again to carry on, or close the buffer.
         * - `"send"`: the data is in the buffer, but the transaction that reads and closes it failed; `cause` is its error. Run the same call again, or close the buffer.
         */
        readonly reason: "create" | "size" | "incomplete" | "send",
        /** The buffer account. Unless the reason is `"create"`, it exists and holds a deposit only its authority can reclaim, by closing it. */
        readonly address: Address,
        message: string,
        options?: ErrorOptions,
    ) {
        super(message, options);
    }
}

/** No transaction carries more, so larger data isn't tried inline. */
const INLINE_MAX = 4096;
const withFeePayer = (payer: Address | TransactionSigner, m: TransactionMessage): UploadTransaction => (typeof payer === "string" ? setTransactionMessageFeePayer(payer, m) : setTransactionMessageFeePayerSigner(payer, m));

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
 * example with a wallet library of your own; `publish` carries the same
 * plan out with a client.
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
        const m = withFeePayer(payer, base);
        if (m.version === 1) {
            const limited = setTransactionMessageLoadedAccountsDataSizeLimit(loaded, setTransactionMessageComputeUnitLimit(units, m));
            return price ? setTransactionMessagePriorityFeeLamports((BigInt(units) * price + 999_999n) / 1_000_000n, limited) : limited;
        }
        // Each Compute Budget instruction costs compute too.
        const total = units + (price ? 3 : 2) * BUILTIN_UNITS;
        const limited = setTransactionMessageLoadedAccountsDataSizeLimit(loaded, setTransactionMessageComputeUnitLimit(total, m));
        return price ? setTransactionMessageComputeUnitPrice(price, limited) : limited;
    };
    const write = (offset: number, bytes: Uint8Array) => getWriteInstruction({ address, authority, program, offset, bytes });
    const createMessage = (bytes: Uint8Array) =>
        message(
            [...createBufferAccount({ payer, newAccount: address, base: authority, seed, lamports: deposit, space: size, owner: program }), write(0, bytes)],
            3 * BUILTIN_UNITS + writeUnits(bytes.length, header > 0, toAddress(authority)),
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

    const plan: UploadPlan = {
        address,
        authority,
        seed,
        size,
        deposit,
        create: createMessage(chunks[0]!.bytes),
        writes: chunks.map((c) => writeMessage(c.offset, c.bytes)),
        close: message([getCloseInstruction({ address, authority, program })], 50),
        missing(accountData) {
            if (accountData.length !== size) throw new UploadError("size", address, `${address} holds ${accountData.length} bytes, not the ${size} this upload needs`);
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

/** A Kit client with a payer and an RPC: `createClient().use(signerFromFile(path)).use(solanaRpc({ rpcUrl }))`. */
export type KitClient = ClientWithPayer &
    ClientWithRpc<GetAccountInfoApi & GetBalanceApi & GetBlockHeightApi & GetLatestBlockhashApi & GetSignatureStatusesApi & SendTransactionApi> & {
        sendTransaction(transaction: UploadTransaction): Promise<unknown>;
    };

/** Any other way to reach the network. */
export interface Transport {
    /** Signs and sends one transaction, and resolves once it has landed. It may reject: what is missing is sent again. */
    send(transaction: UploadTransaction): Promise<unknown>;
    /** The account's data, or null if it doesn't exist. */
    read(address: Address): Promise<Uint8Array | null>;
}

export interface UploadOptions extends Partial<PlanOptions> {
    /** Most transactions being sent at once. Default 10. */
    concurrency?: number;
    /** Called after each look at the account, with the bytes in place so far and the chunks (indexes into the plan's `writes`) still missing. */
    onProgress?: (progress: { written: number; total: number; missing: number[] }) => void;
}

/** Transactions signed at once: what lands within one blockhash's lifetime, and one wallet approval. */
const BATCH = 150;
/** Batches in a row that may land nothing before the upload gives up. */
const STALLS = 3;

/** Sends a batch, the first transaction before the others if `firstAlone`. Resolves to the last error, if any; rejects if nothing could be signed. */
type SendAll = (transactions: UploadTransaction[], firstAlone?: boolean) => Promise<unknown>;

async function pool<T>(items: T[], concurrency: number, run: (item: T) => Promise<unknown>) {
    let next = 0;
    const worker = async () => {
        while (next < items.length) await run(items[next++]!);
    };
    await Promise.all(Array.from({ length: concurrency }, worker));
}

const viaTransport = ({ send }: Transport, concurrency: number): SendAll => async (transactions, firstAlone) => {
    let failure: unknown;
    const one = (transaction: UploadTransaction) => send(transaction).catch((e: unknown) => void (failure = e ?? new Error("send rejected")));
    if (firstAlone) await one(transactions[0]!);
    if (!failure) await pool(transactions.slice(firstAlone ? 1 : 0), concurrency, one);
    return failure;
};

/** Every transaction goes to the signer in one call, so a wallet asks once per batch. */
async function signAll(signer: TransactionSigner, transactions: Transaction[]): Promise<Transaction[]> {
    if ("modifyAndSignTransactions" in signer) return [...(await signer.modifyAndSignTransactions(transactions as never))];
    if (!("signTransactions" in signer)) throw new Error(`${signer.address} only signs and sends; uploading needs a signer that returns what it signed`);
    const signatures = await signer.signTransactions(transactions as never[]);
    return transactions.map((transaction, i) => ({ ...transaction, signatures: { ...transaction.signatures, ...signatures[i] } }));
}

const viaKit = ({ rpc }: KitClient, signers: TransactionSigner[], concurrency: number): SendAll => async (messages, firstAlone) => {
    const { value: lifetime } = await rpc.getLatestBlockhash({ commitment: "confirmed" }).send();
    let transactions: Transaction[] = messages.map((message) => compileTransaction(setTransactionMessageLifetimeUsingBlockhash(lifetime, message) as never));
    for (const signer of signers) transactions = await signAll(signer, transactions);

    let failure: unknown;
    /** Sends, then waits until each transaction is confirmed, has failed, or can no longer land. */
    const land = async (batch: Transaction[]) => {
        let pending: Signature[] = [];
        await pool(batch, concurrency, (transaction) =>
            rpc
                .sendTransaction(getBase64EncodedWireTransaction(transaction), { encoding: "base64", preflightCommitment: "confirmed" })
                .send()
                .then((signature) => pending.push(signature), (e: unknown) => void (failure = e)),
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
    return failure;
};


/** Who pays and who owns the buffer: the options, else a Kit client's payer. */
function parties(client: KitClient | Transport, options: Partial<PlanOptions>) {
    const kit = "rpc" in client ? client : undefined;
    const authority = options.authority ?? kit!.payer;
    return { kit, authority, payer: options.payer ?? kit?.payer ?? authority };
}

const reader = (client: KitClient | Transport): Transport["read"] =>
    "rpc" in client
        ? async (address) => {
              const account = await fetchEncodedAccount(client.rpc, address, { commitment: "confirmed" });
              return account.exists ? (account.data as Uint8Array) : null;
          }
        : client.read;

/** What an error says when the buffer is left holding its deposit. */
const held = (plan: UploadPlan) => `${plan.address} holds ${Number(plan.deposit) / 1e9} SOL: run the same call again to carry on (nothing is uploaded twice), or close it`;

/**
 * Carries out an upload plan: reads the account, sends what `plan.next` says
 * is still needed, and reads again, until nothing is.
 */
async function execute(client: KitClient | Transport, plan: UploadPlan, options: UploadOptions): Promise<void> {
    const { kit, authority, payer } = parties(client, options);
    const { address } = plan;
    const concurrency = options.concurrency ?? 10;
    const read = () => reader(client)(address);
    const signers = [payer, authority].filter((who): who is TransactionSigner => typeof who !== "string").filter((signer, i, all) => all.findIndex((other) => other.address === signer.address) === i);
    const sendAll = kit ? viaKit(kit, signers, concurrency) : viaTransport(client as Transport, concurrency);
    const program = options.program ?? NANOBUFFER_PROGRAM_ADDRESS;
    const total = plan.writes.reduce((n, write) => n + chunkLength(write, program), 0);

    let account = await read();
    if (!account?.length && kit) {
        // Nothing is spent until what can be checked is checked.
        if (!(await fetchEncodedAccount(kit.rpc, program, { commitment: "confirmed" })).exists) throw new UploadError("create", address, `the program ${program} isn't deployed on this cluster`);
        const needed = plan.deposit + 5_000n * BigInt(plan.writes.length + 1);
        const { value: balance } = await kit.rpc.getBalance(toAddress(payer), { commitment: "confirmed" }).send();
        if (balance < needed) throw new UploadError("create", address, `${toAddress(payer)} needs ${Number(needed - balance) / 1e9} SOL more: ${Number(plan.deposit) / 1e9} for the deposit, which comes back, and fees`);
    }
    for (let stalls = 0; ; ) {
        const todo = plan.next(account);
        const sized = account?.length === plan.size;
        if (sized) {
            const missing = plan.missing(account!);
            const left = missing.reduce((n, i) => n + chunkLength(plan.writes[i]!, program), 0);
            options.onProgress?.({ written: total - left, total, missing });
        }
        if (!todo.length) return;
        const [reason, what] = sized
            ? (["incomplete", `${todo.length} of ${plan.writes.length} chunks are still missing. ${held(plan)}`] as const)
            : account?.length
              ? (["size", `${address} holds data of another size and couldn't be closed`] as const)
              : (["create", `the buffer ${address} wasn't created`] as const);
        // A create or a close goes before anything else: the create carries the first write, since alone anyone could claim the new account.
        const failure = await sendAll(todo.slice(0, BATCH), !sized).catch((e: unknown) => {
            throw new UploadError(reason, address, sized ? `nothing was signed. ${held(plan)}` : what, { cause: e });
        });
        const now = await read();
        stalls = now?.length === account?.length && plan.next(now).length >= todo.length ? stalls + 1 : 0;
        if (stalls === STALLS) throw new UploadError(reason, address, what, { cause: failure });
        account = now;
    }
}

/** How your instruction carries the argument: append `data` to its data and `accounts` to its accounts. */
export interface Argument {
    /** The bytes, when they fit the transaction; empty when they are in a buffer. */
    data: Uint8Array;
    /** Empty, or the buffer and its authority, which signs. */
    accounts: (AccountMeta | AccountSignerMeta)[];
}
type Build = (argument: Argument) => Instruction[] | Promise<Instruction[]>;

export interface SendPlan {
    /** The upload to carry out first, or `null` when the argument fits the transaction. */
    upload: UploadPlan | null;
    /**
     * Your instructions and, after an upload, the buffer's close, with the
     * runtime's maximum compute and loaded-data limits, since what your
     * instructions cost isn't known here. Add instructions, lower the limits,
     * simulate it, or give it to another sender. Send it once the upload is
     * complete.
     */
    transaction: UploadTransaction;
}

/** The runtime's maximum limits, for a transaction whose cost isn't known. */
const withMaximums = (m: UploadTransaction) => setTransactionMessageLoadedAccountsDataSizeLimit(64 * 1024 * 1024, setTransactionMessageComputeUnitLimit(1_400_000, m));

/**
 * Plans `sendWithArgument` without sending anything. `build` returns your
 * instructions, given how they carry the argument. It is called with the
 * bytes inline first; if that doesn't fit one transaction, again with the
 * buffer's accounts.
 */
export async function planSend(data: Uint8Array, options: PlanOptions, build: Build): Promise<SendPlan> {
    const { authority, payer = authority, version = 1 } = options;
    const message = (instructions: Instruction[]) => withMaximums(withFeePayer(payer, appendTransactionMessageInstructions(instructions, createTransactionMessage({ version }) as TransactionMessage)));
    if (data.length <= INLINE_MAX) {
        const inline = message(await build({ data, accounts: [] }));
        if (getTransactionMessageSize(inline) <= getTransactionMessageSizeLimit(inline)) return { upload: null, transaction: inline };
    }
    const upload = await planUpload(data, options);
    const buffer = { address: upload.address, authority, program: options.program ?? NANOBUFFER_PROGRAM_ADDRESS };
    const accounts = [meta(buffer.address, AccountRole.READONLY), meta(authority, AccountRole.READONLY_SIGNER)];
    const transaction = message([...(await build({ data: new Uint8Array(), accounts })), getCloseInstruction(buffer)]);
    if (getTransactionMessageSize(transaction) > getTransactionMessageSizeLimit(transaction)) throw new RangeError("your instructions don't fit one transaction, even with the argument in a buffer");
    return { upload, transaction };
}

/**
 * Sends instructions with an argument of any size. `build` returns your
 * instructions, given how they carry the argument; your program reads it
 * with one line, `nanobuffer::argument`.
 *
 * If everything fits one transaction, that is all that is sent. Otherwise
 * `data` is uploaded to a buffer, and your instructions and the buffer's
 * close go in one transaction: your program reads the bytes and the deposit
 * comes back, or neither happens. Resolves to what sending the transaction
 * resolved to, or to `undefined` if its reply was lost and the closed buffer
 * shows it landed. This is `planSend`, carried out.

 * After an upload the transaction can run only once, since it closes the
 * buffer: a rerun after a lost reply cannot repeat your instructions.
 *
 * If the upload gives up, the buffer is kept and the `UploadError` names it:
 * running the same call again finds it (see `seed`), uploads only what is
 * missing, and sends the transaction. If your instructions fail, the buffer
 * is closed, the deposit comes back, and their error is thrown as it is.
 *
 * With a Kit client, the client's payer pays and is the buffer's authority
 * unless you pass another, and each batch of up to 150 upload transactions
 * is signed in one call. With a `Transport`, pass `authority`.
 */
export async function sendWithArgument<TClient extends KitClient>(client: TClient, data: Uint8Array, build: Build): Promise<Awaited<ReturnType<TClient["sendTransaction"]>>>;
export async function sendWithArgument<TClient extends KitClient>(client: TClient, data: Uint8Array, options: UploadOptions, build: Build): Promise<Awaited<ReturnType<TClient["sendTransaction"]>>>;
export async function sendWithArgument(transport: Transport, data: Uint8Array, options: UploadOptions & Pick<PlanOptions, "authority">, build: Build): Promise<unknown>;
export async function sendWithArgument(client: KitClient | Transport, data: Uint8Array, ...rest: [UploadOptions, Build] | [Build]): Promise<unknown> {
    const [options, build] = rest.length === 2 ? rest : [{}, rest[0]];
    const { upload, transaction } = await planSend(data, { ...options, ...parties(client, options) }, build);
    const send = (message: UploadTransaction) => ("rpc" in client ? client.sendTransaction(message) : client.send(message));
    if (upload) await execute(client, upload, options);
    try {
        return await send(transaction);
    } catch (e) {
        if (!upload) throw e;
        // The close is in that transaction, so a buffer that is gone means it landed and only the reply was lost.
        if (!(await reader(client)(upload.address))?.length) return undefined;
        // Your instructions failed: get the deposit back, then say why.
        await send(upload.close).catch(() => {
            throw new UploadError("send", upload.address, `the transaction failed, and so did closing the buffer. ${held(upload)}`, { cause: e });
        });
        throw e;
    }
}

/**
 * Publishes `data` in an account that stays open for programs to read, and
 * resolves to it once every byte is there. The same `name` is the same
 * account (per authority and program): the first call creates it, later
 * calls send only the chunks that changed. This is `planUpload` with `name`
 * as the seed, carried out.
 *
 * Only one transaction is atomic. An update of several chunks can be read
 * half done, and nothing orders writes: one that lands late overwrites a
 * newer one. The account holds its deposit until you close it with
 * `getCloseInstruction`.
 */
export async function publish(client: KitClient, name: string, data: Uint8Array, options?: Omit<UploadOptions, "seed">): Promise<BufferAccounts>;
export async function publish(transport: Transport, name: string, data: Uint8Array, options: Omit<UploadOptions, "seed"> & Pick<PlanOptions, "authority">): Promise<BufferAccounts>;
export async function publish(client: KitClient | Transport, name: string, data: Uint8Array, options: Omit<UploadOptions, "seed"> = {}): Promise<BufferAccounts> {
    const { authority, payer } = parties(client, options);
    const plan = await planUpload(data, { ...options, authority, payer, seed: name });
    await execute(client, plan, options);
    return { address: plan.address, authority, ...(options.program && { program: options.program }) };
}

/**
 * Every open buffer of `authority`, largest first: each holds a deposit until
 * it is closed. With `program`, every buffer of that sigmabuffer, which all
 * belong to its one authority.
 *
 * The chain doesn't record why a buffer exists. An upload that was never
 * finished and an account you published on purpose look the same here, so
 * choose what to pass to `closeBuffers`.
 */
export async function findBuffers(rpc: Rpc<GetProgramAccountsApi>, input: { authority: Address; program?: Address }): Promise<{ address: Address; size: number; deposit: bigint }[]> {
    const program = input.program ?? NANOBUFFER_PROGRAM_ADDRESS;
    const filters = headerSize(program) ? [{ memcmp: { offset: 0n, bytes: input.authority as string as Base58EncodedBytes, encoding: "base58" as const } }] : [];
    const found = await rpc.getProgramAccounts(program, { encoding: "base64", commitment: "confirmed", dataSlice: { offset: 0, length: 0 }, filters }).send();
    return found.map(({ pubkey, account }) => ({ address: pubkey, size: Number(account.space), deposit: BigInt(account.lamports) })).sort((a, b) => b.size - a.size);
}

/**
 * Closes the buffers you pass, ten per transaction, and resolves to the
 * lamports that came back to the authority. With `findBuffers`, this is how
 * to recover what a killed process left behind: it could not clean up.
 */
export async function closeBuffers(client: KitClient | Transport, buffers: { address: Address; deposit: bigint }[], options: Partial<PlanOptions> = {}): Promise<bigint> {
    const { kit, authority, payer } = parties(client, options);
    let refunded = 0n;
    for (let at = 0; at < buffers.length; at += 10) {
        const batch = buffers.slice(at, at + 10);
        const closes = batch.map(({ address }) => getCloseInstruction({ address, authority, ...(options.program && { program: options.program }) }));
        const message = withMaximums(withFeePayer(payer, appendTransactionMessageInstructions(closes, createTransactionMessage({ version: options.version ?? 1 }) as TransactionMessage)));
        await (kit ? kit.sendTransaction(message) : (client as Transport).send(message));
        refunded += batch.reduce((n, { deposit }) => n + deposit, 0n);
    }
    return refunded;
}

/** Payload bytes of a write transaction: its Write's data, less the tag. */
const chunkLength = (transaction: UploadTransaction, program: Address) => transaction.instructions.find((ix) => ix.programAddress === program)!.data!.length - 4;

async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
    return new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>));
}
