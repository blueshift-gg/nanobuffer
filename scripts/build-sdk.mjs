// Builds the publishable package: sdk/ts/dist with both entries (`.` and
// `./sigma`) and their type declarations.
//   node scripts/build-sdk.mjs
import { execFileSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = join(root, "sdk/ts");
const dist = join(pkg, "dist");
const entries = { index: join(pkg, "index.ts"), sigma: join(pkg, "sigma.ts") };
rmSync(dist, { recursive: true, force: true });
await build({
    configFile: false,
    logLevel: "warn",
    build: {
        outDir: dist,
        emptyOutDir: false,
        minify: false,
        sourcemap: true,
        lib: { entry: entries, formats: ["es"] },
        rollupOptions: { external: [/^@solana\//] },
    },
});
const tsconfig = join(dist, "tsconfig.build.json");
writeFileSync(
    tsconfig,
    JSON.stringify({
        extends: join(root, "tsconfig.json"),
        compilerOptions: { noEmit: false, declaration: true, emitDeclarationOnly: true, rootDir: pkg, outDir: join(dist, "types"), paths: {} },
        include: [],
        files: Object.values(entries),
    }),
);
execFileSync(join(root, "node_modules/.bin/tsc"), ["-p", tsconfig], { stdio: "inherit" });
rmSync(tsconfig);
console.log(`@blueshift-gg/nanobuffer: ${dist}`);
