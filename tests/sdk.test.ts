import { describe, expect, it } from "vitest";
import { randomBytes } from "crypto";
import { execFileSync } from "child_process";
import { readFileSync, unlinkSync } from "fs";
import {
    compileTransaction,
    generateKeyPairSigner,
    getAddressDecoder,
    getTransactionMessageComputeUnitLimit,
    getTransactionMessageSize,
    getTransactionSize,
    setTransactionMessageLifetimeUsingBlockhash,
    type Address,
    type Blockhash,
    type TransactionVersion,
} from "@solana/kit";
import { PublicKey, SystemProgram, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { NANOBUFFER_PROGRAM_ADDRESS, UploadError, getAssignInstruction, getCloseInstruction, getWriteInstruction, planUpload, publish, type UploadPlan, type UploadTransaction } from "../sdk/ts/index";
import { SIGMABUFFER_DEPOSIT, getSigmaBufferAuthority, getSigmaBufferDeployment, getSigmaBufferProgram } from "../sdk/ts/sigma";

const randomAddress = (): Address => getAddressDecoder().decode(randomBytes(32));
const blockhash = randomAddress() as unknown as Blockhash;
const SYSTEM = "11111111111111111111111111111111";
const LIMIT = { legacy: 1232, 0: 1232, 1: 4096 } as const;

/** Signed size as Kit compiles it. */
const kitSize = (m: UploadTransaction) => getTransactionSize(compileTransaction(setTransactionMessageLifetimeUsingBlockhash({ blockhash, lastValidBlockHeight: 0n }, m) as any));

/** Signed size as web3.js v3 compiles it, from the same instructions. */
function web3Size(m: UploadTransaction): number {
    const message = new TransactionMessage({ payerKey: new PublicKey(m.feePayer.address), instructions: [...m.instructions], recentBlockhash: blockhash, transactionConfig: (m as any).config });
    const compiled = m.version === "legacy" ? message.compileToLegacyMessage() : m.version === 0 ? message.compileToV0Message() : message.compileToV1Message();
    return new VersionedTransaction(compiled).serialize().length;
}

describe("nanobuffer SDK", () => {
    const buffer = randomAddress();
    const authority = randomAddress();
    const sigma = randomAddress();

    it("names the same program id as the Rust crate", () => {
        expect(readFileSync("sdk/rust/nanobuffer/src/lib.rs", "utf8")).to.contain(`pub const ID: Address = address!("${NANOBUFFER_PROGRAM_ADDRESS}");`);
    });

    it("encodes the instructions of both programs", () => {
        const w = getWriteInstruction({ address: buffer, authority, offset: 0x030201, bytes: Uint8Array.of(9, 8) });
        expect([...w.data]).to.deep.equal([9, 8, 0x21, 2, 3, 0]); // tag = offset + 32
        expect(w.programAddress).to.equal("Buffer3k6hFxooeC7KURTBGgbqxdMaFZfDtuiSpfmk1f");
        expect(w.accounts.map((a) => [a.address, a.role])).to.deep.equal([[buffer, 1], [authority, 3]]);
        expect(getCloseInstruction({ address: buffer, authority }).data.length).to.equal(0);
        const newAuthority = randomAddress();
        const assign = getAssignInstruction({ address: buffer, authority, newAuthority });
        expect([...assign.data]).to.deep.equal([0]);
        expect(assign.accounts.map((a) => [a.address, a.role])).to.deep.equal([[buffer, 1], [authority, 3], [newAuthority, 0]]);
        expect(() => getWriteInstruction({ address: buffer, authority, offset: 2 ** 32 - 32, bytes: new Uint8Array() })).to.throw(RangeError);
        expect(getWriteInstruction({ address: buffer, authority, offset: 2 ** 32 - 33, bytes: new Uint8Array() }).data.length).to.equal(4);

        const s = getWriteInstruction({ address: buffer, authority, program: sigma, offset: 0x030201, bytes: Uint8Array.of(9, 8) });
        expect([...s.data]).to.deep.equal([9, 8, 1, 2, 3, 0]); // tag = offset
        expect(s.programAddress).to.equal(sigma);
        expect(getCloseInstruction({ address: buffer, authority, program: sigma }).data.length).to.equal(0);
        expect(() => getWriteInstruction({ address: buffer, authority, program: sigma, offset: 2 ** 32, bytes: new Uint8Array() })).to.throw(RangeError);
    });

    it("only attaches a signer where one signs", async () => {
        const signer = await generateKeyPairSigner();
        const w = getWriteInstruction({ address: buffer, authority: signer, offset: 0, bytes: new Uint8Array() });
        expect(w.accounts[0]).to.deep.equal({ address: buffer, role: 1 });
        expect(w.accounts[1]).to.deep.equal({ address: signer.address, role: 3, signer });
    });

    for (const program of [undefined, sigma])
        for (const [version, computeUnitPrice] of [["legacy", undefined], [0, 5_000n], [1, undefined], [1, 5_000n]] as [TransactionVersion, bigint | undefined][]) {
            it(`${program ? "sigmabuffer" : "nanobuffer"}: fills ${version} transactions (price ${computeUnitPrice ?? "none"}) to the byte, as Kit and web3.js v3 serialize them`, async () => {
                const data = new Uint8Array(randomBytes(30_000));
                const plan = await planUpload(data, { authority, program, version, computeUnitPrice });
                for (const m of [plan.create, ...plan.writes.slice(0, -1)]) {
                    expect(getTransactionMessageSize(m)).to.equal(kitSize(m));
                    expect(web3Size(m)).to.equal(kitSize(m));
                }
                // The create and every full write use the whole transaction; nothing is over.
                expect(kitSize(plan.create)).to.equal(LIMIT[version]);
                expect(kitSize(plan.writes[1]!)).to.equal(LIMIT[version]);
                expect(kitSize(plan.writes.at(-1)!)).to.be.at.most(LIMIT[version]);
                // The chunks cover the data exactly, in order.
                const header = program ? 0 : 32;
                const account = new Uint8Array(header + data.length);
                for (const m of plan.writes) {
                    const { data: d } = m.instructions.find((ix) => ix.programAddress === (program ?? NANOBUFFER_PROGRAM_ADDRESS))!;
                    const tag = new DataView(d!.buffer, d!.byteOffset + d!.length - 4).getUint32(0, true);
                    account.set(d!.subarray(0, -4), tag);
                }
                expect(Buffer.from(account.subarray(header)).equals(Buffer.from(data))).to.equal(true);
                expect(plan.missing(account)).to.deep.equal([]);
            });
        }

    it("requests exact compute: a claim costs 3 CU more per leading zero word of the authority", async () => {
        const key = (zeroWords: number) => {
            const b = new Uint8Array(randomBytes(32));
            b.fill(0, 0, 8 * zeroWords);
            return getAddressDecoder().decode(b);
        };
        const data = new Uint8Array(1_000);
        for (const [words, units] of [[0, 39], [1, 42], [3, 48]] as const) {
            const plan = await planUpload(data, { authority: key(words) });
            expect(getTransactionMessageComputeUnitLimit(plan.create)).to.equal(3 * 150 + units + 10);
            expect(getTransactionMessageComputeUnitLimit(plan.writes[0]!)).to.equal(31 + 10);
        }
        expect(getTransactionMessageComputeUnitLimit((await planUpload(data, { authority, program: sigma })).writes[0]!)).to.equal(30 + 10);
    });

    it("creates buffers with createWithSeed, matching web3.js, and derives the seed from the data", async () => {
        const data = new Uint8Array(randomBytes(5_000));
        for (const [plan, owner] of [
            [await planUpload(data, { authority, seed: "my-proof" }), NANOBUFFER_PROGRAM_ADDRESS],
            [await planUpload(data, { authority, program: sigma }), sigma],
        ] as const) {
            const expected = await PublicKey.createWithSeed(new PublicKey(authority), plan.seed, new PublicKey(owner));
            expect(plan.address).to.equal(expected.toBase58());
            const create = plan.create.instructions.filter((ix) => ix.programAddress === SYSTEM);
            const space = data.length + (owner === sigma ? 0 : 32);
            expect(plan.deposit).to.equal(BigInt((space + 128) * 6_960));
            // Transfer, allocate and assign with seed, which also work on an address someone already funded.
            const base = { accountPubkey: expected, basePubkey: new PublicKey(authority), seed: plan.seed, programId: new PublicKey(owner) };
            const reference = [SystemProgram.transfer({ fromPubkey: new PublicKey(authority), toPubkey: expected, lamports: Number(plan.deposit) }), SystemProgram.allocate({ ...base, space }), SystemProgram.assign(base)];
            expect(create.map((ix) => Buffer.from(ix.data!).toString("hex"))).to.deep.equal(reference.map((ix) => Buffer.from(ix.data).toString("hex")));
            // Only the authority signs: the buffer never does.
            expect(create.map((ix) => ix.accounts!.map((a) => [a.address, a.role]))).to.deep.equal([[[authority, 3], [expected.toBase58(), 1]], [[expected.toBase58(), 1], [authority, 2]], [[expected.toBase58(), 1], [authority, 2]]]);
            // The first write rides in the same transaction as the create.
            expect(plan.create.instructions.some((ix) => ix.programAddress === owner)).to.equal(true);
        }
        // Same data and authority: same buffer. Other data, or another authority: another.
        const again = await planUpload(data, { authority });
        expect(again.seed).to.match(/^[1-9A-HJ-NP-Za-km-z]{12}$/);
        expect((await planUpload(data.slice(), { authority })).address).to.equal(again.address);
        expect((await planUpload(new Uint8Array(randomBytes(5_000)), { authority })).address).not.to.equal(again.address);
        expect((await planUpload(data, { authority: randomAddress() })).address).not.to.equal(again.address);
        // A separate payer: the authority signs as the base.
        const payer = randomAddress();
        const paid = await planUpload(data, { authority, payer });
        // A separate payer funds the account; the authority signs for its address.
        const [fund, allocate] = paid.create.instructions.filter((ix) => ix.programAddress === SYSTEM);
        expect([fund, allocate].map((ix) => ix!.accounts!.map((a) => [a.address, a.role]))).to.deep.equal([[[payer, 3], [paid.address, 1]], [[paid.address, 1], [authority, 2]]]);
        await expect(planUpload(new Uint8Array(10 * 1024 * 1024), { authority })).rejects.toThrow(RangeError);
    });

    /** A fake chain that applies what it is sent, unless `drop` says the transaction was lost. */
    function chain(plan: UploadPlan, program: Address, drop: (m: UploadTransaction) => boolean) {
        let account: Uint8Array | null = null;
        const sent: UploadTransaction[] = [];
        const isCreate = (m: UploadTransaction) => m.instructions.some((ix) => ix.programAddress === SYSTEM);
        const send = async (m: UploadTransaction) => {
            sent.push(m);
            if (drop(m)) throw new Error("dropped");
            for (const ix of m.instructions) {
                if (ix.programAddress === SYSTEM) {
                    if (ix.data![0] !== 9) continue; // AllocateWithSeed is what gives the account its size
                    if (account) throw new Error("already in use");
                    account = new Uint8Array(Number(new DataView(ix.data!.buffer, ix.data!.byteOffset).getBigUint64(ix.data!.length - 40, true)));
                } else if (ix.programAddress === program) {
                    if (!account) throw new Error("no account");
                    const tag = new DataView(ix.data!.buffer, ix.data!.byteOffset + ix.data!.length - 4).getUint32(0, true);
                    account.set(ix.data!.subarray(0, -4), tag);
                }
            }
        };
        return { send, read: async () => (account ? account.slice() : null), sent, isCreate, set: (a: Uint8Array | null) => (account = a) };
    }
    const variants = [[NANOBUFFER_PROGRAM_ADDRESS, undefined], [sigma, sigma]] as const;

    it("uploads with self-healing when most writes are dropped, then finds nothing left to do", async () => {
        const data = new Uint8Array(randomBytes(60_000));
        for (const [owner, program] of variants) {
            const plan = await planUpload(data, { seed: "t", authority, program });
            let dropping = 0.2;
            // Every write is dropped the first time it is sent.
            const seen = new Set<UploadTransaction>();
            const net = chain(plan, owner, (m) => !net.isCreate(m) && dropping > 0 && !seen.has(m) && !!seen.add(m));
            const progress: number[] = [];
            const address = (await publish(net, "t", data, { authority, program, onProgress: (p) => progress.push(p.written / p.total) })).address;
            expect(address).to.equal(plan.address);
            expect(net.sent.length).to.be.greaterThan(plan.writes.length);
            expect(net.sent.filter(net.isCreate).length).to.equal(1);
            expect(progress[0]).to.be.lessThan(1);
            expect(progress.at(-1)).to.equal(1);
            expect(plan.missing((await net.read())!)).to.deep.equal([]);
            // Again: the same buffer, already complete, nothing sent.
            net.sent.length = 0;
            dropping = 0;
            expect((await publish(net, "t", data, { authority, program })).address).to.equal(address);
            expect(net.sent.length).to.equal(0);
        }
    });

    it("resumes an upload into an existing account without creating it again", async () => {
        const data = new Uint8Array(randomBytes(20_000));
        for (const [owner, program] of variants) {
            const plan = await planUpload(data, { seed: "t", authority, program });
            const net = chain(plan, owner, () => false);
            await net.send(plan.create);
            await net.send(plan.writes[2]!);
            net.sent.length = 0;
            await publish(net, "t", data, { authority, program });
            expect(net.sent.some(net.isCreate)).to.equal(false);
            expect(net.sent.length).to.equal(plan.writes.length - 2);
            expect(plan.missing((await net.read())!)).to.deep.equal([]);
        }
    });

    it("says which buffer holds a deposit when an upload cannot finish", async () => {
        const data = new Uint8Array(randomBytes(9_000));
        const plan = await planUpload(data, { seed: "t", authority });
        const failure = (p: Promise<unknown>) => p.then(() => null, (e) => e as UploadError);

        const noCreate = chain(plan, NANOBUFFER_PROGRAM_ADDRESS, (m) => noCreate.isCreate(m));
        const create = await failure(publish(noCreate, "t", data, { authority }));
        expect([create?.reason, create?.address, (create?.cause as Error).message]).to.deep.equal(["create", plan.address, "dropped"]);

        const wrongSize = chain(plan, NANOBUFFER_PROGRAM_ADDRESS, () => false);
        wrongSize.set(new Uint8Array(9_000 + 33));
        expect((await failure(publish(wrongSize, "t", data, { authority })))?.reason).to.equal("size");

        const noWrites = chain(plan, NANOBUFFER_PROGRAM_ADDRESS, (m) => !noWrites.isCreate(m));
        const incomplete = await failure(publish(noWrites, "t", data, { authority }));
        expect(incomplete).to.be.instanceOf(UploadError);
        expect([incomplete?.reason, incomplete?.address, (incomplete?.cause as Error).message]).to.deep.equal(["incomplete", plan.address, "dropped"]);
        expect(incomplete?.message).to.contain("SOL");
        expect(noWrites.sent.length).to.equal(1 + 4 * (plan.writes.length - 1)); // create, first send, 3 more that land nothing
    });

    it("limits the transactions in flight", async () => {
        const data = new Uint8Array(randomBytes(40_000));
        const plan = await planUpload(data, { seed: "t", authority });
        const net = chain(plan, NANOBUFFER_PROGRAM_ADDRESS, () => false);
        let inFlight = 0;
        let peak = 0;
        const send = async (m: UploadTransaction) => {
            peak = Math.max(peak, ++inFlight);
            await new Promise((r) => setTimeout(r, 1));
            inFlight--;
            return net.send(m);
        };
        await publish({ send, read: net.read }, "t", data, { authority, concurrency: 3 });
        expect(peak).to.equal(3);
    });

    it("txv1 needs ~4x fewer transactions than legacy", async () => {
        const data = new Uint8Array(1_000_000);
        const legacy = (await planUpload(data, { authority, version: "legacy" })).writes.length;
        const v1 = (await planUpload(data, { authority })).writes.length;
        expect(legacy / v1).to.be.greaterThan(3.5);
    });

    it("finds the missing chunks", async () => {
        const data = new Uint8Array(randomBytes(9_000));
        for (const [, program] of variants) {
            const plan = await planUpload(data, { authority, program, version: 0 });
            const header = program ? 0 : 32;
            const account = new Uint8Array(header + data.length);
            expect(plan.missing(account).length).to.equal(plan.writes.length);
            account.set(data, header);
            expect(plan.missing(account)).to.deep.equal([]);
            account[header + 5_000] ^= 1;
            expect(plan.missing(account).length).to.equal(1);
            expect(() => plan.missing(account.subarray(1))).to.throw(UploadError);
        }
    });

    it("builds sigmabuffer in the browser byte-identical to sbpf", () => {
        for (let i = 0; i < 3; i++) {
            const key = randomAddress();
            const built = execFileSync("node", ["scripts/sigma-build.mjs", key], { encoding: "utf8" }).trim();
            const expected = readFileSync(built);
            unlinkSync(built);
            expect(Buffer.from(getSigmaBufferProgram(key)).equals(expected)).to.equal(true);
        }
        expect(() => getSigmaBufferProgram(getAddressDecoder().decode(new Uint8Array(32)))).to.throw(/zero key/);
    });

    it("reads the authority back out of a deployed sigmabuffer, and nothing else", () => {
        const programData = (elf: Uint8Array, pad = 0) => {
            const out = new Uint8Array(45 + elf.length + pad);
            out.set(elf, 45);
            return out;
        };
        for (let i = 0; i < 5; i++) {
            const key = randomAddress();
            const elf = getSigmaBufferProgram(key);
            expect(getSigmaBufferAuthority(programData(elf))).to.equal(key);
            // ProgramData can be longer than the program: trailing zeroes are fine.
            const padded = programData(elf, 16);
            expect(getSigmaBufferAuthority(padded)).to.equal(key);
            padded[45 + elf.length + 3] = 1;
            expect(getSigmaBufferAuthority(padded)).to.equal(null);
            // Any byte outside the key changed: not sigmabuffer.
            for (let at = 0; at < elf.length; at += 37) {
                const bent = elf.slice();
                bent[at] ^= 1;
                const got = getSigmaBufferAuthority(programData(bent));
                if (got !== null) expect(got).to.not.equal(key); // a key byte flipped: a different, valid authority
            }
            expect(getSigmaBufferAuthority(programData(elf.subarray(0, elf.length - 1)))).to.equal(null);
        }
        expect(getSigmaBufferAuthority(programData(readFileSync("deploy/nanobuffer.so")))).to.equal(null);
    });

    it("plans a sigmabuffer deployment as one legacy transaction only the deployer signs", async () => {
        const deployer = await generateKeyPairSigner();
        const writer = randomAddress();
        const heir = randomAddress();
        const LOADER = "BPFLoaderUpgradeab1e11111111111111111111111";
        const cases: { authority: Address; immutable?: boolean; upgradeAuthority?: Address; extra: number }[] = [
            { authority: deployer.address, extra: 0 },
            { authority: writer, extra: 0 },
            { authority: writer, immutable: true, extra: 1 },
            { authority: writer, upgradeAuthority: heir, extra: 1 },
            { authority: writer, upgradeAuthority: deployer.address, extra: 0 }, // already the deployer: nothing to hand over
        ];
        for (const { extra, ...input } of cases) {
            const d = await getSigmaBufferDeployment({ ...input, deployer });
            expect(d.instructions.length).to.equal(6 + extra);
            const message = new TransactionMessage({ payerKey: new PublicKey(deployer.address), instructions: d.instructions, recentBlockhash: blockhash });
            expect(new VersionedTransaction(message.compileToLegacyMessage()).serialize().length).to.be.at.most(1232);
            const signers = new Set(d.instructions.flatMap((ix) => (ix.accounts ?? []).filter((a) => a.role >= 2).map((a) => a.address)));
            expect([...signers]).to.deep.equal([deployer.address]);
            const creates = d.instructions.filter((ix) => ix.programAddress === SYSTEM);
            expect(creates[1]!.accounts![1]!.address).to.equal(d.programAddress);
            if (extra) {
                const last = d.instructions.at(-1)!;
                expect(last.programAddress).to.equal(LOADER);
                expect(last.accounts!.map((a) => a.address)).to.deep.equal(input.upgradeAuthority ? [d.programDataAddress, deployer.address, heir] : [d.programDataAddress, deployer.address]);
            }
        }
        expect(SIGMABUFFER_DEPOSIT).to.equal(BigInt((36 + 128 + 45 + 456 + 128) * 6_960));
        await expect(getSigmaBufferDeployment({ authority: writer, deployer, immutable: true, upgradeAuthority: heir })).rejects.toThrow(/not both/);
    });
});
