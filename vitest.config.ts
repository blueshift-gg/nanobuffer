import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

export default defineConfig({
    // The examples import the SDK by its package name.
    resolve: {
        alias: [
            { find: "@blueshift-gg/nanobuffer", replacement: fileURLToPath(new URL("./sdk/ts/nanobuffer/index.ts", import.meta.url)) },
            { find: "@blueshift-gg/sigmabuffer", replacement: fileURLToPath(new URL("./sdk/ts/sigmabuffer/index.ts", import.meta.url)) },
        ],
    },
    test: {
        include: ["tests/**/*.test.ts"],
        testTimeout: 120_000,
    },
});
