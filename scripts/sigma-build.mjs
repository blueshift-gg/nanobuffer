#!/usr/bin/env node
// Build sigmabuffer with your authority baked in.
//
//   node scripts/sigma-build.mjs <PUBKEY | keypair.json>
//
// Writes deploy/sigmabuffer-<PUBKEY>.so. The committed
// src/sigmabuffer/authority.s (the zero key, which nobody can sign for)
// is left untouched, so a plain `sbpf build` can never produce a live program.
import { execFileSync } from "node:child_process";
import { createPrivateKey, createPublicKey } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { address, getAddressDecoder, getAddressEncoder } from "@solana/addresses";

const arg = process.argv[2];
if (!arg) {
    console.error("usage: node scripts/sigma-build.mjs <PUBKEY | keypair.json>");
    process.exit(1);
}
/** Public key of a CLI keypair file, checked against its secret half. */
function keypairAddress(path) {
    const bytes = Uint8Array.from(JSON.parse(readFileSync(path, "utf8")));
    if (bytes.length !== 64) throw new Error(`${path}: expected a 64-byte keypair`);
    const pkcs8 = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), bytes.subarray(0, 32)]);
    const derived = Buffer.from(createPublicKey(createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" })).export({ format: "jwk" }).x, "base64url");
    if (!derived.equals(bytes.subarray(32, 64))) throw new Error(`${path}: public key does not match the secret key`);
    return getAddressDecoder().decode(bytes.subarray(32, 64));
}

const authority = arg.endsWith(".json") ? keypairAddress(arg) : address(arg);
const key = getAddressEncoder().encode(authority);
if (key.every((b) => b === 0)) throw new Error("refusing to build with the zero key: nobody could ever sign");

/** `authority.s` for a key: four little-endian u64 words. */
export function authoritySource(bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, 32);
    return [0, 1, 2, 3]
        .map((i) => `.equ AUTHORITY_${i}, 0x${view.getBigUint64(i * 8, true).toString(16).padStart(16, "0")}\n`)
        .join("");
}

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const work = mkdtempSync(join(tmpdir(), "sigmabuffer-"));
try {
    copyFileSync(join(root, "src/sigmabuffer/sigmabuffer.s"), join(work, "sigmabuffer.s"));
    writeFileSync(join(work, "authority.s"), `# Authority ${authority}\n${authoritySource(key)}`);
    execFileSync("sbpf", ["build", "-i", join(work, "sigmabuffer.s"), "-d", work], { stdio: ["ignore", "ignore", "inherit"] });
    mkdirSync(join(root, "deploy"), { recursive: true });
    const out = join(root, "deploy", `sigmabuffer-${authority}.so`);
    renameSync(join(work, "sigmabuffer.so"), out);
    console.log(out);
} finally {
    rmSync(work, { recursive: true, force: true });
}
