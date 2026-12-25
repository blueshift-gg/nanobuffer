/**
 * End-to-end against a local validator with both programs loaded:
 *
 *   SIGNER=key.json yarn validator   # nanobuffer at its address + a sigmabuffer for SIGNER
 *   SIGNER=key.json yarn test:e2e
 *
 * The client writes over a Kit RPC; web3.js v3 sends the same instructions
 * and messages unchanged.
 */
import { readFileSync } from "fs";
import { randomBytes } from "crypto";
import { describe, expect, it } from "vitest";
import { AccountRole, address, createClient, createKeyPairSignerFromBytes, createSolanaRpc, generateKeyPairSigner, getAddressDecoder, getTransactionMessageComputeUnitLimit, type Address, type TransactionSigner } from "@solana/kit";
import { solanaRpc } from "@solana/kit-plugin-rpc";
import { payer } from "@solana/kit-plugin-signer";
import { Connection, PublicKey, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { BufferError, NanoBuffer, type WriteData, type BufferTransaction, type Transport } from "../sdk/ts/index";
import { SigmaBuffer } from "../sdk/ts/sigma";
// Below the public surface, for what the tests send by hand: single chunks, and instructions from the wrong signer.
import { planWrite } from "../sdk/ts/client";
import { getProgramDataAddress } from "../sdk/ts/loader";
import { getCloseInstruction, getWriteInstruction } from "../sdk/ts/program";

const RPC_URL = process.env.RPC_URL ?? "http://127.0.0.1:8899";
/** Where scripts/validator.sh loads the sigmabuffer built for SIGNER. */
const SIGMA_PROGRAM = address("Sigma11111111111111111111111111111111111111");
if (!process.env.SIGNER) throw new Error("set SIGNER to the keypair the validator was started with");
const signer = await createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(readFileSync(process.env.SIGNER, "utf8"))));
const rpc = createSolanaRpc(RPC_URL);
const nano = new NanoBuffer({ rpc });
const sigma = new SigmaBuffer(SIGMA_PROGRAM, { rpc });
/** A Kit client, for instructions the tests send by hand. */
const client = createClient().use(payer(signer)).use(solanaRpc({ rpcUrl: RPC_URL }));
const connection = new Connection(RPC_URL, "confirmed");
const name = () => randomBytes(8).toString("hex");
const balance = async () => (await rpc.getBalance(signer.address, { commitment: "confirmed" }).send()).value;

async function accountData(account: Address): Promise<Uint8Array | null> {
    const { value } = await rpc.getAccountInfo(account, { encoding: "base64", commitment: "confirmed" }).send();
    return value ? Uint8Array.from(Buffer.from(value.data[0], "base64")) : null;
}

/** Signs and sends a planned message, or bare instructions, with web3.js v3. */
async function web3Send(m: Pick<BufferTransaction, "instructions" | "version"> & { config?: object }) {
    const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash();
    const message = new TransactionMessage({ payerKey: new PublicKey(signer.address), instructions: [...m.instructions], recentBlockhash: blockhash, transactionConfig: m.config });
    const tx = new VersionedTransaction(m.version === 0 ? message.compileToV0Message() : message.compileToV1Message());
    await tx.sign([signer], { lastValidBlockHeight: BigInt(lastValidBlockHeight) });
    const signature = await connection.sendRawTransaction(tx.serialize());
    const { value } = await connection.confirmTransaction({ signature, blockhash, lastValidBlockHeight }, "confirmed");
    if (value.err) throw new Error(JSON.stringify(value.err));
    return signature;
}
/** web3.js as the client's way to reach the network. */
const web3: Transport = { send: web3Send, read: accountData };

