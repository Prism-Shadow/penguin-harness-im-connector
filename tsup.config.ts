import { defineConfig } from "tsup";

/**
 * Single-line ESM/CJS compatibility banner (keeps sourcemaps aligned).
 * Declares `require`, `__filename`, and `__dirname` for absorbed CommonJS dependencies.
 */
const ESM_CJS_BANNER = [
  'import { createRequire as __penguinCreateRequire } from "node:module";',
  'import { fileURLToPath as __penguinFileURLToPath } from "node:url";',
  'import { dirname as __penguinDirname } from "node:path";',
  "var require = __penguinCreateRequire(import.meta.url);",
  "var __filename = __penguinFileURLToPath(import.meta.url);",
  "var __dirname = __penguinDirname(__filename);",
].join(" ");

export default defineConfig({
  entry: { index: "src/index.ts" },
  format: ["esm"],
  target: "node24",
  platform: "node",
  tsconfig: "tsconfig.server.json",
  dts: false,
  clean: true,
  sourcemap: true,
  metafile: true,
  noExternal: [/^(?!node:).*/],
  external: [/^node:/],
  // Preserve `node:` protocol on Node 24+ built-ins like `node:sqlite` (which fails without `node:`).
  removeNodeProtocol: false,
  // One self-contained file matching package.json `files: ["dist/index.js", "dist/index.js.map"]`.
  splitting: false,
  banner: { js: ESM_CJS_BANNER },
});
