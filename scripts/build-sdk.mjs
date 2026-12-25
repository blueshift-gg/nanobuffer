// Builds the two publishable packages, each with the common code bundled in,
// so neither depends on the other:
//   sdk/ts/nanobuffer/dist   @blueshift-gg/nanobuffer
//   sdk/ts/sigmabuffer/dist  @blueshift-gg/sigmabuffer
//   node scripts/build-sdk.mjs
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const sdk = join(root, "sdk/ts");

for (const name of ["nanobuffer", "sigmabuffer"]) {
    const pkg = join(sdk, name);
    const dist = join(pkg, "dist");
    const entry = join(pkg, "index.ts");
    rmSync(dist, { recursive: true, force: true });
    await build({
        configFile: false,
        logLevel: "warn",
        build: {
            outDir: dist,
            emptyOutDir: false,
            minify: false,
            sourcemap: true,
            lib: { entry: { index: entry }, formats: ["es"] },
            rollupOptions: { external: [/^@solana\//] },
        },
    });
    // Declarations keep the source layout under dist/types: <name>/ and common/.
    const tsconfig = join(dist, "tsconfig.build.json");
    writeFileSync(
        tsconfig,
        JSON.stringify({
            extends: join(root, "tsconfig.json"),
            compilerOptions: { noEmit: false, declaration: true, emitDeclarationOnly: true, rootDir: sdk, outDir: join(dist, "types"), paths: {} },
            include: [],
            files: [entry],
        }),
    );
    execFileSync(join(root, "node_modules/.bin/tsc"), ["-p", tsconfig], { stdio: "inherit" });
    rmSync(tsconfig);
    // Node's ESM resolution (moduleResolution node16/nodenext) needs extensions on relative imports.
    for (const file of readdirSync(join(dist, "types"), { recursive: true }).filter((f) => f.endsWith(".d.ts"))) {
        const path = join(dist, "types", file);
        writeFileSync(path, readFileSync(path, "utf8").replace(/(from|import)\s*(\(?)"(\.\.?\/[^"]+?)(?<!\.js)"/g, '$1 $2"$3.js"'));
    }
    console.log(`@blueshift-gg/${name}: ${dist}`);
}