for (const [label, base] of [["nanobuffer", nano], ["sigmabuffer", sigma]] as const)
    describe.each([1, 0] as const)(`e2e (${label}, version %s)`, (version) => {
        it("writes with an RPC, consumes exactly the compute it asked for, and closes with web3.js", async () => {
            const { program } = base;
            const buffers = label === "nanobuffer" ? new NanoBuffer({ rpc, version }) : new SigmaBuffer(program, { rpc, version });
            const data = new Uint8Array(randomBytes(100_000));
            const buffer = (await buffers.write(data, { seed: "kit" }).send([signer])).address;

            const onChain = (await accountData(buffer))!;
            const header = label === "nanobuffer" ? 32 : 0;
            expect(Buffer.from(onChain.subarray(header)).equals(Buffer.from(data))).toBe(true);
            expect(Buffer.from((await buffers.read(buffer))!).equals(Buffer.from(data))).toBe(true);
            if (header) expect(getAddressDecoder().decode(onChain.subarray(0, 32))).toBe(signer.address);

            // Sending a write again is harmless, and shows its limit is what it consumes.
            const plan = await planWrite(data, { program, version, seed: "kit", authority: signer });
            expect(plan.address).toBe(buffer);
            expect(plan.deposit).toBe(await rpc.getMinimumBalanceForRentExemption(BigInt(onChain.length)).send());
            const signature = await web3Send(plan.writes[1]!);
            const tx = await rpc.getTransaction(signature as any, { commitment: "confirmed", maxSupportedTransactionVersion: 1 as any, encoding: "json" }).send();
            expect(tx?.meta?.computeUnitsConsumed).toBe(BigInt(getTransactionMessageComputeUnitLimit(plan.writes[1]!)!));

            expect((await buffers.list(signer.address)).map((b) => b.address)).toContain(buffer);
            await web3Send({ instructions: buffers.close(buffer).instructions([signer.address]), version: 0 });
            expect(await accountData(buffer)).toBeNull();
        });
    });

describe("e2e: any sender", () => {
    it("writes through send and read functions built on web3.js", async () => {
        const data = new Uint8Array(randomBytes(30_000));
        for (const buffers of [new NanoBuffer({ transport: web3 }), new SigmaBuffer(SIGMA_PROGRAM, { transport: web3 })]) {
            // The transport signs, so `send` takes the authority's address.
            const buffer = await buffers.write(data, { seed: name() }).send([signer.address]);
            expect(Buffer.from((await buffers.read(buffer.address))!).equals(Buffer.from(data))).toBe(true);
            await buffers.close(buffer).send([signer.address]);
            expect(await accountData(buffer.address)).toBeNull();
        }
    });
});

describe("e2e: a wallet, as the website uses it", () => {
    it("writes with one approval per batch, keeps the buffer open, and closes it later", async () => {
        // What a browser wallet offers: it signs many transactions per call and may change them.
        let approvals = 0;
        const wallet = { address: signer.address, modifyAndSignTransactions: async (txs: any) => (++approvals, Promise.all(txs.map(async (tx: any) => ({ ...tx, signatures: { ...tx.signatures, ...(await signer.signTransactions([tx]))[0] } })))) } as unknown as TransactionSigner;
        const site = new NanoBuffer({ rpc, version: 0, concurrency: 8 });
        const data = new Uint8Array(randomBytes(16_000));
        const seen: number[] = [];
        // Before asking the wallet for anything, the page shows what the write will take.
        const preview = await site.write(data).transactions([signer.address]);
        expect([preview.transactions.length, preview.last]).toEqual([preview.chunks, null]);
        const buffer = await site.write(data, { onProgress: ({ missing }) => seen.push(missing.length) }).send([wallet]);
        expect(buffer.address).toBe(preview.address);
        expect(approvals).toBe(1);
        expect(seen.at(-1)).toBe(0);
        expect(Buffer.from((await site.read(buffer.address))!).equals(Buffer.from(data))).toBe(true);
        // Later, by hand: one more approval.
        await site.close(buffer).send([wallet]);
        expect(approvals).toBe(2);
        expect(await accountData(buffer.address)).toBeNull();
    });
});

