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
    type Address,
    type ClientWithPayer,
    type ClientWithRpc,
    type Base58EncodedBytes,
    type GetAccountInfoApi,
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
import { createAccountWithSeed, getCloseInstruction, getWriteInstruction, headerSize, NANOBUFFER_PROGRAM_ADDRESS, rentExemption, toAddress, type BufferAccounts } from "./program";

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
     * sha256, so sending the same data again finds the same buffer.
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
         * - `"incomplete"`: chunks are still missing and sending them again landed nothing; `cause` is the last error. Run the same call again to carry on, or close the buffer.
         * - `"send"`: the data is in the buffer, but the transaction that uses and closes it failed; `cause` is its error. Run the same call again, or close the buffer.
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
 * example with a wallet library of your own; `sendWithBuffer` and `publish`
 * do the same steps with a client.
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
    const write = (offset: number, bytes: Uint8Array) => getWriteInstruction({ address, authority, program, offset, bytes });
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
    ClientWithRpc<GetAccountInfoApi & GetBlockHeightApi & GetLatestBlockhashApi & GetSignatureStatusesApi & SendTransactionApi> & {
        sendTransaction(instructions: Instruction[]): Promise<unknown>;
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
    /** Called after each look at the account, with the bytes in place so far. */
    onProgress?: (progress: { written: number; total: number }) => void;
}

/** Transactions signed at once: what lands within one blockhash's lifetime, and one wallet approval. */
const BATCH = 150;
/** Batches in a row that may land nothing before the upload gives up. */
const STALLS = 2;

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

const sol = (lamports: bigint) => `${Number(lamports) / 1e9} SOL`;

/** Uploads `data` and resolves, once every byte is in the account, to the buffer and the plan that made it. */
async function put(client: KitClient | Transport, data: Uint8Array, options: UploadOptions) {
    const kit = "rpc" in client ? client : undefined;
    const authority = options.authority ?? kit!.payer;
    const payer = options.payer ?? kit?.payer ?? authority;
    const plan = await planUpload(data, { ...options, authority, payer });
    const { address } = plan;
    const concurrency = options.concurrency ?? 10;
    const read: Transport["read"] = kit
        ? async (address) => {
              const account = await fetchEncodedAccount(kit.rpc, address, { commitment: "confirmed" });
              return account.exists ? (account.data as Uint8Array) : null;
          }
        : (client as Transport).read;
    const signers = [payer, authority].filter((who): who is TransactionSigner => typeof who !== "string").filter((signer, i, all) => all.findIndex((other) => other.address === signer.address) === i);
    const sendAll = kit ? viaKit(kit, signers, concurrency) : viaTransport(client as Transport, concurrency);
    const buffer: BufferAccounts = { address, authority, ...(options.program && { program: options.program }) };
    /** What an error says when the buffer is left holding its deposit. */
    const held = `${address} holds ${Number(plan.deposit) / 1e9} SOL: run the same call again to carry on (nothing is uploaded twice), or close it`;

    let account = await read(address);
    for (let stalls = 0; ; ) {
        const missing = account ? plan.missing(account) : plan.writes.map((_, i) => i).slice(1);
        if (account) {
            const left = missing.reduce((n, i) => n + chunkLength(plan.writes[i]!, options.program ?? NANOBUFFER_PROGRAM_ADDRESS), 0);
            options.onProgress?.({ written: data.length - left, total: data.length });
            if (missing.length === 0) return { buffer, payer, held };
        }
        const writes = missing.slice(0, BATCH - 1).map((i) => plan.writes[i]!);
        // The create carries the first write: alone, anyone could claim the new account.
        const failure = await sendAll(account ? writes : [plan.create, ...writes], !account).catch((e: unknown) => {
            throw account ? new UploadError("incomplete", address, `nothing was signed. ${held}`, { cause: e }) : new UploadError("create", address, `the buffer ${address} wasn't created`, { cause: e });
        });
        const now = await read(address);
        if (!now) throw new UploadError(account ? "incomplete" : "create", address, account ? `the buffer ${address} was closed during the upload` : `the buffer ${address} wasn't created`, { cause: failure });
        stalls = account && plan.missing(now).length === missing.length ? stalls + 1 : 0;
        if (stalls === STALLS) throw new UploadError("incomplete", address, `${missing.length} of ${plan.writes.length} chunks are still missing. ${held}`, { cause: failure });
        account = now;
    }
}

