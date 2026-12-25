/**
 * End-to-end against a local validator with both programs loaded:
 *
 *   SIGNER=key.json yarn validator   # nanobuffer at its address + a sigmabuffer for SIGNER
 *   SIGNER=key.json yarn test:e2e
 *
 * A Kit client drives the uploads; web3.js v3 sends the same instructions
 * and messages unchanged.
 */
import { readFileSync } from "fs";
import { randomBytes } from "crypto";
import { describe, expect, it } from "vitest";
import { AccountRole, SOLANA_ERROR__INSTRUCTION_ERROR__INVALID_INSTRUCTION_DATA, address, createClient, createKeyPairSignerFromBytes, generateKeyPairSigner, getAddressDecoder, getTransactionMessageComputeUnitLimit, type Address, type KeyPairSigner } from "@solana/kit";
import { solanaRpc } from "@solana/kit-plugin-rpc";
import { payer } from "@solana/kit-plugin-signer";
import { Connection, PublicKey, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { UploadError, closeBuffers, findBuffers, getAssignInstruction, getCloseInstruction, getWriteInstruction, planUpload, planSend, publish, sendWithArgument, type Argument, type BufferAccounts, type KitClient, type UploadTransaction } from "../sdk/ts/index";
import { getSigmaBufferAuthority, getSigmaBufferDeployment } from "../sdk/ts/sigma";

const RPC_URL = process.env.RPC_URL ?? "http://127.0.0.1:8899";
/** Where scripts/validator.sh loads the sigmabuffer built for SIGNER. */
const SIGMA_PROGRAM = address("Sigma11111111111111111111111111111111111111");
if (!process.env.SIGNER) throw new Error("set SIGNER to the keypair the validator was started with");
const signer = await createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(readFileSync(process.env.SIGNER, "utf8"))));
const clientFor = (who: KeyPairSigner) => createClient().use(payer(who)).use(solanaRpc({ rpcUrl: RPC_URL }));
const client = clientFor(signer);
const connection = new Connection(RPC_URL, "confirmed");
/** Uploads to a buffer of its own that stays open. */
const keep = (target: any, data: Uint8Array, options?: any) => publish(target, randomBytes(8).toString("hex"), data, options);

async function accountData(account: Address): Promise<Uint8Array | null> {
    const { value } = await client.rpc.getAccountInfo(account, { encoding: "base64", commitment: "confirmed" }).send();
    return value ? Uint8Array.from(Buffer.from(value.data[0], "base64")) : null;
}

/** Signs and sends a planned message, or bare instructions, with web3.js v3. */
async function web3Send(m: Pick<UploadTransaction, "instructions" | "version"> & { config?: object }) {
    const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash();
    const message = new TransactionMessage({ payerKey: new PublicKey(signer.address), instructions: [...m.instructions], recentBlockhash: blockhash, transactionConfig: m.config });
    const tx = new VersionedTransaction(m.version === "legacy" ? message.compileToLegacyMessage() : m.version === 0 ? message.compileToV0Message() : message.compileToV1Message());
    await tx.sign([signer], { lastValidBlockHeight: BigInt(lastValidBlockHeight) });
    const signature = await connection.sendRawTransaction(tx.serialize());
    const { value } = await connection.confirmTransaction({ signature, blockhash, lastValidBlockHeight }, "confirmed");
    if (value.err) throw new Error(JSON.stringify(value.err));
    return signature;
}

