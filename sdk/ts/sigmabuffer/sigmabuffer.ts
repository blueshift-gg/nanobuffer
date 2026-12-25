/**
 * sigmabuffer: the smallest buffer program. You deploy your own copy with one
 * authority baked in; accounts hold nothing but your data, and there are no
 * discriminators. Write is `[bytes][offset: u32 LE]`, Close is empty data.
 *
 * This module also builds that program for any authority (no toolchain
 * needed) and plans its deployment, so it works from a browser.
 */
import { createAddressWithSeed, getAddressDecoder, getAddressEncoder, type Address } from "@solana/addresses";
import { AccountRole } from "@solana/instructions";
import type { TransactionSigner } from "@solana/signers";
import {
    BufferPlanner,
    getBufferAddress,
    getCreateAccountInstruction,
    getCreateAccountWithSeedInstruction,
    randomSeed,
    getSetComputeUnitLimitInstruction,
    instruction,
    memcpyCost,
    meta,
    taggedEncoder,
    toAddress,
    type AddressOrSigner,
    type BufferInstruction,
    type BufferPlannerOptions,
    type Shard,
    type TransactionPlan,
} from "../core";
import {
    getDeployWithMaxDataLenInstruction,
    getInitializeBufferInstruction,
    getLoaderWriteInstruction,
    getMakeImmutableInstruction,
    getSetUpgradeAuthorityInstruction,
    getProgramDataAddress,
    LOADER_BUFFER_HEADER,
    LOADER_PROGRAM_SIZE,
    LOADER_V3_PROGRAM_ADDRESS,
} from "./loader";
import { SIGMABUFFER_PLACEHOLDER_WORDS, SIGMABUFFER_TEMPLATE_BASE64 } from "./template";

/** sigmabuffer's only error: not the authority, not a writable signer, or out of bounds. */
export const SIGMABUFFER_ERROR = 1;

/** Exact compute units consumed by each instruction on success. */
export const SIGMABUFFER_COMPUTE_UNITS = {
    write: (byteLength: number) => 30 + memcpyCost(byteLength),
    close: 28,
} as const;

export interface SigmaBufferAccounts {
    buffer: AddressOrSigner;
    authority: AddressOrSigner;
    /** Your sigmabuffer deployment. */
    programAddress: Address;
}

const accounts = (input: SigmaBufferAccounts) => [meta(toAddress(input.buffer), AccountRole.WRITABLE), meta(input.authority, AccountRole.WRITABLE_SIGNER)];

/** Write `[bytes][offset: u32]`: `bytes` go to `data[offset..]`. The buffer doesn't sign. */
export function getSigmaWriteInstruction(input: SigmaBufferAccounts & { offset: number; bytes: Uint8Array }): BufferInstruction {
    if (!Number.isInteger(input.offset) || input.offset < 0 || input.offset > 0xffff_ffff) {
        throw new RangeError("offset must be a u32");
    }
    return instruction(input.programAddress, accounts(input), taggedEncoder.encode({ bytes: input.bytes, tag: input.offset }));
}

/** Close: empty data. All lamports go to the authority; the runtime deletes the account. */
export function getSigmaCloseInstruction(input: SigmaBufferAccounts): BufferInstruction {
    return instruction(input.programAddress, accounts(input), new Uint8Array());
}

export interface SigmaBufferOptions extends BufferPlannerOptions {
    /** Your sigmabuffer deployment. */
    programAddress: Address;
}

/**
 * Plans an upload to your sigmabuffer: CreateAccount with the first shard as
 * a plain Write, then parallel Writes; `close` when you're done.
 */
export class SigmaBuffer extends BufferPlanner {
    constructor(data: Uint8Array, opts: SigmaBufferOptions) {
        if (!opts.programAddress) throw new Error("SigmaBuffer needs your programAddress");
        super(data, opts, opts.programAddress, 0);
    }

    /**
     * A buffer at a createWithSeed address: no buffer keypair to keep, and
     * the same `seed` finds it again. Picks a random seed unless you pass one.
     */
    static async create(data: Uint8Array, opts: Omit<SigmaBufferOptions, "buffer">): Promise<SigmaBuffer> {
        const seed = opts.seed ?? randomSeed();
        return new SigmaBuffer(data, { ...opts, seed, buffer: await getBufferAddress({ authority: opts.authority, seed, programAddress: opts.programAddress }) });
    }

    close(): TransactionPlan {
        return this.plan([getSigmaCloseInstruction(this.accounts())], SIGMABUFFER_COMPUTE_UNITS.close);
    }

    private accounts(): SigmaBufferAccounts {
        return { buffer: this.opts.buffer, authority: this.opts.authority, programAddress: this.programAddress };
    }

