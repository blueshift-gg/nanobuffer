/**
 * End-to-end against a local validator with both programs loaded:
 *
 *   yarn validator      # nanobuffer at its canonical address + a sigmabuffer build for SIGNER
 *   yarn test:e2e
 *
 * Kit drives the upload; web3.js v3 sends the close from the very same SDK
 * instructions to show both work unchanged.
 */
import { readFileSync } from "fs";
import { homedir } from "os";
import { randomBytes } from "crypto";
import { describe, expect, it } from "vitest";
import {
    appendTransactionMessageInstructions,
    createKeyPairSignerFromBytes,
    createSolanaRpc,
    createSolanaRpcSubscriptions,
    createTransactionMessage,
    generateKeyPairSigner,
    getAddressDecoder,
    address,
    getSignatureFromTransaction,
    pipe,
    sendAndConfirmTransactionFactory,
    setTransactionMessageConfig,
    setTransactionMessageFeePayerSigner,
    setTransactionMessageLifetimeUsingBlockhash,
    signTransactionMessageWithSigners,
    type Address,
    type KeyPairSigner,
} from "@solana/kit";
import { Connection, PublicKey, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { NanoBuffer, SigmaBuffer, getSigmaBufferAuthority, getSigmaBufferDeployment, rentExemption, type BufferPlannerOptions, type TransactionPlan, type TransactionVersion } from "../sdk/ts";

const RPC_URL = process.env.RPC_URL ?? "http://127.0.0.1:8899";
const WS_URL = RPC_URL.replace(/^http/, "ws").replace(/:8899\b/, ":8900");
const rpc = createSolanaRpc(RPC_URL);
const rpcSubscriptions = createSolanaRpcSubscriptions(WS_URL);
const sendAndConfirm = sendAndConfirmTransactionFactory({ rpc, rpcSubscriptions });

const keypairBytes = (path: string) => Uint8Array.from(JSON.parse(readFileSync(path, "utf8")));
/** Where scripts/validator.sh loads the sigmabuffer build. */
const SIGMA_PROGRAM = address("Sigma11111111111111111111111111111111111111");

async function send(plan: TransactionPlan, payer: KeyPairSigner, version: TransactionVersion) {
    const { value: latestBlockhash } = await rpc.getLatestBlockhash().send();
    const message = pipe(
        createTransactionMessage({ version }),
        (m) => setTransactionMessageFeePayerSigner(payer, m),
        (m) => setTransactionMessageLifetimeUsingBlockhash(latestBlockhash, m),
        (m) => (plan.config ? setTransactionMessageConfig(plan.config, m as any) : m),
        (m) => appendTransactionMessageInstructions(plan.instructions, m),
    );
    const tx = await signTransactionMessageWithSigners(message as any);
    await sendAndConfirm(tx as any, { commitment: "confirmed" });
    return getSignatureFromTransaction(tx);
}

async function accountData(address: Address): Promise<Uint8Array | null> {
    const { value } = await rpc.getAccountInfo(address, { encoding: "base64", commitment: "confirmed" }).send();
    return value ? Uint8Array.from(Buffer.from(value.data[0], "base64")) : null;
}

async function inBatches<T>(items: T[], size: number, f: (t: T) => Promise<unknown>) {
    for (let i = 0; i < items.length; i += size) await Promise.all(items.slice(i, i + size).map(f));
}

type Planner = NanoBuffer | SigmaBuffer;
type Opts = Omit<BufferPlannerOptions, "buffer">;
// The default: buffers at createWithSeed addresses, no buffer keypair.
const variants: Array<[string, (data: Uint8Array, opts: Opts) => Promise<Planner>]> = [
    ["nanobuffer", (data, opts) => NanoBuffer.create(data, opts)],
    ["sigmabuffer", (data, opts) => SigmaBuffer.create(data, { ...opts, programAddress: SIGMA_PROGRAM })],
];
const signer = () => createKeyPairSignerFromBytes(keypairBytes(process.env.SIGNER ?? `${homedir()}/.config/solana/id.json`));

for (const [name, make] of variants) describe.each<TransactionVersion>([1, 0, "legacy"])(`nanobuffer e2e (${name}, version %s)`, (version) => {
    it("initializes, writes in parallel, self-heals, verifies and closes", async () => {
        const authority = await signer();
        const data = new Uint8Array(randomBytes(100_000));
        const buf = await make(data, { authority, version, microLamportsPerComputeUnit: 1_000n });
        const buffer = { address: buf.address };
        const lamports = await rpc.getMinimumBalanceForRentExemption(BigInt(buf.size)).send();

        await send(buf.createAccount(lamports), authority, version);

        // Parallel broadcast; exact CU limits mean any under-budget write fails loudly.
        const writes = buf.writes();
        let firstWrite: string | undefined;
        await inBatches(writes, 50, async (plan) => {
            const sig = await send(plan, authority, version);
            firstWrite ??= sig;
        });

        // Self-heal: resend anything that didn't land.
        let pending = buf.pendingWrites((await accountData(buffer.address))!);
        for (let round = 0; pending.length && round < 3; round++) {
            await inBatches(pending, 50, (plan) => send(plan, authority, version));
            pending = buf.pendingWrites((await accountData(buffer.address))!);
        }
        const onChain = (await accountData(buffer.address))!;
        expect(buf.isComplete(onChain)).toBe(true);
        if (name === "nanobuffer") {
            expect(Buffer.from(onChain.subarray(0, 32)).equals(Buffer.from(new PublicKey(authority.address).toBytes()))).toBe(true);
        }

        // The requested CU limit is the exact amount consumed.
        const tx = await rpc
            .getTransaction(firstWrite as any, { commitment: "confirmed", maxSupportedTransactionVersion: 1 as any, encoding: "json" })
            .send();
        expect(tx?.meta?.computeUnitsConsumed).toBe(BigInt(writes[0]!.computeUnitLimit));

        // Close via web3.js v3 using the same Kit instructions.
        const connection = new Connection(RPC_URL, "confirmed");
        const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash();
        const close = buf.close();
        const message = new TransactionMessage({ payerKey: new PublicKey(authority.address), instructions: close.instructions, recentBlockhash: blockhash });
        const vtx = new VersionedTransaction(version === "legacy" ? message.compileToLegacyMessage() : message.compileToV0Message());
        await vtx.sign([authority], { lastValidBlockHeight: BigInt(lastValidBlockHeight) });
        const signature = await connection.sendRawTransaction(vtx.serialize());
        await connection.confirmTransaction({ signature, blockhash, lastValidBlockHeight }, "confirmed");

        expect(await accountData(buffer.address)).toBeNull();
    });
});

describe("e2e: upload()", () => {
    it("uploads to both programs in one call, paying the formula's rent", async () => {
        const authority = await signer();
        const sendV1 = (plan: TransactionPlan) => send(plan, authority, 1);
        const read = (address: Address) => accountData(address);
        for (const buf of [
            await NanoBuffer.create(new Uint8Array(randomBytes(30_000)), { authority, version: 1 }),
            await SigmaBuffer.create(new Uint8Array(randomBytes(30_000)), { authority, version: 1, programAddress: SIGMA_PROGRAM }),
        ]) {
            expect(rentExemption(buf.size)).toBe(await rpc.getMinimumBalanceForRentExemption(BigInt(buf.size)).send());
            const result = await buf.upload({ send: sendV1, read });
            expect(result.transactions).toBe(buf.shards.length);
            expect(buf.isComplete((await read(buf.address))!)).toBe(true);
            await sendV1(buf.close());
        }
    });
});

describe("nanobuffer e2e: keypair buffers", () => {
    it("still creates and fills a buffer from a fresh keypair", async () => {
        const authority = await signer();
        for (const [name, make] of [
            ["nanobuffer", (data: Uint8Array, opts: BufferPlannerOptions) => new NanoBuffer(data, opts)],
            ["sigmabuffer", (data: Uint8Array, opts: BufferPlannerOptions) => new SigmaBuffer(data, { ...opts, programAddress: SIGMA_PROGRAM })],
        ] as const) {
            const buffer = await generateKeyPairSigner();
            const data = new Uint8Array(randomBytes(9_000));
            const buf = make(data, { buffer, authority, version: 1 });
            await send(buf.createAccount(await rpc.getMinimumBalanceForRentExemption(BigInt(buf.size)).send()), authority, 1);
            await inBatches(buf.writes(), 50, (plan) => send(plan, authority, 1));
            expect((await buf.verify((await accountData(buffer.address))!)).ok, name).toBe(true);
            await send(buf.close(), authority, 1);
        }
    });

    it("finds a seeded buffer again from its seed", async () => {
        const authority = await signer();
        const data = new Uint8Array(randomBytes(6_000));
        const first = await NanoBuffer.create(data, { authority, version: 1 });
        await send(first.createAccount(await rpc.getMinimumBalanceForRentExemption(BigInt(first.size)).send()), authority, 1);
        // Later, e.g. after a reload: the same seed gives the same address, and the upload resumes.
        const again = await NanoBuffer.create(data, { authority, version: 1, seed: first.seed });
        expect(again.address).toBe(first.address);
        await inBatches(again.pendingWrites((await accountData(again.address))!), 50, (plan) => send(plan, authority, 1));
        expect((await again.verify((await accountData(again.address))!)).ok).toBe(true);

        // Assign to a new key: the old one is locked out, the new one closes it.
        const next = await generateKeyPairSigner();
        await send(again.assign(next.address), authority, 1);
        expect(Buffer.from((await accountData(again.address))!.subarray(0, 32)).equals(Buffer.from(new PublicKey(next.address).toBytes()))).toBe(true);
        await expect(send(again.close(), authority, 1)).rejects.toThrow();
        await send(new NanoBuffer(data, { buffer: again.address, authority: next, payer: authority, version: 1 }).close(), authority, 1);
        expect(await accountData(again.address)).toBeNull();
    });
});

describe("sigmabuffer e2e: wrong signer", () => {
    it("rejects a write from anyone but the baked-in authority", async () => {
        const authority = await createKeyPairSignerFromBytes(keypairBytes(process.env.SIGNER ?? `${homedir()}/.config/solana/id.json`));
        const attacker = await generateKeyPairSigner();
        const buffer = await generateKeyPairSigner();
        const opts = { buffer, version: 0 as const, programAddress: SIGMA_PROGRAM };
        const owned = new SigmaBuffer(new Uint8Array(64), { ...opts, authority });
        await send(owned.createAccount(await rpc.getMinimumBalanceForRentExemption(64n).send()), authority, 0);

        const evil = new SigmaBuffer(new Uint8Array(64).fill(1), { ...opts, authority: attacker, payer: authority });
        const [attack] = evil.pendingWrites(new Uint8Array(64)); // a plain Write signed by the attacker
        const err: any = await send(attack!, authority, 0).then(() => null, (e) => e);
        expect(err?.cause?.context?.code, String(err?.cause ?? err)).toBe(1); // sigmabuffer's only error
        expect((await accountData(buffer.address))!.every((b) => b === 0)).toBe(true);
        await send(owned.close(), authority, 0);
    });
});

describe.each([
    { name: "the deployer writes", separateWriter: false, immutable: false, handOver: false, keypairs: false },
    { name: "immutable, keypair addresses", separateWriter: false, immutable: true, handOver: false, keypairs: true },
    { name: "a separate writer, upgrades handed to it", separateWriter: true, immutable: false, handOver: true, keypairs: false },
])("sigmabuffer e2e: deploy from the SDK alone ($name)", ({ separateWriter, immutable, handOver, keypairs }) => {
    it("builds, deploys and uses a brand-new sigmabuffer in one transaction, with no toolchain", async () => {
        const deployer = await createKeyPairSignerFromBytes(keypairBytes(process.env.SIGNER ?? `${homedir()}/.config/solana/id.json`));
        const [program, loaderBuffer, buffer, other] = await Promise.all([generateKeyPairSigner(), generateKeyPairSigner(), generateKeyPairSigner(), generateKeyPairSigner()]);
        // The writer never signs the deploy: it can be a key that lives elsewhere.
        const writer = separateWriter ? other : deployer;
        const rent = (space: number) => rpc.getMinimumBalanceForRentExemption(BigInt(space)).send();
        const deployment = await getSigmaBufferDeployment({
            authority: writer.address,
            deployer,
            ...(keypairs ? { program, loaderBuffer } : {}),
            rent,
            immutable,
            upgradeAuthority: handOver ? writer.address : undefined,
        });
        expect(deployment.transactions.length).toBe(1);
        for (const instructions of deployment.transactions) {
            await send({ instructions, computeUnitLimit: 0, loadedAccountsDataSizeLimit: 0, size: 0 }, deployer, 0);
        }
        expect(deployment.programAddress === program.address).toBe(keypairs);
        const { value: info } = await rpc.getAccountInfo(deployment.programAddress, { encoding: "base64", commitment: "confirmed" }).send();
        expect(info?.executable).toBe(true);
        // ProgramData: byte 12 says whether an upgrade authority remains, 13..45 is it, then the program.
        const programData = (await accountData(deployment.programDataAddress))!;
        expect(programData[12]).toBe(immutable ? 0 : 1);
        if (!immutable) expect(getAddressDecoder().decode(programData.subarray(13, 45))).toBe(handOver ? writer.address : deployer.address);
        expect(getSigmaBufferAuthority(programData.subarray(45))).toBe(writer.address);

        // A program is usable from the slot after it was deployed.
        await new Promise((r) => setTimeout(r, 1_000));
        const data = new Uint8Array(randomBytes(5_000));
        const sigma = new SigmaBuffer(data, { buffer, authority: writer, payer: deployer, programAddress: deployment.programAddress });
        await send(sigma.createAccount(await rent(sigma.size)), deployer, 0);
        await Promise.all(sigma.writes().map((plan) => send(plan, deployer, 0)));
        expect(sigma.isComplete((await accountData(buffer.address))!)).toBe(true);
        if (separateWriter) {
            // The deployer isn't the writer, so its writes are refused.
            const intruder = new SigmaBuffer(new Uint8Array(8).fill(7), { buffer, authority: deployer, programAddress: deployment.programAddress });
            const err: any = await send(intruder.pendingWrites(new Uint8Array(8))[0]!, deployer, 0).then(() => null, (e) => e);
            expect(err?.cause?.context?.code, String(err?.cause ?? err)).toBe(1);
        }
        await send(sigma.close(), deployer, 0);
        expect(await accountData(buffer.address)).toBeNull();
    });
});
