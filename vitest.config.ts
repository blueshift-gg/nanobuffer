import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

export default defineConfig({
    // The examples import the SDK by its package names (one SDK for now).
    resolve: {
        alias: {
            "@blueshift-gg/nanobuffer": fileURLToPath(new URL("./sdk/ts/nanobuffer/index.ts", import.meta.url)),
            "@blueshift-gg/sigmabuffer": fileURLToPath(new URL("./sdk/ts/sigmabuffer/index.ts", import.meta.url)),
        },
    },
    test: {
        include: ["tests/**/*.test.ts"],
        testTimeout: 120_000,
    },
});
