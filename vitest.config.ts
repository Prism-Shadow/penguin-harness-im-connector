import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { configDefaults, defineConfig } from "vitest/config";

const pkgRoot = path.dirname(fileURLToPath(import.meta.url));

function resolveHostDir(): string | null {
  const candidates = [
    process.env.PENGUIN_HOST_DIR,
    path.resolve(pkgRoot, "../penguin-world-plugin-host"),
    path.resolve(pkgRoot, "../penguin-harness"),
  ].filter((v): v is string => Boolean(v));
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, "packages/server/src/plugin/index.ts"))) {
      return dir;
    }
  }
  return null;
}

const hostDir = resolveHostDir();
const alias: Record<string, string> = {};
if (hostDir) {
  alias["@prismshadow/penguin-server/plugin"] = path.join(hostDir, "packages/server/src/plugin/index.ts");
  alias["@prismshadow/penguin-server/api"] = path.join(hostDir, "packages/server/src/api/types.ts");
  alias["@prismshadow/penguin-core/plugin"] = path.join(hostDir, "packages/core/src/plugin/index.ts");
  alias["@prismshadow/penguin-core"] = path.join(hostDir, "packages/core/src/index.ts");
}

export default defineConfig({
  resolve: { alias },
  test: {
    environment: "node",
    exclude: [...configDefaults.exclude, "legacy-preview/**", "test/web/**"],
    testTimeout: process.platform === "win32" ? 30_000 : 10_000,
    hookTimeout: process.platform === "win32" ? 30_000 : 10_000,
    retry: process.platform === "win32" ? 1 : 0,
  },
});
