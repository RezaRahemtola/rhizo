import { build } from "esbuild";
import { copyFileSync, rmSync } from "node:fs";

rmSync("dist", { recursive: true, force: true });

await build({
  entryPoints: { index: "src/index.ts", tee: "src/tee/boot.ts" },
  outdir: "dist",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node26",
  sourcemap: true,
  // Native addon; installed separately in the runtime image.
  external: ["better-sqlite3"],
  // CJS dependencies bundled into ESM call require() for node builtins.
  banner: {
    js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);",
  },
  logLevel: "info",
});

// src/db/index.ts reads ./schema.sql relative to the running module.
copyFileSync("src/db/schema.sql", "dist/schema.sql");
