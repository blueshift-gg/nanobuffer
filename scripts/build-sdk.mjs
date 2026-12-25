// Builds the publishable SDK packages: sdk/ts/<name>/dist with the shared
// core bundled in, plus type declarations.
//   node scripts/build-sdk.mjs [nanobuffer|sigmabuffer ...]
import { execFileSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const names = process.argv.slice(2).length ? process.argv.slice(2) : ["nanobuffer", "sigmabuffer"];

for (const name of names) {
    const pkg = join(root, "sdk/ts", name);
    const dist = join(pkg, "dist");
    rmSync(dist, { recursive: true, force: true });
    await build({
        configFile: false,
        logLevel: "warn",
        build: {
            outDir: dist,
            emptyOutDir: false,
            minify: false,
            sourcemap: true,
            lib: { entry: join(pkg, "index.ts"), formats: ["es"], fileName: () => "index.js" },
            rollupOptions: { external: [/^@solana\//] },
        },
    });
    // Declarations for the package entry and the core it re-exports.
    const tsconfig = join(dist, "tsconfig.build.json");
    writeFileSync(
        tsconfig,
        JSON.stringify({
            extends: join(root, "tsconfig.json"),
            compilerOptions: { noEmit: false, declaration: true, emitDeclarationOnly: true, rootDir: join(root, "sdk/ts"), outDir: join(dist, "types"), paths: {} },
            include: [],
            files: [join(pkg, "index.ts")],
        }),
    );
    execFileSync(join(root, "node_modules/.bin/tsc"), ["-p", tsconfig], { stdio: "inherit" });
    rmSync(tsconfig);
    console.log(`@blueshift-gg/${name}: ${dist}`);
}
