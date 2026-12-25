// Every line of every ts/rust code sample in the docs must be a line of a
// compiled example, so a sample can't rot. Usage: node scripts/check-docs.mjs [files...]
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const squash = (s) => s.replace(/\s+/g, "");
const sources = ["examples/ts", "examples/rust/nanobuffer/src", "examples/rust/sigmabuffer/src", "examples/rust/sdk-tests/src"]
    .flatMap((dir) => readdirSync(join(root, dir)).map((file) => readFileSync(join(root, dir, file), "utf8")));
const corpus = squash(sources.join("\n"));

const files = process.argv.length > 2 ? process.argv.slice(2) : ["Readme.md", "sdk/ts/nanobuffer/README.md", "sdk/ts/sigmabuffer/README.md", "sdk/rust/nanobuffer/README.md", "sdk/rust/sigmabuffer/README.md"].map((f) => join(root, f));
let bad = 0;
for (const file of files) {
    const text = readFileSync(file, "utf8");
    const blocks = [...text.matchAll(/```(?:ts|rust)\n([\s\S]*?)```/g), ...text.matchAll(/<Code lang="(?:ts|rust)">\{`([\s\S]*?)`\}<\/Code>/g)];
    for (const [, block] of blocks)
        for (const line of block.split("\n")) {
            const code = squash(line.replace(/\/\/.*$/, ""));
            if (code && !corpus.includes(code)) console.error(`${file}: not in any example: ${line.trim()}`), bad++;
        }
    console.log(`${file}: ${blocks.length} samples`);
}
process.exit(bad ? 1 : 0);