describe("e2e: data of any size, as input to an instruction", () => {
    /** Where scripts/validator.sh loads examples/rust/nanobuffer. */
    const VERIFIER = address("Examp1e111111111111111111111111111111111111");
    /** The example's one instruction: the expected sha256, then the data however it travels. */
    const verify = (hash: Uint8Array) => (data: WriteData) => [{ programAddress: VERIFIER, accounts: data.accounts, data: Uint8Array.from([...hash, ...data.bytes]) }];
    const sha256 = async (bytes: Uint8Array) => new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>));
    const bufferOf = async (data: Uint8Array) => (await planWrite(data, { authority: signer })).address;
    /** A signer that records how many transactions each signing call was given. */
    const counting = () => {
        const calls: number[] = [];
        return { calls, signer: { address: signer.address, signTransactions: (txs: any) => (calls.push(txs.length), signer.signTransactions(txs)) } as unknown as TransactionSigner };
    };
    /** A transport that dies after `budget` transactions. */
    const dying = (budget: number) => new NanoBuffer({ transport: { read: accountData, send: (m) => (budget-- > 0 ? web3Send(m) : Promise.reject(new Error("killed"))) } });

    it("reaches the same handler inline when it fits and through a buffer when it doesn't", async () => {
        const [small, large] = [new Uint8Array(randomBytes(200)), new Uint8Array(randomBytes(16_000))];
        const before = await balance();

        // 200 bytes: one transaction, no buffer, no deposit.
        const inline = counting();
        expect(await nano.write(small, verify(await sha256(small))).send([inline.signer])).toMatch(/^[1-9A-HJ-NP-Za-km-z]{64,88}$/);
        expect(inline.calls).toEqual([1]);

        // 16,000 bytes: one signing call for the buffer, one for the transaction that verifies and closes.
        const buffered = counting();
        const v0 = new NanoBuffer({ rpc, version: 0 });
        await v0.write(large, verify(await sha256(large))).send([buffered.signer]);
        expect(buffered.calls).toEqual([(await planWrite(large, { authority: signer, version: 0 })).writes.length, 1]);
        expect(await accountData(await bufferOf(large))).toBeNull();
        // Only fees were spent.
        expect(before - (await balance())).toBeLessThan(250_000n);

        // The handler still verifies: a wrong hash is refused either way.
        await expect(nano.write(small, verify(new Uint8Array(32))).send([signer])).rejects.toMatchObject({ reason: "send", address: null });
    });

    it("is a plan the caller can carry out with any sender", async () => {
        const [small, large] = [new Uint8Array(randomBytes(200)), new Uint8Array(randomBytes(16_000))];
        const inline = await nano.write(small, verify(await sha256(small))).transactions([signer]);
        expect([inline.address, inline.transactions.length]).toEqual([null, 0]);

        const write = nano.write(large, verify(await sha256(large)));
        let plan = await write.transactions([signer]);
        expect(plan.transactions.length).toBe(plan.chunks);
        // The same plan as bare instructions: one array per transaction, no compute budget.
        const bare = await write.instructions([signer]);
        expect(bare.instructions.length).toBe(plan.chunks);
        expect(bare.instructions.flat().length).toBeGreaterThan(plan.chunks); // the create's system instructions and every write
        expect(bare.instructions.flat().every((ix) => !ix.programAddress.startsWith("ComputeBudget"))).toBe(true);
        // Send the create and only some of the writes: the plan then asks for the rest.
        await client.sendTransaction(plan.transactions[0]!);
        await client.sendTransaction(plan.transactions[2]!);
        plan = await write.transactions([signer]);
        expect(plan.transactions.length).toBe(plan.chunks - 2);
        await Promise.all(plan.transactions.map((transaction) => client.sendTransaction(transaction)));
        expect((await write.transactions([signer])).transactions).toEqual([]);
        // The last transaction is the caller's to extend, simulate or hand to another sender; here, web3.js.
        await web3Send(plan.last!);
        expect(await accountData(plan.address!)).toBeNull();
    });

    it("closes the buffer and refunds when the instructions fail, and says why", async () => {
        const proof = new Uint8Array(randomBytes(30_000));
        const hash = await sha256(proof);
        const before = await balance();
        const error: BufferError = await nano.write(proof, verify(hash.map((b) => b ^ 1))).send([signer]).then(() => null as never, (e) => e);
        expect(error).toBeInstanceOf(BufferError);
        expect([error.reason, error.address]).toEqual(["send", await bufferOf(proof)]);
        expect(error.message).toContain("the buffer was closed and its deposit returned");
        // The verifier's own error: instruction 0 failed.
        expect(JSON.stringify(error.cause, (_, v) => (typeof v === "bigint" ? Number(v) : v)) + String(error.cause)).toMatch(/InvalidInstructionData|invalid instruction data|"index":0/i);
        expect(await accountData(error.address!)).toBeNull();
        // Only fees were spent: the deposit (0.2 SOL) is back.
        expect(before - (await balance())).toBeLessThan(1_000_000n);
        await nano.write(proof, verify(hash)).send([signer]);
    });

    it("carries on after a run that died midway: the same call sends only what is missing", async () => {
        const bytes = new Uint8Array(randomBytes(20_000));
        const hash = await sha256(bytes);
        const writes = (await planWrite(bytes, { authority: signer })).writes.length;
        // Dies after three transactions: the create and two writes.
        const error: BufferError = await dying(3).write(bytes, verify(hash)).send([signer.address]).then(() => null as never, (e) => e);
        expect([error.reason, (error.cause as Error).message]).toEqual(["incomplete", "killed"]);
        // The error carries what a resume needs: which buffer, under which seed, holding how much.
        const planned = await planWrite(bytes, { authority: signer });
        expect([error.address, error.seed, error.deposit]).toEqual([planned.address, planned.seed, planned.deposit]);
        expect(error.message).toContain("SOL");
        expect(await accountData(error.address!)).not.toBeNull();

        const sent: BufferTransaction[] = [];
        await new NanoBuffer({ transport: { read: accountData, send: (m) => (sent.push(m), web3Send(m)) } }).write(bytes, verify(hash)).send([signer.address]);
        expect(sent.length).toBe(writes - 3 + 1); // the missing writes, then verify and close
        expect(await accountData(error.address!)).toBeNull();
    });

    it("replaces what a named buffer holds when the data differs between runs, whatever its size", async () => {
        const address = (await planWrite(new Uint8Array(1), { authority: signer, seed: "proof" })).address;
        // A first run dies midway: the buffer stays, half written.
        const first = new Uint8Array(randomBytes(9_000));
        await expect(dying(2).write(first, { seed: "proof" }, verify(await sha256(first))).send([signer.address])).rejects.toMatchObject({ reason: "incomplete", address });
        expect((await accountData(address))!.length).toBe(9_032);
        const before = await balance();
        // The prover is randomised: the next run has other bytes, of another size. Same seed, same buffer.
        const second = new Uint8Array(randomBytes(12_000));
        await nano.write(second, { seed: "proof" }, verify(await sha256(second))).send([signer]);
        expect(await accountData(address)).toBeNull();
        // The first run's deposit came back too.
        expect(await balance()).toBeGreaterThan(before);
    });

    it("lists what holds a deposit, and closes only what the caller picks", async () => {
        const published = await nano.write(new Uint8Array(randomBytes(3_000)), { seed: "keep-me" }).send([signer]);
        const orphan = await dying(2).write(new Uint8Array(randomBytes(9_000)), verify(new Uint8Array(32))).send([signer.address]).then(() => null as never, (e: BufferError) => e.address!);
        const open = await nano.list(signer.address);
        expect(open.map((b) => b.address)).toEqual(expect.arrayContaining([published.address, orphan]));

        const leftovers = open.filter((b) => b.address !== published.address);
        const before = await balance();
        await nano.close(...leftovers.map((b) => b.address)).send([signer]);
        expect((await balance()) - before).toBeGreaterThan(leftovers.reduce((n, b) => n + b.deposit, 0n) - 100_000n);
        expect(await accountData(orphan)).toBeNull();
        expect(await accountData(published.address)).not.toBeNull();
        await nano.close(published).send([signer]);
    });

    it("checks what it can before spending: the final transaction must fit, and the wallet must agree", async () => {
        const large = new Uint8Array(randomBytes(9_000));
        const before = await balance();
        const tooBig = () => [{ programAddress: VERIFIER, data: new Uint8Array(5_000) }];
        await expect(nano.write(large, tooBig).send([signer])).rejects.toThrow(RangeError);
        // A wallet that declines: nothing was signed, so nothing exists.
        const declining = { address: signer.address, signTransactions: () => Promise.reject(new Error("declined")) } as unknown as TransactionSigner;
        const error: BufferError = await nano.write(large, verify(await sha256(large))).send([declining]).then(() => null as never, (e) => e);
        expect([error.reason, (error.cause as Error).message]).toEqual(["create", "declined"]);
        expect(await accountData(error.address!)).toBeNull();
        expect(await balance()).toBe(before);
    });

    it("says so, before spending, when the program isn't on this cluster", async () => {
        const large = new Uint8Array(randomBytes(9_000));
        const before = await balance();
        const absent = (await generateKeyPairSigner()).address;
        const error: BufferError = await new SigmaBuffer(absent, { rpc }).write(large).send([signer]).then(() => null as never, (e) => e);
        expect([error.reason, error.message]).toEqual(["create", `the program ${absent} isn't deployed on this cluster`]);
        expect(await balance()).toBe(before);
    });

    it("is not blocked by lamports a stranger sent to the buffer's address", async () => {
        const proof = new Uint8Array(randomBytes(9_000));
        const target = await bufferOf(proof);
        const transfer = { programAddress: address("11111111111111111111111111111111"), accounts: [{ address: signer.address, role: AccountRole.WRITABLE_SIGNER, signer }, { address: target, role: AccountRole.WRITABLE }], data: Uint8Array.from([2, 0, 0, 0, ...new Uint8Array(new BigUint64Array([1_000_000n]).buffer)]) };
        await client.sendTransaction(transfer);
        expect((await rpc.getBalance(target, { commitment: "confirmed" }).send()).value).toBe(1_000_000n);
        await nano.write(proof, verify(await sha256(proof))).send([signer]);
        expect(await accountData(target)).toBeNull();
    });

    it("treats a lost reply as success when the chain shows the transaction landed, and never runs it twice", async () => {
        const proof = new Uint8Array(randomBytes(9_000));
        const hash = await sha256(proof);
        let finals = 0;
        // Lands the final transaction, then loses the reply.
        const lossy = new NanoBuffer({ transport: { read: accountData, send: async (m) => {
            await web3Send(m);
            if (m.instructions.some((ix) => ix.programAddress === VERIFIER) && ++finals) throw new Error("reply lost");
        } } });
        await expect(lossy.write(proof, verify(hash)).send([signer.address])).resolves.toBeUndefined();
        expect(finals).toBe(1);
        expect(await accountData(await bufferOf(proof))).toBeNull();
        // A transaction that closes a buffer can't land twice: the second copy fails as a whole.
        await nano.write(proof).send([signer]);
        const { last } = await nano.write(proof, verify(hash)).transactions([signer]);
        await web3Send(last!);
        await expect(web3Send(last!)).rejects.toThrow();
    });

    it("fails at once, with the reason, when the payer cannot fund the buffer", async () => {
        const started = Date.now();
        const error: BufferError = await nano.write(new Uint8Array(20_000), () => []).send([await generateKeyPairSigner()]).then(() => null as never, (e) => e);
        expect(error.reason).toBe("create");
        expect(error.message).toMatch(/needs 0\.\d+ SOL more/);
        expect(Date.now() - started).toBeLessThan(5_000);
    });

    it("switches to a buffer at the size where the transaction is full", async () => {
        const largestInline: Record<number, number> = {};
        for (const version of [0, 1] as const) {
            const buffers = new NanoBuffer({ rpc, version });
            let [lo, hi] = [0, 4096];
            while (lo < hi) {
                const n = (lo + hi + 1) >> 1;
                if ((await buffers.write(new Uint8Array(n), verify(new Uint8Array(32))).transactions([signer])).address) hi = n - 1;
                else lo = n;
            }
            largestInline[version] = lo;
        }
        // For the example's instruction: one program, a 32-byte hash, one signer, explicit limits.
        expect(largestInline).toEqual({ 0: 980, 1: 3882 });
    });
});

