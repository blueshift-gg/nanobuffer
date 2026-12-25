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
import { address, createClient, createKeyPairSignerFromBytes, generateKeyPairSigner, getAddressDecoder, getTransactionMessageComputeUnitLimit, type Address, type KeyPairSigner } from "@solana/kit";
import { solanaRpc } from "@solana/kit-plugin-rpc";
import { payer } from "@solana/kit-plugin-signer";
import { Connection, PublicKey, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { UploadError, findBuffers, getAssignInstruction, getCloseInstruction, getWriteInstruction, planUpload, upload, type UploadTransaction } from "../sdk/ts/index";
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
            const buffer = await upload(client, data, options);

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
            await web3Send({ instructions: [getCloseInstruction({ buffer, authority: signer.address, program })], version: 0 });
            expect(await accountData(buffer)).toBeNull();
        });
    });

describe("e2e: any client", () => {
    it("uploads through send and read functions built on web3.js", async () => {
        const data = new Uint8Array(randomBytes(30_000));
        for (const program of [undefined, SIGMA_PROGRAM]) {
            const buffer = await upload({ send: web3Send, read: accountData }, data, { authority: signer.address, program });
            expect(Buffer.from((await accountData(buffer))!.subarray(program ? 0 : 32)).equals(Buffer.from(data))).toBe(true);
            await client.sendTransaction(getCloseInstruction({ buffer, authority: signer, program }));
            expect(await accountData(buffer)).toBeNull();
        }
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
        expect(await upload(client, data, { onProgress: (p) => progress.push(p.written) })).toBe(plan.address);
        expect(progress[0]).toBeGreaterThan(0);
        expect(progress.at(-1)).toBe(40_000);

        // Assign to a new key: the old one is locked out, the new one closes it.
        const next = await generateKeyPairSigner();
        await client.sendTransaction(getAssignInstruction({ buffer: plan.address, authority: signer, newAuthority: next.address }));
        expect(getAddressDecoder().decode((await accountData(plan.address))!.subarray(0, 32))).toBe(next.address);
        await expect(client.sendTransaction(getCloseInstruction({ buffer: plan.address, authority: signer }))).rejects.toThrow();
        await client.sendTransaction(getCloseInstruction({ buffer: plan.address, authority: next }));
        expect(await accountData(plan.address)).toBeNull();
    });

    it("refuses a buffer of another size at the same seed, naming it", async () => {
        const first = await upload(client, new Uint8Array(randomBytes(500)), { seed: "same-seed" });
        const error: UploadError = await upload(client, new Uint8Array(randomBytes(600)), { seed: "same-seed" }).then(() => null as never, (e) => e);
        expect([error.reason, error.address]).toEqual(["size", first]);
        await client.sendTransaction(getCloseInstruction({ buffer: first, authority: signer }));
    });
});

describe("e2e: wrong signer", () => {
    it("rejects writes and closes from anyone but the authority, in both programs", async () => {
        const attacker = await generateKeyPairSigner();
        for (const program of [undefined, SIGMA_PROGRAM]) {
            const data = new Uint8Array(64).fill(program ? 1 : 2);
            const buffer = await upload(client, data, { program });
            const before = (await accountData(buffer))!;
            for (const ix of [getWriteInstruction({ buffer, authority: attacker, program, offset: 0, bytes: new Uint8Array(8).fill(9) }), getCloseInstruction({ buffer, authority: attacker, program })]) {
                const err: any = await client.sendTransaction(ix).then(() => null, (e) => e);
                expect(JSON.stringify(err?.cause ?? err, (_, v) => (typeof v === "bigint" ? Number(v) : v))).toMatch(program ? /"code":1\b/ : /"code":2\b/);
            }
            expect(Buffer.from((await accountData(buffer))!).equals(Buffer.from(before))).toBe(true);
            await client.sendTransaction(getCloseInstruction({ buffer, authority: signer, program }));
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
        const buffer = await upload(client, data, { program, authority: writer });
        expect(Buffer.from((await accountData(buffer))!).equals(Buffer.from(data))).toBe(true);
        if (separateWriter) {
            // The deployer isn't the writer, so its writes are refused.
            await expect(client.sendTransaction(getWriteInstruction({ buffer, authority: signer, program, offset: 0, bytes: new Uint8Array(8) }))).rejects.toThrow();
        }
        await client.sendTransaction(getCloseInstruction({ buffer, authority: writer, program }));
        expect(await accountData(buffer)).toBeNull();
    });
});