type Build = (buffer: BufferAccounts) => Instruction[] | Promise<Instruction[]>;

/**
 * Sends instructions that need more bytes than a transaction carries.
 * Uploads `data` to a buffer, then sends the instructions `build` returns
 * and the buffer's close in one transaction: your program reads the bytes
 * and the deposit comes back, or neither happens. Resolves to what sending
 * that transaction resolved to.
 *
 * If the upload gives up, or that transaction fails, the buffer is kept and
 * the `UploadError` names it. Running the same call again finds it (see
 * `seed`), uploads only what is missing, and sends the transaction again.
 *
 * With a Kit client, the client's payer pays and is the buffer's authority
 * unless you pass another, and each batch of up to 150 upload transactions
 * is signed in one call. With a `Transport`, pass `authority`.
 */
export async function sendWithBuffer<TClient extends KitClient>(client: TClient, data: Uint8Array, build: Build): Promise<Awaited<ReturnType<TClient["sendTransaction"]>>>;
export async function sendWithBuffer<TClient extends KitClient>(client: TClient, data: Uint8Array, options: UploadOptions, build: Build): Promise<Awaited<ReturnType<TClient["sendTransaction"]>>>;
export async function sendWithBuffer(transport: Transport, data: Uint8Array, options: UploadOptions & Pick<PlanOptions, "authority">, build: Build): Promise<unknown>;
export async function sendWithBuffer(client: KitClient | Transport, data: Uint8Array, ...rest: [UploadOptions, Build] | [Build]): Promise<unknown> {
    const [options, build] = rest.length === 2 ? rest : [{}, rest[0]];
    const { buffer, payer, held } = await put(client, data, options);
    const instructions = [...(await build(buffer)), getCloseInstruction(buffer)];
    try {
        if ("rpc" in client) return await client.sendTransaction(instructions);
        // Your instructions' costs are unknown here, so this transaction asks for the runtime's maximums.
        const message = setTransactionMessageFeePayer(toAddress(payer), appendTransactionMessageInstructions(instructions, createTransactionMessage({ version: options.version ?? 1 }) as TransactionMessage));
        return await client.send(setTransactionMessageLoadedAccountsDataSizeLimit(64 * 1024 * 1024, setTransactionMessageComputeUnitLimit(1_400_000, message)));
    } catch (e) {
        throw new UploadError("send", buffer.address, `the transaction failed. ${held}`, { cause: e });
    }
}

/**
 * Publishes `data` in an account that stays open for programs to read, and
 * resolves to it once every byte is there. The same `name` is the same
 * account (per authority and program): the first call creates it, later
 * calls send only the chunks that changed.
 *
 * Only one transaction is atomic. An update of several chunks can be read
 * half done, and nothing orders writes: one that lands late overwrites a
 * newer one. The account holds its deposit until you close it with
 * `getCloseInstruction`.
 */
export async function publish(client: KitClient, name: string, data: Uint8Array, options?: Omit<UploadOptions, "seed">): Promise<BufferAccounts>;
export async function publish(transport: Transport, name: string, data: Uint8Array, options: Omit<UploadOptions, "seed"> & Pick<PlanOptions, "authority">): Promise<BufferAccounts>;
export async function publish(client: KitClient | Transport, name: string, data: Uint8Array, options: Omit<UploadOptions, "seed"> = {}): Promise<BufferAccounts> {
    return (await put(client, data, { ...options, seed: name })).buffer;
}

/**
 * Every open buffer of `authority`, largest first: each holds a deposit until
 * it is closed. A process killed mid-upload cannot clean up after itself;
 * this finds what it left. With `program`, every buffer of that sigmabuffer, which all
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