describe("e2e: a published account, updated in place", () => {
    it("sends only what changed; one transaction is atomic, several are not, and nothing orders them", async () => {
        const sent: BufferTransaction[] = [];
        const buffers = new SigmaBuffer(SIGMA_PROGRAM, { transport: { read: accountData, send: (m) => (sent.push(m), web3Send(m)) } });
        const options = { authority: signer.address, program: SIGMA_PROGRAM, seed: "table" };
        const publish = (data: Uint8Array) => buffers.write(data, { seed: "table" }).send([signer.address]);
        const table = new Uint8Array(randomBytes(20_000));
        const buffer = await publish(table);
        const read = async () => Buffer.from((await buffers.read(buffer.address))!);

        // The same call with new data patches the same account: one chunk changed, one transaction.
        const next = table.slice();
        next[10_000]! ^= 1;
        sent.length = 0;
        expect((await publish(next)).address).toBe(buffer.address);
        expect(sent.length).toBe(1);
        expect((await read()).equals(Buffer.from(next))).toBe(true);

        // Several writes in one transaction land together.
        const patch = (offset: number, bytes: number[]) => getWriteInstruction({ address: buffer.address, authority: signer, program: SIGMA_PROGRAM, offset, bytes: new Uint8Array(bytes) });
        await client.sendTransaction([patch(0, [1, 2]), patch(19_998, [3, 4])]);
        expect([...(await read()).subarray(0, 2), ...(await read()).subarray(19_998)]).toEqual([1, 2, 3, 4]);

        // An update spread over several transactions can be read half done...
        const [older, newer] = [new Uint8Array(20_000).fill(5), new Uint8Array(20_000).fill(6)];
        const [olderPlan, newerPlan] = await Promise.all([planWrite(older, options), planWrite(newer, options)]);
        await publish(older);
        await web3Send(newerPlan.writes[0]!);
        const half = await read();
        expect([half[0], half.at(-1)]).toEqual([6, 5]);
        // ...and an older write that lands late overwrites a newer one.
        await web3Send(olderPlan.writes[0]!);
        expect((await read())[0]).toBe(5);

        await buffers.close(buffer).send([signer.address]);
    });
});

