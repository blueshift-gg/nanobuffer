/**
 * The upgradeable BPF loader (loader v3) instructions needed to deploy a
 * program from anywhere, a browser included.
 */
import { address, getAddressEncoder, getProgramDerivedAddress, type Address } from "@solana/addresses";
import { addEncoderSizePrefix, getBytesEncoder, getStructEncoder, getU32Encoder, getU64Encoder } from "@solana/codecs";
import { AccountRole } from "@solana/instructions";
import { instruction, meta, SYSTEM_PROGRAM_ADDRESS, type AddressOrSigner, type BufferInstruction } from "../core";

export const LOADER_V3_PROGRAM_ADDRESS = address("BPFLoaderUpgradeab1e11111111111111111111111");
export const SYSVAR_RENT_ADDRESS = address("SysvarRent111111111111111111111111111111111");
export const SYSVAR_CLOCK_ADDRESS = address("SysvarC1ock11111111111111111111111111111111");

/** UpgradeableLoaderState::Buffer header: tag + Option<authority>. */
export const LOADER_BUFFER_HEADER = 37;
/** UpgradeableLoaderState::Program: tag + programdata address. */
export const LOADER_PROGRAM_SIZE = 36;
/** UpgradeableLoaderState::ProgramData header: tag + slot + Option<authority>. */
export const LOADER_PROGRAMDATA_HEADER = 45;

const tagEncoder = getStructEncoder([["tag", getU32Encoder()]]);
const writeEncoder = getStructEncoder([
    ["tag", getU32Encoder()],
    ["offset", getU32Encoder()],
    ["bytes", addEncoderSizePrefix(getBytesEncoder(), getU64Encoder())],
]);
const deployEncoder = getStructEncoder([
    ["tag", getU32Encoder()],
    ["maxDataLen", getU64Encoder()],
]);

export async function getProgramDataAddress(program: Address): Promise<Address> {
    const [pda] = await getProgramDerivedAddress({ programAddress: LOADER_V3_PROGRAM_ADDRESS, seeds: [getAddressEncoder().encode(program)] });
    return pda;
}

export function getInitializeBufferInstruction(input: { buffer: Address; authority: Address }): BufferInstruction {
    return instruction(
        LOADER_V3_PROGRAM_ADDRESS,
        [meta(input.buffer, AccountRole.WRITABLE), meta(input.authority, AccountRole.READONLY)],
        tagEncoder.encode({ tag: 0 }),
    );
}

export function getLoaderWriteInstruction(input: { buffer: Address; authority: AddressOrSigner; offset: number; bytes: Uint8Array }): BufferInstruction {
    return instruction(
        LOADER_V3_PROGRAM_ADDRESS,
        [meta(input.buffer, AccountRole.WRITABLE), meta(input.authority, AccountRole.READONLY_SIGNER)],
        writeEncoder.encode({ tag: 1, offset: input.offset, bytes: input.bytes }),
    );
}

export function getDeployWithMaxDataLenInstruction(input: {
    payer: AddressOrSigner;
    programData: Address;
    program: Address;
    buffer: Address;
    authority: AddressOrSigner;
    maxDataLen: number;
}): BufferInstruction {
    return instruction(
        LOADER_V3_PROGRAM_ADDRESS,
        [
            meta(input.payer, AccountRole.WRITABLE_SIGNER),
            meta(input.programData, AccountRole.WRITABLE),
            meta(input.program, AccountRole.WRITABLE),
            meta(input.buffer, AccountRole.WRITABLE),
            meta(SYSVAR_RENT_ADDRESS, AccountRole.READONLY),
            meta(SYSVAR_CLOCK_ADDRESS, AccountRole.READONLY),
            meta(SYSTEM_PROGRAM_ADDRESS, AccountRole.READONLY),
            meta(input.authority, AccountRole.READONLY_SIGNER),
        ],
        deployEncoder.encode({ tag: 2, maxDataLen: BigInt(input.maxDataLen) }),
    );
}

/**
 * Close a program: its ProgramData account's lamports go to `recipient`. The
 * program can never be redeployed at the same address, and any accounts it
 * still owns can never be changed or closed again.
 */
export function getCloseProgramInstruction(input: { program: Address; programData: Address; recipient: Address; authority: AddressOrSigner }): BufferInstruction {
    return instruction(
        LOADER_V3_PROGRAM_ADDRESS,
        [
            meta(input.programData, AccountRole.WRITABLE),
            meta(input.recipient, AccountRole.WRITABLE),
            meta(input.authority, AccountRole.READONLY_SIGNER),
            meta(input.program, AccountRole.WRITABLE),
        ],
        tagEncoder.encode({ tag: 5 }),
    );
}

/** SetAuthority with no new authority: the program can never be upgraded or closed. */
/** SetAuthority on a program: hands upgrades to `newAuthority`, which needn't sign, or, without one, makes the program immutable. */
export function getSetUpgradeAuthorityInstruction(input: { programData: Address; authority: AddressOrSigner; newAuthority?: Address }): BufferInstruction {
    const accounts = [meta(input.programData, AccountRole.WRITABLE), meta(input.authority, AccountRole.READONLY_SIGNER)];
    if (input.newAuthority) accounts.push(meta(input.newAuthority, AccountRole.READONLY));
    return instruction(LOADER_V3_PROGRAM_ADDRESS, accounts, tagEncoder.encode({ tag: 4 }));
}

/** SetAuthority with no new authority: the program can never change or be closed. */
export function getMakeImmutableInstruction(input: { programData: Address; authority: AddressOrSigner }): BufferInstruction {
    return getSetUpgradeAuthorityInstruction(input);
}
