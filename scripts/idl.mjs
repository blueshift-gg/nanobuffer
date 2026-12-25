// Writes idl/nanobuffer.json, the program's Codama IDL, published on-chain
// with the Program Metadata program (seed "idl"). Usage: node scripts/idl.mjs
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
    accountNode,
    bytesTypeNode,
    errorNode,
    instructionAccountNode,
    instructionArgumentNode,
    instructionNode,
    numberTypeNode,
    numberValueNode,
    programNode,
    publicKeyTypeNode,
    rootNode,
    sizeDiscriminatorNode,
    structFieldTypeNode,
    structTypeNode,
} from "codama";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const version = JSON.parse((await import("node:fs")).readFileSync(join(root, "sdk/ts/nanobuffer/package.json"), "utf8")).version;

const buffer = (docs) => instructionAccountNode({ name: "buffer", isWritable: true, isSigner: false, docs });
const authority = (docs) => instructionAccountNode({ name: "authority", isWritable: true, isSigner: true, docs });

const idl = rootNode(
    programNode({
        name: "nanobuffer",
        publicKey: "Buffer3k6hFxooeC7KURTBGgbqxdMaFZfDtuiSpfmk1f",
        version,
        docs: [
            "Parallel data buffers. A buffer is [authority: 32][data]. Instructions are told apart by the length of their data:",
            "empty is Close, 1 to 3 bytes is Assign, anything longer is Write. There is no Initialize: the first Write to a zeroed buffer claims it for the signer.",
        ],
        accounts: [
            accountNode({
                name: "buffer",
                docs: ["A buffer: who can change or close it, then the data. The authority is not who wrote the bytes."],
                data: structTypeNode([
                    structFieldTypeNode({ name: "authority", type: publicKeyTypeNode() }),
                    structFieldTypeNode({ name: "data", type: bytesTypeNode() }),
                ]),
            }),
        ],
        instructions: [
            instructionNode({
                name: "close",
                docs: ["Closes the buffer and sends all its lamports to the authority."],
                accounts: [buffer([]), authority(["The buffer's authority; receives the lamports."])],
                arguments: [],
                discriminators: [sizeDiscriminatorNode(0)],
            }),
            instructionNode({
                name: "assign",
                docs: ["Hands the buffer to a new authority, which needn't sign. Data is 1 to 3 bytes; the content is ignored."],
                accounts: [
                    buffer([]),
                    authority(["The buffer's current authority."]),
                    instructionAccountNode({ name: "newAuthority", isWritable: false, isSigner: false, docs: ["The new authority. The zero key is rejected."] }),
                ],
                arguments: [instructionArgumentNode({ name: "padding", type: numberTypeNode("u8"), defaultValue: numberValueNode(0), defaultValueStrategy: "omitted", docs: ["Any byte: Assign is recognised by its 1-byte data."] })],
                discriminators: [sizeDiscriminatorNode(1)],
            }),
            instructionNode({
                name: "write",
                docs: [
                    "Writes bytes into the account. The tag, after the bytes, is the absolute offset in the account and must be at least 32, past the authority.",
                    "The first Write to a zeroed buffer claims it: the signer becomes its authority. Create the account and send that Write in one transaction.",
                ],
                accounts: [buffer([]), authority(["The buffer's authority, or on a zeroed buffer, who claims it."])],
                arguments: [
                    instructionArgumentNode({ name: "bytes", type: bytesTypeNode(), docs: ["The bytes to write."] }),
                    instructionArgumentNode({ name: "tag", type: numberTypeNode("u32"), docs: ["Absolute offset in the account, at least 32."] }),
                ],
            }),
        ],
        errors: [
            errorNode({ name: "authorityNotWritableSigner", code: 1, message: "authority is not a writable signer" }),
            errorNode({ name: "wrongAuthority", code: 2, message: "signer is not the buffer authority" }),
            errorNode({ name: "missingNewAuthority", code: 3, message: "Assign: no new authority account" }),
            errorNode({ name: "outOfBounds", code: 4, message: "write is outside the buffer's data" }),
            errorNode({ name: "zeroNewAuthority", code: 5, message: "Assign: new authority is the zero key" }),
        ],
    }),
);

writeFileSync(join(root, "idl/nanobuffer.json"), JSON.stringify(idl, null, 2) + "\n");
console.log(`idl/nanobuffer.json (codama ${idl.version})`);
