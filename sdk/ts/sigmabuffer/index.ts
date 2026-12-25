/**
 * @blueshift-gg/sigmabuffer: your own buffer program, with one authority compiled in. Its
 * accounts hold nothing but your data. This module builds the program for
 * any authority without a toolchain and deploys it, so it works from a
 * browser. `new SigmaBuffer(program, options)` then writes to it.
 */
import { createAddressWithSeed, getAddressDecoder, getAddressEncoder, type Address, type Instruction, type TransactionSigner } from "@solana/kit";
import { BufferClient, type BufferOptions, type BufferTransaction, type Signers } from "../common/client";
import { createAccountWithSeed, rentExemption, toAddress } from "../common/program";
import {
    getDeployWithMaxDataLenInstruction,
    getInitializeBufferInstruction,
    getLoaderWriteInstruction,
    getProgramDataAddress,
    getSetComputeUnitLimitInstruction,
    getSetUpgradeAuthorityInstruction,
    LOADER_BUFFER_HEADER,
    LOADER_PROGRAM_SIZE,
    LOADER_PROGRAMDATA_HEADER,
    LOADER_V3_PROGRAM_ADDRESS,
} from "./loader";
import { SIGMABUFFER_PLACEHOLDER_WORDS, SIGMABUFFER_TEMPLATE_BASE64 } from "./template";

export { getProgramDataAddress } from "./loader";
export { BufferError, type Buffer, type BufferOptions, type BufferRpc, type BufferTransaction, type Close, type Signers, type Transport, type Write, type WriteData, type WriteOptions, type WritePlan } from "../common/client";

/** sigmabuffer's one custom program error. */
export const SIGMABUFFER_ERRORS: Readonly<Record<number, string>> = {
    1: "not the authority, or the write is outside the buffer",
};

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
function getSigmaBufferProgram(authority: Address): Uint8Array {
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
 * The authority compiled into a deployed sigmabuffer, read from its
 * ProgramData account's data; `null` if the program isn't sigmabuffer
 * (anything but the four key words differs from the template).
 */
function getSigmaBufferAuthority(programData: Uint8Array): Address | null {
    const program = programData.subarray(LOADER_PROGRAMDATA_HEADER);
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
/** A random 12-character seed: about 70 bits. */
const randomSeed = () => Array.from(globalThis.crypto.getRandomValues(new Uint8Array(12)), (b) => "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"[b % 58]).join("");

/** Lamports a deployed sigmabuffer holds: its program and ProgramData accounts. Closing the program returns the ProgramData's share. */
export const SIGMABUFFER_DEPOSIT = rentExemption(LOADER_PROGRAM_SIZE) + rentExemption(LOADER_PROGRAMDATA_HEADER + decodeBase64(SIGMABUFFER_TEMPLATE_BASE64).length);

export interface DeployInput {
    /**
     * The only key that can ever write to or close the program's buffers. It
     * is compiled in and never signs the deploy, so it can be a key kept
     * elsewhere.
     */
    authority: Address;
    /** Hand the upgrade authority to this address in the same transaction. Default: the deployer keeps it, and can close the program later to recover most of the deposit. */
    upgradeAuthority?: Address;
    /** Drop the upgrade authority, so the program can never change or be closed. */
    immutable?: boolean;
}

/** Your own sigmabuffer: `program` is your deployment. */
export class SigmaBuffer extends BufferClient {
    constructor(program: Address, options: BufferOptions) {
        super({ address: program, header: 0 }, options);
    }

    /** Deploys a sigmabuffer with `authority` compiled in, in one transaction that only the deployer signs. */
    static deploy(input: DeployInput, options: BufferOptions): Deploy {
        return new Deploy(input, options);
    }

    /** The bytecode of a sigmabuffer whose authority is `authority`. */
    static bytecode(authority: Address): Uint8Array {
        return getSigmaBufferProgram(authority);
    }

    /** The authority compiled into a deployed program's bytes, or `null` if they aren't a sigmabuffer. */
    static authority(programData: Uint8Array): Address | null {
        return getSigmaBufferAuthority(programData);
    }
}

export class Deploy {
    private planned?: Promise<{ instructions: Instruction[]; program: Address }>;

    /** @internal */
    constructor(
        private readonly input: DeployInput,
        private readonly options: BufferOptions,
    ) {}

    /**
     * The raw instructions, for your own transaction, and the program's
     * address: create the loader's buffer, write the bytecode, create the
     * program account and deploy. They fit 1232 bytes, and the deployer,
     * `signers[0]`, is the only signer and pays `SIGMABUFFER_DEPOSIT`.
     */
    instructions(signers: Signers): Promise<{ instructions: Instruction[]; program: Address }> {
        // The program's address has a random seed: plan once, so every call names the same program.
        return (this.planned ??= plan({ ...this.input, deployer: signers[0]! }).then((d) => ({ instructions: d.instructions, program: d.programAddress })));
    }

    /** The same, as one transaction. */
    async transaction(signers: Signers): Promise<{ transaction: BufferTransaction; program: Address }> {
        const { instructions, program } = await this.instructions(signers);
        // The first instruction is the plan's own compute limit; `message` sets one.
        return { transaction: new SigmaBuffer(program, this.options).message(signers[0]!, instructions.slice(1)), program };
    }

    /** Sends it, and resolves to a client for the new program once confirmed. */
    async send(signers: Signers): Promise<SigmaBuffer> {
        const { transaction, program } = await this.transaction(signers);
        const client = new SigmaBuffer(program, this.options);
        const { failure } = await client.sender(signers.slice(0, 1))([transaction]);
        if (failure) throw failure;
        return client;
    }
}

async function plan(input: DeployInput & { deployer: Address | TransactionSigner }) {
    if (input.immutable && input.upgradeAuthority) throw new Error("pass upgradeAuthority or immutable, not both");
    const { deployer } = input;
    const elf = getSigmaBufferProgram(input.authority);
    const owner = LOADER_V3_PROGRAM_ADDRESS;
    const create = async (space: number) => {
        const seed = randomSeed();
        const address = await createAddressWithSeed({ baseAddress: toAddress(deployer), programAddress: owner, seed });
        return { address, ix: createAccountWithSeed({ payer: deployer, newAccount: address, seed, lamports: rentExemption(space), space, owner }) };
    };
    const loaderBuffer = await create(LOADER_BUFFER_HEADER + elf.length);
    const program = await create(LOADER_PROGRAM_SIZE);
    const programData = await getProgramDataAddress(program.address);
    const buffer = loaderBuffer.address;

    const instructions: Instruction[] = [
        getSetComputeUnitLimitInstruction(DEPLOY_COMPUTE_UNITS),
        loaderBuffer.ix,
        getInitializeBufferInstruction({ buffer, authority: toAddress(deployer) }),
        getLoaderWriteInstruction({ buffer, authority: deployer, offset: 0, bytes: elf }),
        program.ix,
        getDeployWithMaxDataLenInstruction({ payer: deployer, programData, program: program.address, buffer, authority: deployer, maxDataLen: elf.length }),
    ];
    if (input.immutable || (input.upgradeAuthority && input.upgradeAuthority !== toAddress(deployer)))
        instructions.push(getSetUpgradeAuthorityInstruction({ programData, authority: deployer, newAuthority: input.upgradeAuthority }));
    return { programAddress: program.address, programDataAddress: programData, instructions };
}
