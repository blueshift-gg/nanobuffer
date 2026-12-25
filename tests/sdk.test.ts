import { describe, expect, it } from "vitest";
import { randomBytes } from "crypto";
import { execFileSync } from "child_process";
import { readFileSync, unlinkSync } from "fs";
import {
    appendTransactionMessageInstructions,
    compileTransaction,
    createTransactionMessage,
    getAddressDecoder,
    getTransactionSize as kitTransactionSize,
    getU64Decoder,
    pipe,
    setTransactionMessageConfig,
    setTransactionMessageFeePayer,
    setTransactionMessageLifetimeUsingBlockhash,
    type Address,
    type Blockhash,
    createAddressWithSeed,
} from "@solana/kit";
import { PublicKey, SystemProgram, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import {
    AUTHORITY_SIZE,
    NANOBUFFER_PROGRAM_ADDRESS,
    NANOBUFFER_COMPUTE_UNITS,
    LEGACY_TRANSACTION_SIZE_LIMIT,
    SigmaBuffer,
    getSigmaBufferDeployment,
    getSigmaBufferAuthority,
    getSigmaBufferProgram,
    LOADER_V3_PROGRAM_ADDRESS,
    getTransactionSize,
    toHex,
    NanoBuffer,
    getAssignInstruction,
    getCloseInstruction,
    getSigmaCloseInstruction,
    getSigmaWriteInstruction,
    getWriteInstruction,
    rentExemption,
    type BufferPlanner,
    type TransactionPlan,
    type TransactionVersion,
} from "../sdk/ts";

const randomAddress = (): Address => getAddressDecoder().decode(randomBytes(32));
const blockhash = randomAddress() as unknown as Blockhash;

function kitSize(payer: Address, plan: TransactionPlan, version: TransactionVersion): number {
    const message = pipe(
        createTransactionMessage({ version }),
        (m) => setTransactionMessageFeePayer(payer, m),
        (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash, lastValidBlockHeight: 0n }, m),
        (m) => (plan.config ? setTransactionMessageConfig(plan.config, m as any) : m),
        (m) => appendTransactionMessageInstructions(plan.instructions, m),
    );
    return kitTransactionSize(compileTransaction(message as any));
}

function web3Size(payer: Address, plan: TransactionPlan, version: TransactionVersion): number {
    const message = new TransactionMessage({
        payerKey: new PublicKey(payer),
        instructions: plan.instructions,
        recentBlockhash: blockhash,
        transactionConfig: plan.config,
    });
    const compiled =
        version === "legacy" ? message.compileToLegacyMessage() : version === 0 ? message.compileToV0Message() : message.compileToV1Message();
    return new VersionedTransaction(compiled).serialize().length;
}

