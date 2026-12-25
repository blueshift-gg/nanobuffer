/**
 * sigmabuffer: the smallest buffer program. You deploy your own copy with one
 * authority baked in; accounts hold nothing but your data, and there are no
 * discriminators. Write is `[bytes][offset: u32 LE]`, Close is empty data.
 *
 * This module also builds that program for any authority (no toolchain
 * needed) and plans its deployment, so it works from a browser.
 */
import { getAddressEncoder, type Address } from "@solana/addresses";
import { AccountRole } from "@solana/instructions";
import type { TransactionSigner } from "@solana/signers";
import {
    BufferPlanner,
    getBufferAddress,
    getCreateAccountInstruction,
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

/** Compute for the whole deploy, which measures about 7,700 CU on a local validator. */
const DEPLOY_COMPUTE_UNITS = 20_000;

export interface SigmaBufferDeployment {
    programAddress: Address;
    programDataAddress: Address;
    /** The program's bytecode, `authority` baked in. */
    program: Uint8Array;
    /** Send in order; each is one transaction. The deploy is a single transaction, so this holds one. */
    transactions: BufferInstruction[][];
}

/**
 * Plans deploying your own sigmabuffer with the upgradeable loader, in one
 * transaction (it fits a legacy one): create the loader buffer, initialize it,
 * write the bytecode, create the program account and deploy, and optionally
 * drop the upgrade authority so it can never change. Left upgradeable, you can
 * close it later and recover its deposit.
 *
 * One transaction means nothing depends on an earlier one landing, so a wallet
 * can simulate it before signing. `authority` is baked in as the buffer
 * authority, and is also the upgrade authority. `rent(space)` returns the
 * rent-exempt minimum for `space` bytes.
 */
export async function getSigmaBufferDeployment(input: {
    authority: TransactionSigner;
    payer?: TransactionSigner;
    /** A fresh keypair: its address becomes your program's address. */
    program: TransactionSigner;
    /** A fresh keypair for the loader's temporary buffer. */
    loaderBuffer: TransactionSigner;
    rent: (space: number) => Promise<bigint> | bigint;
    /** Drop the upgrade authority in the same transaction, so the program can never change or be closed. Default false. */
    immutable?: boolean;
}): Promise<SigmaBufferDeployment> {
    const payer = input.payer ?? input.authority;
    const elf = getSigmaBufferProgram(input.authority.address);
    const programDataAddress = await getProgramDataAddress(input.program.address);
    const bufferSpace = LOADER_BUFFER_HEADER + elf.length;
    const buffer = input.loaderBuffer.address;

    const instructions: BufferInstruction[] = [
        getSetComputeUnitLimitInstruction(DEPLOY_COMPUTE_UNITS),
        getCreateAccountInstruction({ payer, newAccount: input.loaderBuffer, lamports: await input.rent(bufferSpace), space: bufferSpace, owner: LOADER_V3_PROGRAM_ADDRESS }),
        getInitializeBufferInstruction({ buffer, authority: input.authority.address }),
        getLoaderWriteInstruction({ buffer, authority: input.authority, offset: 0, bytes: elf }),
        getCreateAccountInstruction({ payer, newAccount: input.program, lamports: await input.rent(LOADER_PROGRAM_SIZE), space: LOADER_PROGRAM_SIZE, owner: LOADER_V3_PROGRAM_ADDRESS }),
        getDeployWithMaxDataLenInstruction({ payer, programData: programDataAddress, program: input.program.address, buffer, authority: input.authority, maxDataLen: elf.length }),
    ];
    if (input.immutable) instructions.push(getMakeImmutableInstruction({ programData: programDataAddress, authority: input.authority }));
    const transactions = [instructions];
    return { programAddress: input.program.address, programDataAddress, program: elf, transactions };
}
