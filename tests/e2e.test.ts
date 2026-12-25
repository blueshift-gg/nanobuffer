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
import { AccountRole, address, createClient, createKeyPairSignerFromBytes, generateKeyPairSigner, getAddressDecoder, getTransactionMessageComputeUnitLimit, type Address, type KeyPairSigner } from "@solana/kit";
import { solanaRpc } from "@solana/kit-plugin-rpc";
import { payer } from "@solana/kit-plugin-signer";
import { Connection, PublicKey, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { UploadError, findBuffers, getAssignInstruction, getCloseInstruction, getWriteInstruction, planUpload, uploadAndKeep, withBuffer, type BufferAccounts, type UploadTransaction } from "../sdk/ts/index";
import { getSigmaBufferAuthority, getSigmaBufferDeployment } from "../sdk/ts/sigma";

const RPC_URL = process.env.RPC_URL ?? "http://127.0.0.1:8899";
/** Where scripts/validator.sh loads the sigmabuffer built for SIGNER. */
const SIGMA_PROGRAM = address("Sigma11111111111111111111111111111111111111");
if (!process.env.SIGNER) throw new Error("set SIGNER to the keypair the validator was started with");
const signer = await createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(readFileSync(process.env.SIGNER, "utf8"))));
const clientFor = (who: KeyPairSigner) => createClient().use(payer(who)).use(solanaRpc({ rpcUrl: RPC_URL }));
const client = clientFor(signer);
const connection = new Connection(RPC_URL, "confirmed");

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
            const buffer = (await uploadAndKeep(client, data, options)).address;

            const onChain = (await accountData(buffer))!;
            const header = program ? 0 : 32;
            expect(Buffer.from(onChain.subarray(header)).equals(Buffer.from(data))).toBe(true);
            if (!program) expect(getAddressDecoder().decode(onChain.subarray(0, 32))).toBe(signer.address);

            // Sending a write again is harmless, and shows its limit is what it consumes.
            const plan = await planUpload(data, { ...options, authority: signer });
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
            const buffer = (await uploadAndKeep({ send: web3Send, read: accountData }, data, { authority: signer.address, program })).address;
            expect(Buffer.from((await accountData(buffer))!.subarray(program ? 0 : 32)).equals(Buffer.from(data))).toBe(true);
            await client.sendTransaction(getCloseInstruction({ address: buffer, authority: signer, program }));
            expect(await accountData(buffer)).toBeNull();
        }
    });
});