    protected firstWrite(shard: Shard): [BufferInstruction, number] {
        return this.write(shard);
    }

    protected write(shard: Shard): [BufferInstruction, number] {
        return [getSigmaWriteInstruction({ ...this.accounts(), ...shard }), SIGMABUFFER_COMPUTE_UNITS.write(shard.bytes.length)];
    }
}

// ---------------------------------------------------------------- program

const LDDW = 0x18;

function decodeBase64(b64: string): Uint8Array {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
}

/**
 * sigmabuffer's bytecode with `authority` baked in: the four `lddw`
 * immediates of the placeholder key are replaced by the key's little-endian
 * u64 words. Byte-identical to `sbpf build` with that key (tested).
 */
export function getSigmaBufferProgram(authority: Address): Uint8Array {
    const key = getAddressEncoder().encode(authority);
    if (key.every((b) => b === 0)) throw new Error("the zero key can't sign: nobody could ever use this program");
    const elf = decodeBase64(SIGMABUFFER_TEMPLATE_BASE64);
    const view = new DataView(elf.buffer);
    const keyView = new DataView(key.buffer, key.byteOffset, 32);
    let patched = 0;
    for (let at = 0; at + 16 <= elf.length; at += 8) {
        if (elf[at] !== LDDW) continue;
        const imm = BigInt(view.getUint32(at + 4, true)) | (BigInt(view.getUint32(at + 12, true)) << 32n);
        const word = SIGMABUFFER_PLACEHOLDER_WORDS.indexOf(imm as (typeof SIGMABUFFER_PLACEHOLDER_WORDS)[number]);
        if (word < 0) continue;
        const value = keyView.getBigUint64(word * 8, true);
        view.setUint32(at + 4, Number(value & 0xffff_ffffn), true);
        view.setUint32(at + 12, Number(value >> 32n), true);
        patched |= 1 << word;
        at += 8;
    }
    if (patched !== 0b1111) throw new Error("sigmabuffer template is missing its placeholder authority");
    return elf;
}

/** Where the template's placeholder words sit: byte offset of each lddw's low and high immediate halves. */
function placeholderSlots(): { word: number; lo: number; hi: number }[] {
    const elf = decodeBase64(SIGMABUFFER_TEMPLATE_BASE64);
    const view = new DataView(elf.buffer);
    const slots: { word: number; lo: number; hi: number }[] = [];
    for (let at = 0; at + 16 <= elf.length; at += 8) {
        if (elf[at] !== LDDW) continue;
        const imm = BigInt(view.getUint32(at + 4, true)) | (BigInt(view.getUint32(at + 12, true)) << 32n);
        const word = SIGMABUFFER_PLACEHOLDER_WORDS.indexOf(imm as (typeof SIGMABUFFER_PLACEHOLDER_WORDS)[number]);
        if (word < 0) continue;
        slots.push({ word, lo: at + 4, hi: at + 12 });
        at += 8;
    }
    return slots;
}

/**
 * The authority baked into sigmabuffer bytecode, such as a deployed program's
 * ProgramData after its 45-byte header; `null` if the bytes aren't sigmabuffer
 * (anything but the four key words differs from the template).
 */
export function getSigmaBufferAuthority(program: Uint8Array): Address | null {
    const template = decodeBase64(SIGMABUFFER_TEMPLATE_BASE64);
    if (program.length < template.length || program.subarray(template.length).some((b) => b !== 0)) return null;
    const slots = placeholderSlots();
    const key = new Uint8Array(32);
    const keyView = new DataView(key.buffer);
    const view = new DataView(program.buffer, program.byteOffset, program.length);
    const skip = new Set<number>();
    for (const { word, lo, hi } of slots) {
        keyView.setUint32(word * 8, view.getUint32(lo, true), true);
        keyView.setUint32(word * 8 + 4, view.getUint32(hi, true), true);
        for (let i = 0; i < 4; i++) skip.add(lo + i).add(hi + i);
    }
    for (let i = 0; i < template.length; i++) if (!skip.has(i) && program[i] !== template[i]) return null;
    const authority = getAddressDecoder().decode(key);
    // Rebuilding from the key must give the same bytes (all four words, each placed once).
    const rebuilt = getSigmaBufferProgram(authority);
    for (let i = 0; i < rebuilt.length; i++) if (rebuilt[i] !== program[i]) return null;
    return authority;
}

/** Compute for the whole deploy, which measures about 7,700 CU on a local validator. */
const DEPLOY_COMPUTE_UNITS = 20_000;

export interface SigmaBufferDeployment {
    programAddress: Address;
    programDataAddress: Address;
    /** The program's bytecode, `authority` baked in. */
    program: Uint8Array;
    /** Send in order; each is one transaction. The deploy is a single transaction, so this holds one. */
    transactions: BufferInstruction[][];
    /** The seed the program's address was derived with from `deployer`, unless a `program` keypair was given. */
    programSeed?: string;
}