describe("e2e: an interrupted write", () => {
    it("carries on in the same buffer, which is listed with its deposit until it is closed", async () => {
        const data = new Uint8Array(randomBytes(40_000));
        const plan = await planWrite(data, { authority: signer, seed: "resume" });
        // Create it, write one chunk, then "crash".
        await client.sendTransaction(plan.create);
        await client.sendTransaction(plan.writes[3]!);
        expect(plan.missing((await accountData(plan.address))!).length).toBe(plan.writes.length - 2);
        const open = await nano.list(signer.address);
        expect(open.find((b) => b.address === plan.address)).toEqual({ address: plan.address, size: 40_032, deposit: plan.deposit });

        // Later, with nothing remembered: the same seed finds the same buffer.
        const progress: number[] = [];
        expect((await nano.write(data, { seed: "resume", onProgress: (p) => progress.push(p.written) }).send([signer])).address).toBe(plan.address);
        expect(progress[0]).toBeGreaterThan(0);
        expect(progress.at(-1)).toBe(40_000);

        // Assign to a new key: the old one is locked out, the new one closes it.
        const next = await generateKeyPairSigner();
        await nano.assign(plan.address, next.address).send([signer]);
        expect(getAddressDecoder().decode((await accountData(plan.address))!.subarray(0, 32))).toBe(next.address);
        await expect(nano.close(plan.address).send([signer])).rejects.toBeTruthy();
        // The new authority has no SOL: it signs, and the old one pays.
        await nano.close(plan.address).send([next, signer]);
        expect(await accountData(plan.address)).toBeNull();
    });

    it("replaces data of another size under the same seed: closed, refunded, created again at the same address", async () => {
        const first = (await nano.write(new Uint8Array(randomBytes(500)), { seed: "same-name" }).send([signer])).address;
        const data = new Uint8Array(randomBytes(600));
        expect((await nano.write(data, { seed: "same-name" }).send([signer])).address).toBe(first);
        expect(Buffer.from((await nano.read(first))!).equals(Buffer.from(data))).toBe(true);
        await nano.close(first).send([signer]);
    });

    it("stops and says so when the buffer was handed to someone else", async () => {
        const data = new Uint8Array(randomBytes(3_000));
        const seed = name(); // it can't be closed afterwards, so each run needs its own
        const buffer = await nano.write(data, { seed }).send([signer]);
        await nano.assign(buffer, (await generateKeyPairSigner()).address).send([signer]);
        data[0]! ^= 1;
        await expect(nano.write(data, { seed }).send([signer])).rejects.toMatchObject({ reason: "incomplete", address: buffer.address });
    });
});

