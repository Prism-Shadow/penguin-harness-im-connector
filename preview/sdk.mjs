// Source and distribution share this list of entry points. A packaged
// desktop substitutes static imports for the development loader below.
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const packages = "penguin/packages/";
const messaging = "penguin/library/messaging/";
const world = "receiver/runtime/node_modules/world/src/";
export const modules = {
  session: [
    ["smol-toml", "parse", "stringify"],
    [packages + "desktop/src/desktop-session.ts", "planSignIn"],
    [packages + "server/dist/auth-token.js", "mintApiToken"],
    [packages + "server/dist/lock.js", "liveServerLock"],
  ],
  gateway: [
    [messaging + "dist/qq-api.js", "createQQTransport"],
    [messaging + "src/qq-receiver-media.ts", "receiverMedia"],
    [world + "event.mjs", "channelKey", "digest"],
    [world + "qq-receiver.mjs", "qqPeer"],
  ],
  account: [
    [world + "hook.mjs", "invokeHost"],
    [packages + "core/dist/kernel/index.js", "bootModules", "moduleDefOf"],
    [packages + "core/dist/index.js", "readPluginTable"],
    [packages + "hmr/dist/index.js", "HotResources"],
    [messaging + "dist/qq-connector.js", "QQTransportProvider"],
    [messaging + "dist/feishu-connector.js", "FeishuSdkProvider"],
    [messaging + "dist/telegram-connector.js", "TelegramTransportProvider"],
  ],
};

export async function sdk(joint, section) {
  const entries = modules[section];
  const require = createRequire(join(joint, packages, "core/package.json"));
  if (entries.some(([path]) => path.endsWith(".ts")))
    await import(pathToFileURL(require.resolve("tsx")).href);
  const api = {};
  for (const [path, ...names] of entries) {
    const user = path === "smol-toml" ? require(path) : await import(pathToFileURL(join(joint, path)).href);
    for (const name of names) {
      if (typeof user[name] !== "function") throw Error("missing_sdk_entry");
      api[name] = user[name];
    }
  }
  return api;
}