describe("e2e: a lent buffer", () => {
    const data = () => new Uint8Array(randomBytes(20_000));

    it("is uploaded with one signing call, handed to the caller, and closed afterwards", async () => {
        const calls: number[] = [];
        const counting = { address: signer.address, signTransactions: (txs: any) => (calls.push(txs.length), signer.signTransactions(txs)) };
        const bytes = data();
        const result = await withBuffer(clientFor(counting as KeyPairSigner), bytes, { version: 0 }, async (buffer) => {
            expect(Buffer.from((await accountData(buffer.address))!.subarray(32)).equals(Buffer.from(bytes))).toBe(true);
            return buffer.address;
        });
        // One call signed the create and every write, one more the close.
        expect(calls).toEqual([(await planUpload(bytes, { authority: signer, version: 0 })).writes.length, 1]);
        expect(await accountData(result)).toBeNull();
    });

    it("is closed when the caller's code throws, and the same error comes out", async () => {
        const boom = new Error("boom");
        let address: Address;
        await expect(withBuffer(client, data(), (buffer) => ((address = buffer.address), Promise.reject(boom)))).rejects.toBe(boom);
        expect(await accountData(address!)).toBeNull();
        expect(boom.cause).toBeUndefined();
    });

    it("may be closed by the caller's own transaction", async () => {
        for (const program of [undefined, SIGMA_PROGRAM]) {
            const address = await withBuffer(client, data(), { program }, async (buffer) => {
                await client.sendTransaction(getCloseInstruction(buffer));
                return buffer.address;
            });
            expect(await accountData(address)).toBeNull();
        }
    });

    it("names the buffer that still holds the deposit when the close fails", async () => {
        const next = await generateKeyPairSigner();
        // The caller hands the buffer to another key, so the lender can no longer close it.
        const giveAway = (buffer: BufferAccounts) => client.sendTransaction(getAssignInstruction({ ...buffer, newAuthority: next.address }));
        const error: UploadError = await withBuffer(client, data(), giveAway).then(() => null as never, (e) => e);
        expect(error).toBeInstanceOf(UploadError);
        expect(error.reason).toBe("close");
        expect(error.message).toContain("SOL");
        expect(error.cause).toBeTruthy();
        expect(await accountData(error.address)).not.toBeNull();
        await client.sendTransaction(getCloseInstruction({ address: error.address, authority: next }));

        // The caller's error still wins; the failed close is its cause.
        const boom = new Error("boom");
        const both = await withBuffer(client, data(), async (buffer) => {
            await giveAway(buffer);
            throw boom;
        }).then(() => null as never, (e) => e);
        expect(both).toBe(boom);
        expect((boom.cause as UploadError).reason).toBe("close");
        await client.sendTransaction(getCloseInstruction({ address: (boom.cause as UploadError).address, authority: next }));
    });

    it("is kept when the upload gives up, so the same call carries on", async () => {
        const bytes = data();
        let used = 0;
        const flaky = { read: accountData, send: (m: UploadTransaction) => (m.instructions.some((ix) => ix.programAddress === "11111111111111111111111111111111") ? web3Send(m) : Promise.reject(new Error("offline"))) };
        const error: UploadError = await withBuffer(flaky, bytes, { authority: signer.address }, () => used++).then(() => null as never, (e) => e);
        expect([error.reason, (error.cause as Error).message, used]).toEqual(["incomplete", "offline", 0]);
        expect(error.message).toContain("SOL");
        expect(await accountData(error.address)).not.toBeNull();
        expect(await withBuffer(client, bytes, (buffer) => buffer.address)).toBe(error.address);
        expect(await accountData(error.address)).toBeNull();
    });

    it("fails at once, with the reason, when the payer cannot fund the buffer", async () => {
        const broke = clientFor(await generateKeyPairSigner());
        const started = Date.now();
        const error: UploadError = await withBuffer(broke, data(), () => {}).then(() => null as never, (e) => e);
        expect(error.reason).toBe("create");
        expect(error.cause).toBeTruthy();
        expect(Date.now() - started).toBeLessThan(5_000);
    });
});

describe("e2e: the example verifier", () => {
    /** Where scripts/validator.sh loads examples/rust/nanobuffer. */
    const VERIFIER = address("Examp1e111111111111111111111111111111111111");
    const verify = (buffer: BufferAccounts, hash: Uint8Array) =>
        client.sendTransaction([{ programAddress: VERIFIER, accounts: [{ address: buffer.address, role: AccountRole.READONLY }], data: hash }, getCloseInstruction(buffer)]);

    it("checks 30,000 bytes against their sha256 and returns the deposit in the same transaction", async () => {
        const proof = new Uint8Array(randomBytes(30_000));
        const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", proof));
        const before = (await client.rpc.getBalance(signer.address, { commitment: "confirmed" }).send()).value;
        const address = await withBuffer(client, proof, async (buffer) => (await verify(buffer, hash), buffer.address));
        expect(await accountData(address)).toBeNull();
        // Only fees were spent: 5,000 lamports for each of the 8 upload transactions and the verify.
        expect(before - (await client.rpc.getBalance(signer.address, { commitment: "confirmed" }).send()).value).toBeLessThan(100_000n);

        // A wrong hash is refused, and the lender still closes the buffer.
        await expect(withBuffer(client, proof, (buffer) => verify(buffer, hash.map((b) => b ^ 1)))).rejects.toThrow();
        expect(await accountData(address)).toBeNull();
    });
});