describe("e2e: wrong signer", () => {
    it("rejects writes and closes from anyone but the authority, in both programs", async () => {
        const attacker = await generateKeyPairSigner();
        for (const buffers of [nano, sigma]) {
            const { program } = buffers;
            const data = new Uint8Array(64).fill(buffers === sigma ? 1 : 2);
            const buffer = (await buffers.write(data, { seed: name() }).send([signer])).address;
            const before = (await accountData(buffer))!;
            for (const ix of [getWriteInstruction({ address: buffer, authority: attacker, program, offset: 0, bytes: new Uint8Array(8).fill(9) }), getCloseInstruction({ address: buffer, authority: attacker, program })]) {
                const err: any = await client.sendTransaction(ix).then(() => null, (e) => e);
                expect(JSON.stringify(err?.cause ?? err, (_, v) => (typeof v === "bigint" ? Number(v) : v))).toMatch(buffers === sigma ? /"code":1\b/ : /"code":2\b/);
            }
            expect(Buffer.from((await accountData(buffer))!).equals(Buffer.from(before))).toBe(true);
            await buffers.close(buffer).send([signer]);
        }
    });
});

describe.each([
    { name: "the deployer writes", separateWriter: false, immutable: false, handOver: false },
    { name: "immutable", separateWriter: false, immutable: true, handOver: false },
    { name: "a separate writer, upgrades handed to it", separateWriter: true, immutable: false, handOver: true },
])("e2e: deploy a sigmabuffer from the SDK alone ($name)", ({ separateWriter, immutable, handOver }) => {
    it("builds, deploys and uses a brand-new sigmabuffer in one transaction, with no toolchain", async () => {
        // The writer never signs the deploy: it can be a key that lives elsewhere.
        const writer = separateWriter ? await generateKeyPairSigner() : signer;
        const deploy = SigmaBuffer.deploy({ authority: writer.address, immutable, upgradeAuthority: handOver ? writer.address : undefined }, { rpc });
        // The operation names one program, however often it is asked.
        const { program } = await deploy.instructions([signer]);
        const mine = await deploy.send([signer]);
        expect(mine.program).toBe(program);
        const { value: info } = await rpc.getAccountInfo(program, { encoding: "base64", commitment: "confirmed" }).send();
        expect(info?.executable).toBe(true);
        // ProgramData: byte 12 says whether an upgrade authority remains, 13..45 is it, then the program.
        const programData = (await accountData(await getProgramDataAddress(program)))!;
        expect(programData[12]).toBe(immutable ? 0 : 1);
        if (!immutable) expect(getAddressDecoder().decode(programData.subarray(13, 45))).toBe(handOver ? writer.address : signer.address);
        expect(SigmaBuffer.authority(programData)).toBe(writer.address);

        // A program is usable from the slot after it was deployed.
        await new Promise((r) => setTimeout(r, 1_000));
        const data = new Uint8Array(randomBytes(5_000));
        // The writer is the authority; the deployer pays.
        const buffer = await mine.write(data).send([writer, signer]);
        expect(Buffer.from((await mine.read(buffer.address))!).equals(Buffer.from(data))).toBe(true);
        if (separateWriter) {
            // The deployer isn't the writer, so its writes are refused.
            await expect(client.sendTransaction(getWriteInstruction({ address: buffer.address, authority: signer, program, offset: 0, bytes: new Uint8Array(8) }))).rejects.toThrow();
        }
        await mine.close(buffer).send([writer, signer]);
        expect(await accountData(buffer.address)).toBeNull();
    });
});