for (const [name, program] of [["nanobuffer", undefined], ["sigmabuffer", SIGMA_PROGRAM]] as const)
    describe.each([1, 0, "legacy"] as const)(`e2e (${name}, version %s)`, (version) => {
        it("uploads with a Kit client, consumes exactly the compute it asked for, and closes with web3.js", async () => {
            const data = new Uint8Array(randomBytes(100_000));
            const options = { program, version, computeUnitPrice: 1_000n };
            const buffer = (await publish(client, "kit", data, options)).address;

            const onChain = (await accountData(buffer))!;
            const header = program ? 0 : 32;
            expect(Buffer.from(onChain.subarray(header)).equals(Buffer.from(data))).toBe(true);
            if (!program) expect(getAddressDecoder().decode(onChain.subarray(0, 32))).toBe(signer.address);

            // Sending a write again is harmless, and shows its limit is what it consumes.
            const plan = await planUpload(data, { ...options, seed: "kit", authority: signer });
            expect(plan.address).toBe(buffer);
            expect(plan.deposit).toBe(await client.rpc.getMinimumBalanceForRentExemption(BigInt(onChain.length)).send());
            const signature = await web3Send(plan.writes[1]!);
            const tx = await client.rpc.getTransaction(signature as any, { commitment: "confirmed", maxSupportedTransactionVersion: 1 as any, encoding: "json" }).send();
            expect(tx?.meta?.computeUnitsConsumed).toBe(BigInt(getTransactionMessageComputeUnitLimit(plan.writes[1]!)!));

            expect((await findBuffers(client.rpc, { authority: signer.address, program })).map((b) => b.address)).toContain(buffer);
            await web3Send({ instructions: [getCloseInstruction({ address: buffer, authority: signer.address, program })], version: 0 });
            expect(await accountData(buffer)).toBeNull();
        });
    });

describe("e2e: any client", () => {
    it("uploads through send and read functions built on web3.js", async () => {
        const data = new Uint8Array(randomBytes(30_000));
        for (const program of [undefined, SIGMA_PROGRAM]) {
            const buffer = (await keep({ send: web3Send, read: accountData }, data, { authority: signer.address, program })).address;
            expect(Buffer.from((await accountData(buffer))!.subarray(program ? 0 : 32)).equals(Buffer.from(data))).toBe(true);
            await client.sendTransaction(getCloseInstruction({ address: buffer, authority: signer, program }));
            expect(await accountData(buffer)).toBeNull();
        }
    });
});

describe("e2e: a wallet, as the website uses it", () => {
    it("uploads with one approval per batch, keeps the buffer open, and closes it later", async () => {
        // What a browser wallet offers: it signs many transactions per call and may change them.
        let approvals = 0;
        const wallet = { address: signer.address, modifyAndSignTransactions: async (txs: any) => (++approvals, Promise.all(txs.map(async (tx: any) => ({ ...tx, signatures: { ...tx.signatures, ...(await signer.signTransactions([tx]))[0] } })))) };
        const site = { ...client, payer: wallet } as unknown as KitClient;
        const data = new Uint8Array(randomBytes(16_000));
        const seen: number[] = [];
        const plan = await planUpload(data, { authority: signer.address, version: 0 });
        const buffer = await publish(site, plan.seed, data, { version: 0, concurrency: 8, onProgress: ({ missing }) => seen.push(missing.length) });
        expect(approvals).toBe(1);
        expect(seen.at(-1)).toBe(0);
        expect(Buffer.from((await accountData(buffer.address))!.subarray(32)).equals(Buffer.from(data))).toBe(true);
        // Later, by hand: one more approval.
        expect(await closeBuffers(site, [plan], { version: 0 })).toBe(plan.deposit);
        expect(approvals).toBe(2);
        expect(await accountData(buffer.address)).toBeNull();
    });
});

