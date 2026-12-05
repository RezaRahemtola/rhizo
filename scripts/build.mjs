import { build } from "esbuild";
import { copyFileSync, rmSync } from "node:fs";

rmSync("dist", { recursive: true, force: true });

await build({
  entryPoints: { index: "src/index.ts", tee: "src/tee/boot.ts", "tee-proxy": "src/tee-proxy/index.ts" },
  outdir: "dist",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node26",
  sourcemap: true,
  // Installed separately in the runtime image: a native addon, and a package that loads
  // its wasm glue via createRequire from a path relative to itself.
  external: ["better-sqlite3", "@libertai/confidential-inference"],
  // CJS dependencies bundled into ESM call require() for node builtins.
  banner: {
    js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);",
  },
  logLevel: "info",
});

// src/db/index.ts reads ./schema.sql relative to the running module.
copyFileSync("src/db/schema.sql", "dist/schema.sql");