describe("e2e: a published account, updated in place", () => {
    it("resends only what changed; one transaction is atomic, several are not, and nothing orders them", async () => {
        const sent: UploadTransaction[] = [];
        const counting = { read: accountData, send: (m: UploadTransaction) => (sent.push(m), web3Send(m)) };
        const options = { authority: signer.address, program: SIGMA_PROGRAM, seed: "table" };
        const table = new Uint8Array(randomBytes(20_000));
        const buffer = await uploadAndKeep(counting, table, options);
        const read = async () => Buffer.from((await accountData(buffer.address))!);

        // The same call with new data patches the same account: one chunk changed, one transaction.
        const next = table.slice();
        next[10_000]! ^= 1;
        sent.length = 0;
        expect((await uploadAndKeep(counting, next, options)).address).toBe(buffer.address);
        expect(sent.length).toBe(1);
        expect((await read()).equals(Buffer.from(next))).toBe(true);

        // Several writes in one transaction land together.
        await client.sendTransaction([getWriteInstruction({ ...buffer, authority: signer, offset: 0, bytes: new Uint8Array([1, 2]) }), getWriteInstruction({ ...buffer, authority: signer, offset: 19_998, bytes: new Uint8Array([3, 4]) })]);
        expect([...(await read()).subarray(0, 2), ...(await read()).subarray(19_998)]).toEqual([1, 2, 3, 4]);

        // An update spread over several transactions can be read half done...
        const [older, newer] = [new Uint8Array(20_000).fill(5), new Uint8Array(20_000).fill(6)];
        const [olderPlan, newerPlan] = await Promise.all([planUpload(older, options), planUpload(newer, options)]);
        await uploadAndKeep(counting, older, options);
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
        const plan = await planUpload(data, { authority: signer });
        // Create it, write one chunk, then "crash".
        await client.sendTransaction(plan.create);
        await client.sendTransaction(plan.writes[3]!);
        expect(plan.missing((await accountData(plan.address))!).length).toBe(plan.writes.length - 2);
        const open = await findBuffers(client.rpc, { authority: signer.address });
        expect(open.find((b) => b.address === plan.address)).toEqual({ address: plan.address, size: 40_032, deposit: plan.deposit });

        // Later, with nothing remembered: the same data finds the same buffer.
        const progress: number[] = [];
        expect((await uploadAndKeep(client, data, { onProgress: (p) => progress.push(p.written) })).address).toBe(plan.address);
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

    it("refuses a buffer of another size at the same seed, naming it", async () => {
        const first = (await uploadAndKeep(client, new Uint8Array(randomBytes(500)), { seed: "same-seed" })).address;
        const error: UploadError = await uploadAndKeep(client, new Uint8Array(randomBytes(600)), { seed: "same-seed" }).then(() => null as never, (e) => e);
        expect([error.reason, error.address]).toEqual(["size", first]);
        await client.sendTransaction(getCloseInstruction({ address: first, authority: signer }));
    });
});

describe("e2e: wrong signer", () => {
    it("rejects writes and closes from anyone but the authority, in both programs", async () => {
        const attacker = await generateKeyPairSigner();
        for (const program of [undefined, SIGMA_PROGRAM]) {
            const data = new Uint8Array(64).fill(program ? 1 : 2);
            const buffer = (await uploadAndKeep(client, data, { program })).address;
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
        const buffer = (await uploadAndKeep(client, data, { program, authority: writer })).address;
        expect(Buffer.from((await accountData(buffer))!).equals(Buffer.from(data))).toBe(true);
        if (separateWriter) {
            // The deployer isn't the writer, so its writes are refused.
            await expect(client.sendTransaction(getWriteInstruction({ address: buffer, authority: signer, program, offset: 0, bytes: new Uint8Array(8) }))).rejects.toThrow();
        }
        await client.sendTransaction(getCloseInstruction({ address: buffer, authority: writer, program }));
        expect(await accountData(buffer)).toBeNull();
    });
});