describe("e2e: an argument of any size", () => {
    /** Where scripts/validator.sh loads examples/rust/nanobuffer. */
    const VERIFIER = address("Examp1e111111111111111111111111111111111111");
    /** The example's one instruction: the expected sha256, then the argument however it travels. */
    const verify = (hash: Uint8Array) => (argument: Argument) => [{ programAddress: VERIFIER, accounts: argument.accounts, data: Uint8Array.from([...hash, ...argument.data]) }];
    const sha256 = async (bytes: Uint8Array) => new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>));
    const bufferOf = async (data: Uint8Array) => (await planUpload(data, { authority: signer })).address;
    /** A client whose signer records how many transactions each signing call was given. */
    const counting = () => {
        const calls: number[] = [];
        const wrapped = { address: signer.address, signTransactions: (txs: any) => (calls.push(txs.length), signer.signTransactions(txs)) };
        return { calls, client: clientFor(wrapped as KeyPairSigner) };
    };

    it("reaches the same handler inline when it fits and through a buffer when it doesn't", async () => {
        const [small, large] = [new Uint8Array(randomBytes(200)), new Uint8Array(randomBytes(16_000))];
        const before = (await client.rpc.getBalance(signer.address, { commitment: "confirmed" }).send()).value;

        // 200 bytes: one transaction, no buffer, no deposit.
        const inline = counting();
        await sendWithArgument(inline.client, small, verify(await sha256(small)));
        expect(inline.calls).toEqual([1]);

        // 16,000 bytes: one signing call for the upload, one for the transaction that verifies and closes.
        const buffered = counting();
        await sendWithArgument(buffered.client, large, { version: 0 }, verify(await sha256(large)));
        expect(buffered.calls).toEqual([(await planUpload(large, { authority: signer, version: 0 })).writes.length, 1]);
        expect(await accountData(await bufferOf(large))).toBeNull();
        // Only fees were spent.
        expect(before - (await client.rpc.getBalance(signer.address, { commitment: "confirmed" }).send()).value).toBeLessThan(250_000n);

        // The handler still verifies: a wrong hash is refused either way.
        await expect(sendWithArgument(client, small, verify(new Uint8Array(32)))).rejects.toThrow();
    });

    it("is a plan the caller can carry out with any sender", async () => {
        const [small, large] = [new Uint8Array(randomBytes(200)), new Uint8Array(randomBytes(16_000))];
        expect((await planSend(small, { authority: signer }, verify(await sha256(small)))).upload).toBeNull();

        const { upload, transaction } = await planSend(large, { authority: signer }, verify(await sha256(large)));
        await client.sendTransaction(upload!.create);
        await Promise.all(upload!.writes.slice(1).map((write) => client.sendTransaction(write)));
        expect(upload!.missing((await accountData(upload!.address))!)).toEqual([]);
        // The last transaction is the caller's to extend, simulate or hand to another sender; here, web3.js.
        await web3Send(transaction);
        expect(await accountData(upload!.address)).toBeNull();
    });

    /** A transport that dies after `budget` transactions. */
    const dying = (budget: number) => ({ read: accountData, send: (m: UploadTransaction) => (budget-- > 0 ? web3Send(m) : Promise.reject(new Error("killed"))) });
    const balance = async () => (await client.rpc.getBalance(signer.address, { commitment: "confirmed" }).send()).value;

    it("closes the buffer and refunds when the instructions fail, and throws their error as it is", async () => {
        const proof = new Uint8Array(randomBytes(30_000));
        const hash = await sha256(proof);
        const before = await balance();
        const error = await sendWithArgument(client, proof, verify(hash.map((b) => b ^ 1))).then(() => null as never, (e) => e);
        expect(error).not.toBeInstanceOf(UploadError);
        // The verifier's own error: instruction 0 failed with invalid instruction data.
        expect(JSON.stringify(error.cause?.context ?? error.context)).toBe(`{"__code":${SOLANA_ERROR__INSTRUCTION_ERROR__INVALID_INSTRUCTION_DATA},"index":0}`);
        expect(await accountData(await bufferOf(proof))).toBeNull();
        // Only fees were spent: the deposit (0.2 SOL) is back.
        expect(before - (await balance())).toBeLessThan(1_000_000n);
        await sendWithArgument(client, proof, verify(hash));
    });

    it("carries on after a run that died midway: the same call sends only what is missing", async () => {
        const bytes = new Uint8Array(randomBytes(20_000));
        const hash = await sha256(bytes);
        const writes = (await planUpload(bytes, { authority: signer })).writes.length;
        // Dies after three transactions: the create and two writes.
        const error: UploadError = await sendWithArgument(dying(3), bytes, { authority: signer.address }, verify(hash)).then(() => null as never, (e) => e);
        expect([error.reason, (error.cause as Error).message]).toEqual(["incomplete", "killed"]);
        expect(error.message).toContain("SOL");
        expect(await accountData(error.address)).not.toBeNull();

        const sent: UploadTransaction[] = [];
        await sendWithArgument({ read: accountData, send: (m) => (sent.push(m), web3Send(m)) }, bytes, { authority: signer.address }, verify(hash));
        expect(sent.length).toBe(writes - 3 + 1); // the missing writes, then verify and close
        expect(await accountData(error.address)).toBeNull();
    });

    it("replaces what a named buffer holds when the data differs between runs, whatever its size", async () => {
        const run = async (proof: Uint8Array, good: boolean) => {
            const hash = await sha256(proof);
            return sendWithArgument(client, proof, { seed: "proof" }, verify(good ? hash : new Uint8Array(32)));
        };
        const address = (await planUpload(new Uint8Array(1), { authority: signer, seed: "proof" })).address;
        // A first run dies midway: the buffer stays, half written.
        const first = new Uint8Array(randomBytes(9_000));
        await expect(sendWithArgument(dying(2), first, { authority: signer.address, seed: "proof" }, verify(await sha256(first)))).rejects.toMatchObject({ reason: "incomplete", address });
        expect((await accountData(address))!.length).toBe(9_032);
        const before = await balance();
        // The prover is randomised: the next run has other bytes, of another size. Same name, same buffer.
        await run(new Uint8Array(randomBytes(12_000)), true);
        expect(await accountData(address)).toBeNull();
        // The first run's deposit came back too.
        expect(await balance()).toBeGreaterThan(before);
    });

    it("closes the leftovers the caller picks, and reports what came back", async () => {
        const published = await publish(client, "keep-me", new Uint8Array(randomBytes(3_000)));
        const orphan = await sendWithArgument(dying(2), new Uint8Array(randomBytes(9_000)), { authority: signer.address }, verify(new Uint8Array(32))).then(() => null as never, (e: UploadError) => e.address);
        const open = await findBuffers(client.rpc, { authority: signer.address });
        expect(open.map((b) => b.address)).toEqual(expect.arrayContaining([published.address, orphan]));

        const leftovers = open.filter((b) => b.address !== published.address);
        const before = (await client.rpc.getBalance(signer.address, { commitment: "confirmed" }).send()).value;
        const refunded = await closeBuffers(client, leftovers);
        expect(refunded).toBe(leftovers.reduce((n, b) => n + b.deposit, 0n));
        expect((await client.rpc.getBalance(signer.address, { commitment: "confirmed" }).send()).value - before).toBeGreaterThan(refunded - 100_000n);
        expect(await accountData(orphan)).toBeNull();
        expect(await accountData(published.address)).not.toBeNull();
        await closeBuffers(client, [{ address: published.address, deposit: 0n }]);
    });

    it("checks what it can before spending: the final transaction must fit, and the wallet must agree", async () => {
        const large = new Uint8Array(randomBytes(9_000));
        const before = (await client.rpc.getBalance(signer.address, { commitment: "confirmed" }).send()).value;
        const tooBig = () => [{ programAddress: VERIFIER, data: new Uint8Array(5_000) }];
        await expect(sendWithArgument(client, large, tooBig)).rejects.toThrow(RangeError);
        // A wallet that declines: nothing was signed, so nothing exists.
        const declining = clientFor({ address: signer.address, signTransactions: () => Promise.reject(new Error("declined")) } as unknown as KeyPairSigner);
        const error: UploadError = await sendWithArgument(declining, large, verify(await sha256(large))).then(() => null as never, (e) => e);
        expect([error.reason, (error.cause as Error).message]).toEqual(["create", "declined"]);
        expect(await accountData(error.address)).toBeNull();
        expect((await client.rpc.getBalance(signer.address, { commitment: "confirmed" }).send()).value).toBe(before);
    });

    it("says so, before spending, when the program isn't on this cluster", async () => {
        const large = new Uint8Array(randomBytes(9_000));
        const before = (await client.rpc.getBalance(signer.address, { commitment: "confirmed" }).send()).value;
        const absent = (await generateKeyPairSigner()).address;
        const error: UploadError = await sendWithArgument(client, large, { program: absent }, verify(await sha256(large))).then(() => null as never, (e) => e);
        expect([error.reason, error.message]).toEqual(["create", `the program ${absent} isn't deployed on this cluster`]);
        expect((await client.rpc.getBalance(signer.address, { commitment: "confirmed" }).send()).value).toBe(before);
    });

    it("is not blocked by lamports a stranger sent to the buffer's address", async () => {
        const proof = new Uint8Array(randomBytes(9_000));
        const target = await bufferOf(proof);
        const transfer = { programAddress: address("11111111111111111111111111111111"), accounts: [{ address: signer.address, role: AccountRole.WRITABLE_SIGNER, signer }, { address: target, role: AccountRole.WRITABLE }], data: Uint8Array.from([2, 0, 0, 0, ...new Uint8Array(new BigUint64Array([1_000_000n]).buffer)]) };
        await client.sendTransaction(transfer);
        expect((await client.rpc.getBalance(target, { commitment: "confirmed" }).send()).value).toBe(1_000_000n);
        await sendWithArgument(client, proof, verify(await sha256(proof)));
        expect(await accountData(target)).toBeNull();
    });

    it("treats a lost reply as success when the chain shows the transaction landed, and never runs it twice", async () => {
        const proof = new Uint8Array(randomBytes(9_000));
        const hash = await sha256(proof);
        let finals = 0;
        // Lands the final transaction, then loses the reply.
        const lossy = { read: accountData, send: async (m: UploadTransaction) => {
            await web3Send(m);
            if (m.instructions.some((ix) => ix.programAddress === VERIFIER) && ++finals) throw new Error("reply lost");
        } };
        await expect(sendWithArgument(lossy, proof, { authority: signer.address }, verify(hash))).resolves.toBeUndefined();
        expect(finals).toBe(1);
        expect(await accountData(await bufferOf(proof))).toBeNull();
        // A transaction that closes a buffer can't land twice: the second copy fails as a whole.
        const { upload, transaction } = await planSend(proof, { authority: signer }, verify(hash));
        await publish(client, upload!.seed, proof);
        await web3Send(transaction);
        await expect(web3Send(transaction)).rejects.toThrow();
    });

    it("fails at once, with the reason, when the payer cannot fund the buffer", async () => {
        const broke = clientFor(await generateKeyPairSigner());
        const started = Date.now();
        const error: UploadError = await sendWithArgument(broke, new Uint8Array(20_000), () => []).then(() => null as never, (e) => e);
        expect(error.reason).toBe("create");
        expect(error.message).toMatch(/needs 0\.\d+ SOL more/);
        expect(Date.now() - started).toBeLessThan(5_000);
    });

    it("switches to a buffer at the size where the transaction is full", async () => {
        const largestInline: Record<string, number> = {};
        for (const version of ["legacy", 0, 1] as const) {
            let [lo, hi] = [0, 4096];
            while (lo < hi) {
                const n = (lo + hi + 1) >> 1;
                if ((await planSend(new Uint8Array(n), { authority: signer, version }, verify(new Uint8Array(32)))).upload) hi = n - 1;
                else lo = n;
            }
            largestInline[version] = lo;
        }
        // For the example's instruction: one program, a 32-byte hash, one signer, explicit limits.
        expect(largestInline).toEqual({ legacy: 982, 0: 980, 1: 3882 });
    });
});