/**
 * Plans deploying your own sigmabuffer with the upgradeable loader, in one
 * transaction (it fits a legacy one): create the loader buffer, initialize it,
 * write the bytecode, create the program account and deploy, then optionally
 * hand the upgrade authority to another address or drop it so the program can
 * never change. Left upgradeable, it can be closed later to recover its deposit.
 *
 * One transaction means nothing depends on an earlier one landing, so a wallet
 * can simulate it before signing. By default the program and the loader's
 * buffer live at addresses derived from `deployer`, so `deployer` is the only
 * signer; pass `program` and `loaderBuffer` keypairs to use their addresses. `authority`, the only address that can ever
 * write to the program's buffers, is baked in and never signs: it can be a key
 * kept elsewhere, like a server's. `deployer` signs the deploy and keeps the
 * upgrade authority unless `upgradeAuthority` or `immutable` says otherwise.
 * `rent(space)` returns the rent-exempt minimum for `space` bytes.
 */
export async function getSigmaBufferDeployment(input: {
    /** The program's only writer, baked into its bytecode. Doesn't sign the deploy. */
    authority: Address;
    /** Signs the deploy and becomes the upgrade authority. Pays too, unless `payer` is given. */
    deployer: TransactionSigner;
    payer?: TransactionSigner;
    /**
     * A fresh keypair whose address becomes the program's. Default: the program
     * lives at an address derived from `deployer` and `programSeed`, so the
     * deployer is the transaction's only signer (wallets handle that best).
     */
    program?: TransactionSigner;
    /** Seed for the program's address when no `program` keypair is given. Default: random. */
    programSeed?: string;
    /** A fresh keypair for the loader's temporary buffer. Default: an address derived from `deployer` and a random seed. */
    loaderBuffer?: TransactionSigner;
    rent: (space: number) => Promise<bigint> | bigint;
    /** Hand the upgrade authority to this address in the same transaction (it needn't sign). Default: `deployer` keeps it. */
    upgradeAuthority?: Address;
    /** Drop the upgrade authority in the same transaction, so the program can never change or be closed. Default false. */
    immutable?: boolean;
}): Promise<SigmaBufferDeployment> {
    if (input.immutable && input.upgradeAuthority) throw new Error("pass upgradeAuthority or immutable, not both");
    const payer = input.payer ?? input.deployer;
    const deployer = input.deployer;
    const elf = getSigmaBufferProgram(input.authority);
    const bufferSpace = LOADER_BUFFER_HEADER + elf.length;

    // A loader-owned account at a fresh keypair's address, or at one derived from the deployer.
    const create = async (keypair: TransactionSigner | undefined, seed: string, space: number) => {
        const lamports = await input.rent(space);
        const owner = LOADER_V3_PROGRAM_ADDRESS;
        if (keypair) return { address: keypair.address, ix: getCreateAccountInstruction({ payer, newAccount: keypair, lamports, space, owner }) };
        const address = await createAddressWithSeed({ baseAddress: deployer.address, programAddress: owner, seed });
        return { address, ix: getCreateAccountWithSeedInstruction({ payer, newAccount: address, base: deployer, seed, lamports, space, owner }) };
    };
    const programSeed = input.program ? undefined : (input.programSeed ?? randomSeed());
    const loaderBuffer = await create(input.loaderBuffer, randomSeed(), bufferSpace);
    const program = await create(input.program, programSeed ?? "", LOADER_PROGRAM_SIZE);
    const programDataAddress = await getProgramDataAddress(program.address);
    const buffer = loaderBuffer.address;

    const instructions: BufferInstruction[] = [
        getSetComputeUnitLimitInstruction(DEPLOY_COMPUTE_UNITS),
        loaderBuffer.ix,
        getInitializeBufferInstruction({ buffer, authority: deployer.address }),
        getLoaderWriteInstruction({ buffer, authority: deployer, offset: 0, bytes: elf }),
        program.ix,
        getDeployWithMaxDataLenInstruction({ payer, programData: programDataAddress, program: program.address, buffer, authority: deployer, maxDataLen: elf.length }),
    ];
    if (input.immutable) instructions.push(getMakeImmutableInstruction({ programData: programDataAddress, authority: deployer }));
    else if (input.upgradeAuthority && input.upgradeAuthority !== deployer.address)
        instructions.push(getSetUpgradeAuthorityInstruction({ programData: programDataAddress, authority: deployer, newAuthority: input.upgradeAuthority }));
    const transactions = [instructions];
    return { programAddress: program.address, programDataAddress, program: elf, transactions, programSeed };
}