describe("nanobuffer SDK", () => {
    const buffer = randomAddress();
    const authority = randomAddress();

    it("only attaches Kit signers to signer accounts", async () => {
        const { generateKeyPairSigner } = await import("@solana/kit");
        const bufferSigner = await generateKeyPairSigner();
        const w = getWriteInstruction({ buffer: bufferSigner, authority, offset: 0, bytes: new Uint8Array() });
        expect(w.accounts[0]).to.deep.equal({ address: bufferSigner.address, role: 1 });
        // The claiming first write doesn't need the buffer's signature either
        // (buffers can live at createWithSeed addresses).
        const plan = new NanoBuffer(new Uint8Array(10), { buffer: bufferSigner, authority }).createAccount(1n);
        expect(plan.instructions.at(-1)!.accounts[0]).to.deep.equal({ address: bufferSigner.address, role: 1 });
    });

    it("encodes instruction data with codecs", () => {
        const w = getWriteInstruction({ buffer, authority, offset: 0x030201, bytes: Uint8Array.of(9, 8) });
        expect([...w.data]).to.deep.equal([9, 8, 0x21, 2, 3, 0]); // tag = offset + 32
        expect(w.accounts.map((a) => a.address)).to.deep.equal([buffer, authority]);
        expect(getCloseInstruction({ buffer, authority }).data.length).to.equal(0);
        const newAuthority = randomAddress();
        const assign = getAssignInstruction({ buffer, authority, newAuthority });
        expect([...assign.data]).to.deep.equal([0]);
        expect(assign.accounts.map((a) => [a.address, a.role])).to.deep.equal([[buffer, 1], [authority, 3], [newAuthority, 0]]);
        expect(() => getWriteInstruction({ buffer, authority, offset: 2 ** 32 - 32, bytes: new Uint8Array() })).to.throw(RangeError);
        expect(getWriteInstruction({ buffer, authority, offset: 2 ** 32 - 33, bytes: new Uint8Array() }).data.length).to.equal(4);
    });

    const cases: Array<[TransactionVersion, number | undefined, bigint | undefined]> = [
        ["legacy", undefined, undefined],
        [0, undefined, 5_000n],
        [1, undefined, undefined],
        [1, undefined, 5_000n],
        ["legacy", 20_000, 1n], // larger future limits cross the compact-u16 3-byte boundary
        [1, 65_000, undefined],
    ];

    it("prices the claiming first write by the authority's leading zero words", () => {
        const key = (zeroWords: number) => {
            const b = new Uint8Array(randomBytes(32));
            b.fill(0, 0, 8 * zeroWords);
            return getAddressDecoder().decode(b);
        };
        expect(NANOBUFFER_COMPUTE_UNITS.claim(1_000, key(0))).to.equal(39 + 10);
        expect(NANOBUFFER_COMPUTE_UNITS.claim(1_000, key(1))).to.equal(42 + 10);
        expect(NANOBUFFER_COMPUTE_UNITS.claim(1_000, key(3))).to.equal(48 + 10);
    });

    it("targets the canonical deployment by default", () => {
        expect(NANOBUFFER_PROGRAM_ADDRESS).to.equal("Buffer3k6hFxooeC7KURTBGgbqxdMaFZfDtuiSpfmk1f");
        expect(getCloseInstruction({ buffer, authority }).programAddress).to.equal(NANOBUFFER_PROGRAM_ADDRESS);
    });

    it("encodes sigmabuffer instructions", () => {
        const programAddress = randomAddress();
        const w = getSigmaWriteInstruction({ buffer, authority, programAddress, offset: 0x030201, bytes: Uint8Array.of(9, 8) });
        expect([...w.data]).to.deep.equal([9, 8, 1, 2, 3, 0]); // tag = offset
        expect(w.programAddress).to.equal(programAddress);
        expect(w.accounts.map((a) => [a.address, a.role])).to.deep.equal([[buffer, 1], [authority, 3]]);
        expect(getSigmaCloseInstruction({ buffer, authority, programAddress }).data.length).to.equal(0); // no discriminator
        expect(() => getSigmaWriteInstruction({ buffer, authority, programAddress, offset: 2 ** 32, bytes: new Uint8Array() })).to.throw(RangeError);
        expect(getSigmaWriteInstruction({ buffer, authority, programAddress, offset: 0xffff_ffff, bytes: new Uint8Array() }).data.length).to.equal(4);
        expect(() => new SigmaBuffer(new Uint8Array(1), { buffer, authority } as any)).to.throw(/programAddress/);
        expect("assign" in new SigmaBuffer(new Uint8Array(1), { buffer, authority, programAddress })).to.equal(false);
    });

    for (const [version, maxTransactionSize, price] of cases) {
        it(`sigmabuffer: fills ${version} transactions (limit ${maxTransactionSize ?? "default"}) exactly as Kit and web3.js v3 serialize them`, () => {
            const data = new Uint8Array(randomBytes(100_000));
            const programAddress = randomAddress();
            const buf = new SigmaBuffer(data, { buffer, authority, version, maxTransactionSize, microLamportsPerComputeUnit: price, programAddress });
            expect(buf.size).to.equal(data.length);
            const plans = [buf.createAccount(1_000_000n), ...buf.writes(), buf.close()];
            for (const plan of plans) {
                expect(kitSize(authority, plan, version)).to.equal(plan.size);
                expect(web3Size(authority, plan, version)).to.equal(plan.size);
                expect(plan.size).to.be.at.most(buf.maxTransactionSize);
            }
            for (const plan of [buf.createAccount(1_000_000n), ...buf.writes().slice(0, -1)]) {
                expect(plan.size).to.be.at.least(buf.maxTransactionSize - 2);
            }
            // The first shard rides with CreateAccount as a plain Write at offset 0.
            const first = buf.createAccount(1_000_000n).instructions.at(-1)!;
            expect([...first.data.subarray(-4)]).to.deep.equal([0, 0, 0, 0]);
            expect(Buffer.concat(buf.shards.map((s) => s.bytes)).equals(Buffer.from(data))).to.equal(true);

            const account = new Uint8Array(buf.size);
            account.set(data);
            expect(buf.isComplete(account)).to.equal(true);
            expect(buf.pendingWrites(account).length).to.equal(0);
        });
    }

    for (const [version, maxTransactionSize, price] of cases) {
        it(`fills ${version} transactions (limit ${maxTransactionSize ?? "default"}, price ${price ?? "none"}) exactly as Kit and web3.js v3 serialize them`, () => {
            const data = new Uint8Array(randomBytes(200_000));
            const buf = new NanoBuffer(data, { buffer, authority, version, maxTransactionSize, microLamportsPerComputeUnit: price });
            const plans = [buf.createAccount(1_000_000n), ...buf.writes(), buf.assign(randomAddress()), buf.close()];
            for (const plan of plans) {
                expect(kitSize(authority, plan, version)).to.equal(plan.size);
                expect(web3Size(authority, plan, version)).to.equal(plan.size);
                expect(plan.size).to.be.at.most(buf.maxTransactionSize);
                if (version === 1) {
                    expect(plan.config?.computeUnitLimit).to.equal(plan.computeUnitLimit);
                    expect(plan.instructions.every((ix) => !ix.programAddress.startsWith("ComputeBudget"))).to.equal(true);
                }
            }
            // Every full shard is packed to within the compact-u16 slack.
            const full = [buf.createAccount(1_000_000n), ...buf.writes().slice(0, -1)];
            for (const plan of full) expect(plan.size).to.be.at.least(buf.maxTransactionSize - 2);

            // No Initialize: the first shard is a plain Write at offset 0 (tag 32), which claims the buffer.
            expect([...buf.createAccount(1_000_000n).instructions.at(-1)!.data.subarray(-4)]).to.deep.equal([32, 0, 0, 0]);
            const joined = Buffer.concat(buf.shards.map((s) => s.bytes));
            expect(joined.equals(Buffer.from(data))).to.equal(true);
            buf.shards.forEach((s, i) => i > 0 && expect(s.offset).to.equal(buf.shards[i - 1]!.offset + buf.shards[i - 1]!.bytes.length));
        });
    }

    it("creates buffers with createWithSeed, matching web3.js", async () => {
        const data = new Uint8Array(randomBytes(5_000));
        const programAddress = randomAddress();
        const nano = await NanoBuffer.create(data, { authority, seed: "my-proof" });
        const sigma = await SigmaBuffer.create(data, { authority, programAddress });
        for (const [buf, owner] of [[nano, NANOBUFFER_PROGRAM_ADDRESS], [sigma, programAddress]] as const) {
            const expected = await PublicKey.createWithSeed(new PublicKey(authority), buf.seed!, new PublicKey(owner));
            expect(buf.address).to.equal(expected.toBase58());
            const create = buf.createAccount(123n).instructions.find((ix) => ix.programAddress === "11111111111111111111111111111111")!;
            const reference = SystemProgram.createAccountWithSeed({
                fromPubkey: new PublicKey(authority),
                newAccountPubkey: expected,
                basePubkey: new PublicKey(authority),
                seed: buf.seed!,
                lamports: 123,
                space: buf.size,
                programId: new PublicKey(owner),
            });
            expect(Buffer.from(create.data).equals(reference.data)).to.equal(true);
            // Payer is the base, so it is listed once, and the buffer doesn't sign.
            expect(create.accounts.map((a) => [a.address, a.role])).to.deep.equal([[authority, 3], [expected.toBase58(), 1]]);
        }
        expect(nano.seed).to.equal("my-proof");
        expect(sigma.seed).to.match(/^[1-9A-HJ-NP-Za-km-z]{12}$/);
        expect((await NanoBuffer.create(data, { authority })).seed).not.to.equal((await NanoBuffer.create(data, { authority })).seed);
        // A separate payer: the authority signs as the base.
        const payer = randomAddress();
        const paid = await NanoBuffer.create(data, { authority, payer });
        const create = paid.createAccount(1n).instructions.find((ix) => ix.programAddress === "11111111111111111111111111111111")!;
        expect(create.accounts.map((a) => [a.address, a.role])).to.deep.equal([[payer, 3], [paid.address, 1], [authority, 2]]);
        expect(() => new NanoBuffer(data, { buffer: randomAddress(), authority, seed: "x".repeat(33) }).createAccount(1n)).to.throw(RangeError);
    });

    for (const [version, maxTransactionSize, price] of cases) {
        it(`seeded: fills ${version} transactions (limit ${maxTransactionSize ?? "default"}) exactly as Kit and web3.js v3 serialize them`, async () => {
            const data = new Uint8Array(randomBytes(30_000));
            const payer = randomAddress();
            for (const buf of [
                await NanoBuffer.create(data, { authority, version, maxTransactionSize, microLamportsPerComputeUnit: price }),
                await SigmaBuffer.create(data, { authority, version, maxTransactionSize, microLamportsPerComputeUnit: price, programAddress: randomAddress() }),
            ]) {
                for (const plan of [buf.createAccount(1_000_000n), ...buf.writes(), buf.close()]) {
                    expect(kitSize(authority, plan, version)).to.equal(plan.size);
                    expect(web3Size(authority, plan, version)).to.equal(plan.size);
                    expect(plan.size).to.be.at.most(buf.maxTransactionSize);
                }
                if (buf.shards.length > 1) expect(buf.createAccount(1_000_000n).size).to.be.at.least(buf.maxTransactionSize - 2);
            }
            // With a separate fee payer the authority also signs, as the base.
            const paid = await NanoBuffer.create(data, { authority, payer, version, maxTransactionSize, microLamportsPerComputeUnit: price });
            const init = paid.createAccount(1_000_000n);
            expect(kitSize(payer, init, version)).to.equal(init.size);
            expect(web3Size(payer, init, version)).to.equal(init.size);
        });
    }

    const SYSTEM = "11111111111111111111111111111111";
    const isCreate = (plan: TransactionPlan) => plan.instructions.some((ix) => ix.programAddress === SYSTEM);

    /** A fake chain holding one buffer; `drop(plan)` decides which transactions never land. */
    function chain(buf: BufferPlanner, drop: (plan: TransactionPlan) => boolean, claimBy?: Address) {
        let account: Uint8Array | null = null;
        const sent: TransactionPlan[] = [];
        const send = async (plan: TransactionPlan) => {
            sent.push(plan);
            if (drop(plan)) throw new Error("dropped");
            if (isCreate(plan)) {
                if (account) throw new Error("already exists");
                account = new Uint8Array(buf.size);
                if (claimBy) account.set(new PublicKey(claimBy).toBytes()); // nanobuffer's first write claims it
            }
            if (!account) throw new Error("no account");
            account.set(plan.shard!.bytes, buf.header + plan.shard!.offset);
        };
        const read = async () => (account ? account.slice() : null);
        return { send, read, sent, set: (a: Uint8Array | null) => (account = a) };
    }
    const planners = (data: Uint8Array) =>
        [
            [new NanoBuffer(data, { buffer, authority }), authority],
            [new SigmaBuffer(data, { buffer, authority, programAddress: randomAddress() }), undefined],
        ] as const;

    it("uploads with self-healing when most writes are dropped", async () => {
        const data = new Uint8Array(randomBytes(40_000));
        for (const [buf, claimBy] of planners(data)) {
            const net = chain(buf, (plan) => !isCreate(plan) && Math.random() < 0.6, claimBy);
            const progress: number[] = [];
            const result = await buf.upload({ send: net.send, read: net.read, rounds: 100, onProgress: (m) => progress.push(m) });
            expect(result.address).to.equal(buf.address);
            expect(toHex(result.sha256)).to.equal(toHex(await buf.expectedHash()));
            expect(result.transactions).to.equal(net.sent.length);
            expect(net.sent.length).to.be.greaterThan(buf.shards.length);
            expect(net.sent.filter(isCreate).length).to.equal(1);
            expect(progress[0]).to.equal(buf.shards.length - 1);
            expect(progress.at(-1)).to.equal(0);
            expect(buf.isComplete((await net.read())!)).to.equal(true);
        }
    });

    it("resumes an upload into an existing account without creating it again", async () => {
        const data = new Uint8Array(randomBytes(20_000));
        for (const [buf, claimBy] of planners(data)) {
            const net = chain(buf, () => false, claimBy);
            await net.send(buf.createAccount(1n));
            await net.send(buf.shardWrite(2));
            net.sent.length = 0;
            await buf.upload({ send: net.send, read: net.read });
            expect(net.sent.some(isCreate)).to.equal(false);
            expect(net.sent.length).to.equal(buf.shards.length - 2);
            expect(buf.isComplete((await net.read())!)).to.equal(true);
        }
    });

    it("reports a create that never lands, a wrong-size account and writes that never land", async () => {
        const data = new Uint8Array(randomBytes(9_000));
        const [[buf, claimBy]] = planners(data);
        const noCreate = chain(buf, isCreate, claimBy);
        await expect(buf.upload({ send: noCreate.send, read: noCreate.read })).rejects.toThrow("dropped");

        const wrongSize = chain(buf, () => false, claimBy);
        wrongSize.set(new Uint8Array(buf.size + 1));
        await expect(buf.upload({ send: wrongSize.send, read: wrongSize.read })).rejects.toThrow(/different size/);

        const noWrites = chain(buf, (plan) => !isCreate(plan), claimBy);
        await expect(buf.upload({ send: noWrites.send, read: noWrites.read, rounds: 2 })).rejects.toThrow(/still missing after 2 resends/);
        expect(noWrites.sent.length).to.equal(1 + 3 * (buf.shards.length - 1)); // create, first send, 2 resends
    });

    it("pays rent from the formula unless told otherwise, and limits concurrency", async () => {
        expect(rentExemption(0)).to.equal(890_880n); // mainnet's minimum balance for an empty account
        expect(rentExemption(1_000)).to.equal(BigInt(1_128 * 6_960));
        const data = new Uint8Array(randomBytes(9_000));
        const [[buf, claimBy]] = planners(data);
        const lamports = (plan: TransactionPlan) => getU64Decoder().decode(plan.instructions.find((ix) => ix.programAddress === SYSTEM)!.data.subarray(4, 12));
        const net = chain(buf, () => false, claimBy);
        await buf.upload({ send: net.send, read: net.read });
        expect(lamports(net.sent[0]!)).to.equal(rentExemption(buf.size));

        const custom = chain(buf, () => false, claimBy);
        let inFlight = 0;
        let peak = 0;
        const send = async (plan: TransactionPlan) => {
            peak = Math.max(peak, ++inFlight);
            await new Promise((r) => setTimeout(r, 1));
            inFlight--;
            return custom.send(plan);
        };
        await buf.upload({ send, read: custom.read, rent: (size) => BigInt(size) * 7n, concurrency: 1 });
        expect(lamports(custom.sent[0]!)).to.equal(BigInt(buf.size) * 7n);
        expect(peak).to.equal(1);
    });

    it("txv1 needs ~4x fewer transactions than legacy", () => {
        const data = new Uint8Array(1_000_000);
        const legacy = new NanoBuffer(data, { buffer, authority, version: "legacy" }).shards.length;
        const v1 = new NanoBuffer(data, { buffer, authority, version: 1 }).shards.length;
        expect(legacy / v1).to.be.greaterThan(3.5);
    });

    it("finds pending writes for self-healing", () => {
        const data = new Uint8Array(randomBytes(10_000));
        const buf = new NanoBuffer(data, { buffer, authority });
        const account = new Uint8Array(buf.size);
        expect(buf.pendingWrites(account).length).to.equal(buf.shards.length);
        account.set(data, AUTHORITY_SIZE);
        expect(buf.pendingWrites(account).length).to.equal(0);
        expect(buf.isComplete(account)).to.equal(true);
        account[AUTHORITY_SIZE + 5_000] ^= 1;
        const pending = buf.pendingWrites(account);
        expect(pending.length).to.equal(1);
        expect(pending[0]!.shard!.offset).to.be.at.most(5_000);
        expect(buf.isComplete(account)).to.equal(false);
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

    it("reads the authority back out of sigmabuffer bytecode, and nothing else", () => {
        for (let i = 0; i < 5; i++) {
            const key = randomAddress();
            const elf = getSigmaBufferProgram(key);
            expect(getSigmaBufferAuthority(elf)).to.equal(key);
            // ProgramData can be longer than the program: trailing zeroes are fine.
            const padded = new Uint8Array(elf.length + 16);
            padded.set(elf);
            expect(getSigmaBufferAuthority(padded)).to.equal(key);
            padded[elf.length + 3] = 1;
            expect(getSigmaBufferAuthority(padded)).to.equal(null);
            // Any byte outside the key changed: not sigmabuffer.
            for (let at = 0; at < elf.length; at += 37) {
                const bent = elf.slice();
                bent[at] ^= 1;
                const got = getSigmaBufferAuthority(bent);
                if (got !== null) expect(got).to.not.equal(key); // a key byte flipped: a different, valid authority
            }
            expect(getSigmaBufferAuthority(elf.subarray(0, elf.length - 1))).to.equal(null);
        }
        expect(getSigmaBufferAuthority(readFileSync("deploy/nanobuffer.so"))).to.equal(null);
    });

    it("plans a sigmabuffer deployment as one legacy transaction, writer and deployer apart", async () => {
        const { generateKeyPairSigner } = await import("@solana/kit");
        const [deployer, program, loaderBuffer] = await Promise.all([generateKeyPairSigner(), generateKeyPairSigner(), generateKeyPairSigner()]);
        const writer = randomAddress();
        const heir = randomAddress();
        const cases = [
            { authority: deployer.address, extra: 0 },
            { authority: writer, extra: 0 },
            { authority: writer, immutable: true, extra: 1 },
            { authority: writer, upgradeAuthority: heir, extra: 1 },
            { authority: writer, upgradeAuthority: deployer.address, extra: 0 }, // already the deployer: nothing to hand over
        ];
        for (const [i, { extra, ...input }] of cases.entries()) {
            // Alternate keypair addresses and (the default) addresses derived from the deployer.
            const keypairs = i % 2 === 0;
            const d = await getSigmaBufferDeployment({ ...input, deployer, ...(keypairs ? { program, loaderBuffer } : { programSeed: "my-program" }), rent: () => 1_000_000n });
            if (keypairs) expect(d.programAddress).to.equal(program.address);
            else {
                expect(d.programSeed).to.equal("my-program");
                expect(d.programAddress).to.equal(await createAddressWithSeed({ baseAddress: deployer.address, programAddress: LOADER_V3_PROGRAM_ADDRESS, seed: "my-program" }));
            }
            expect(getSigmaBufferAuthority(d.program)).to.equal(input.authority);
            expect(d.transactions.length).to.equal(1);
            const ixs = d.transactions[0]!;
            expect(ixs.length).to.equal(6 + extra);
            expect(getTransactionSize(deployer.address, ixs, "legacy")).to.be.at.most(LEGACY_TRANSACTION_SIZE_LIMIT);
            // The writer never has to sign: only the deployer does, plus any keypairs given.
            const signers = new Set(ixs.flatMap((ix) => (ix.accounts ?? []).filter((a) => a.role >= 2).map((a) => a.address)));
            expect([...signers].sort()).to.deep.equal((keypairs ? [deployer.address, program.address, loaderBuffer.address] : [deployer.address]).sort());
            if (extra) {
                const last = ixs.at(-1)!;
                expect(last.programAddress).to.equal(LOADER_V3_PROGRAM_ADDRESS);
                expect(last.accounts!.map((a) => a.address)).to.deep.equal(
                    input.upgradeAuthority ? [d.programDataAddress, deployer.address, heir] : [d.programDataAddress, deployer.address],
                );
            }
        }
        await expect(getSigmaBufferDeployment({ authority: writer, deployer, program, loaderBuffer, rent: () => 1n, immutable: true, upgradeAuthority: heir })).rejects.toThrow(/not both/);
    });

    it("verifies uploads by sha256 and finds the missing shards", async () => {
        const { createHash } = await import("crypto");
        const data = new Uint8Array(randomBytes(9_000));
        const programAddress = randomAddress();
        for (const make of [
            () => new NanoBuffer(data, { buffer, authority }),
            () => new SigmaBuffer(data, { buffer, authority, programAddress }),
        ]) {
            const planner = make();
            expect(planner.address).to.equal(buffer);
            expect(toHex(await planner.expectedHash())).to.equal(createHash("sha256").update(data).digest("hex"));
            const account = new Uint8Array(planner.size);
            account.set(data, planner.header);
            expect((await planner.verify(account)).ok).to.equal(true);
            expect(planner.missingShards(account)).to.deep.equal([]);

            // Knock out shards 1 and 3: exactly those are missing, and the hash disagrees.
            for (const i of [1, 3]) {
                const s = planner.shards[i]!;
                account.fill(0xaa, planner.header + s.offset, planner.header + s.offset + s.bytes.length);
            }
            expect(planner.missingShards(account)).to.deep.equal([1, 3]);
            expect(planner.pendingWrites(account).map((p) => p.shard!.offset)).to.deep.equal([1, 3].map((i) => planner.shards[i]!.offset));
            expect((await planner.verify(account)).ok).to.equal(false);
            expect((await planner.verify(account.subarray(0, planner.size - 1))).ok).to.equal(false);
        }
    });
});