describe("e2e: a published account, updated in place", () => {
    it("resends only what changed; one transaction is atomic, several are not, and nothing orders them", async () => {
        const sent: UploadTransaction[] = [];
        const counting = { read: accountData, send: (m: UploadTransaction) => (sent.push(m), web3Send(m)) };
        const options = { authority: signer.address, program: SIGMA_PROGRAM, seed: "table" };
        const table = new Uint8Array(randomBytes(20_000));
        const buffer = await publish(counting, "table", table, options);
        const read = async () => Buffer.from((await accountData(buffer.address))!);

        // The same call with new data patches the same account: one chunk changed, one transaction.
        const next = table.slice();
        next[10_000]! ^= 1;
        sent.length = 0;
        expect((await publish(counting, "table", next, options)).address).toBe(buffer.address);
        expect(sent.length).toBe(1);
        expect((await read()).equals(Buffer.from(next))).toBe(true);

        // Several writes in one transaction land together.
        await client.sendTransaction([getWriteInstruction({ ...buffer, authority: signer, offset: 0, bytes: new Uint8Array([1, 2]) }), getWriteInstruction({ ...buffer, authority: signer, offset: 19_998, bytes: new Uint8Array([3, 4]) })]);
        expect([...(await read()).subarray(0, 2), ...(await read()).subarray(19_998)]).toEqual([1, 2, 3, 4]);

        // An update spread over several transactions can be read half done...
        const [older, newer] = [new Uint8Array(20_000).fill(5), new Uint8Array(20_000).fill(6)];
        const [olderPlan, newerPlan] = await Promise.all([planUpload(older, options), planUpload(newer, options)]);
        await publish(counting, "table", older, options);
        await web3Send(newerPlan.writes[0]!);
        const half = await read();
        expect([half[0], half.at(-1)]).toEqual([6, 5]);
        // ...and an older write that lands late overwrites a newer one.
        await web3Send(olderPlan.writes[0]!);
        expect((await read())[0]).toBe(5);

        await client.sendTransaction(getCloseInstruction({ ...buffer, authority: signer }));
    });
});

describe("e2e: an interrupted upload", () => {
    it("carries on in the same buffer, which is listed with its deposit until it is closed", async () => {
        const data = new Uint8Array(randomBytes(40_000));
        const plan = await planUpload(data, { authority: signer, seed: "resume" });
        // Create it, write one chunk, then "crash".
        await client.sendTransaction(plan.create);
        await client.sendTransaction(plan.writes[3]!);
        expect(plan.missing((await accountData(plan.address))!).length).toBe(plan.writes.length - 2);
        const open = await findBuffers(client.rpc, { authority: signer.address });
        expect(open.find((b) => b.address === plan.address)).toEqual({ address: plan.address, size: 40_032, deposit: plan.deposit });

        // Later, with nothing remembered: the same name finds the same buffer.
        const progress: number[] = [];
        expect((await publish(client, "resume", data, { onProgress: (p) => progress.push(p.written) })).address).toBe(plan.address);
        expect(progress[0]).toBeGreaterThan(0);
        expect(progress.at(-1)).toBe(40_000);

        // Assign to a new key: the old one is locked out, the new one closes it.
        const next = await generateKeyPairSigner();
        await client.sendTransaction(getAssignInstruction({ address: plan.address, authority: signer, newAuthority: next.address }));
        expect(getAddressDecoder().decode((await accountData(plan.address))!.subarray(0, 32))).toBe(next.address);
        await expect(client.sendTransaction(getCloseInstruction({ address: plan.address, authority: signer }))).rejects.toThrow();
        await client.sendTransaction(getCloseInstruction({ address: plan.address, authority: next }));
        expect(await accountData(plan.address)).toBeNull();
    });

    it("replaces data of another size under the same name: closed, refunded, created again at the same address", async () => {
        const first = (await publish(client, "same-name", new Uint8Array(randomBytes(500)))).address;
        const data = new Uint8Array(randomBytes(600));
        expect((await publish(client, "same-name", data)).address).toBe(first);
        expect(Buffer.from((await accountData(first))!.subarray(32)).equals(Buffer.from(data))).toBe(true);
        await client.sendTransaction(getCloseInstruction({ address: first, authority: signer }));
    });

    it("stops and says so when the buffer was handed to someone else", async () => {
        const data = new Uint8Array(randomBytes(3_000));
        const name = randomBytes(8).toString("hex"); // it can't be closed afterwards, so each run needs its own
        const buffer = await publish(client, name, data);
        const other = await generateKeyPairSigner();
        await client.sendTransaction(getAssignInstruction({ ...buffer, newAuthority: other.address }));
        data[0]! ^= 1;
        await expect(publish(client, name, data)).rejects.toMatchObject({ reason: "incomplete", address: buffer.address });
    });
});

describe("e2e: wrong signer", () => {
    it("rejects writes and closes from anyone but the authority, in both programs", async () => {
        const attacker = await generateKeyPairSigner();
        for (const program of [undefined, SIGMA_PROGRAM]) {
            const data = new Uint8Array(64).fill(program ? 1 : 2);
            const buffer = (await keep(client, data, { program })).address;
            const before = (await accountData(buffer))!;
            for (const ix of [getWriteInstruction({ address: buffer, authority: attacker, program, offset: 0, bytes: new Uint8Array(8).fill(9) }), getCloseInstruction({ address: buffer, authority: attacker, program })]) {
                const err: any = await client.sendTransaction(ix).then(() => null, (e) => e);
                expect(JSON.stringify(err?.cause ?? err, (_, v) => (typeof v === "bigint" ? Number(v) : v))).toMatch(program ? /"code":1\b/ : /"code":2\b/);
            }
            expect(Buffer.from((await accountData(buffer))!).equals(Buffer.from(before))).toBe(true);
            await client.sendTransaction(getCloseInstruction({ address: buffer, authority: signer, program }));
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
        const deployment = await getSigmaBufferDeployment({ authority: writer.address, deployer: signer, immutable, upgradeAuthority: handOver ? writer.address : undefined });
        await web3Send({ instructions: deployment.instructions, version: "legacy" });
        const { value: info } = await client.rpc.getAccountInfo(deployment.programAddress, { encoding: "base64", commitment: "confirmed" }).send();
        expect(info?.executable).toBe(true);
        // ProgramData: byte 12 says whether an upgrade authority remains, 13..45 is it, then the program.
        const programData = (await accountData(deployment.programDataAddress))!;
        expect(programData[12]).toBe(immutable ? 0 : 1);
        if (!immutable) expect(getAddressDecoder().decode(programData.subarray(13, 45))).toBe(handOver ? writer.address : signer.address);
        expect(getSigmaBufferAuthority(programData)).toBe(writer.address);

        // A program is usable from the slot after it was deployed.
        await new Promise((r) => setTimeout(r, 1_000));
        const data = new Uint8Array(randomBytes(5_000));
        const program = deployment.programAddress;
        const buffer = (await keep(client, data, { program, authority: writer })).address;
        expect(Buffer.from((await accountData(buffer))!).equals(Buffer.from(data))).toBe(true);
        if (separateWriter) {
            // The deployer isn't the writer, so its writes are refused.
            await expect(client.sendTransaction(getWriteInstruction({ address: buffer, authority: signer, program, offset: 0, bytes: new Uint8Array(8) }))).rejects.toThrow();
        }
        await client.sendTransaction(getCloseInstruction({ address: buffer, authority: writer, program }));
        expect(await accountData(buffer)).toBeNull();
    });
});
