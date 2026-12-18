// A dedicated account process boots only the packaged Receiver and the two
// transport slots in its manifest. It holds no QQ key or desktop sign-in.
// No test fixture, temporary plugin copy, or bundled development Receiver.
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { inspect } from "../scripts/doctor.mjs";
import { freePort, load } from "./penguin.mjs";

const json = async path => JSON.parse(await readFile(path, "utf8"));

export async function host(joint, portable, config, run) {
  const root = join(joint, "penguin");
  const api = join(root, "packages/server/src/ifaces.json");
  inspect(portable, api);
  const release = await json(join(portable, "connector.json"));
  if (release.protocol !== 1 || !isDeepStrictEqual(release.build, await json(join(joint, "connector.json"))))
    throw Error("build_mismatch");
  // The packaged entry snapshots its environment on first import. Only one
  // account is ever loaded in this process, including after a catalog change.
  const port = await freePort(), token = randomBytes(32).toString("hex");
  Object.assign(process.env, {
    WORLD_PORT: String(port), WORLD_TOKEN: token, PENGUIN_WORLD_QQ: JSON.stringify(config),
  });
  const [{ bootModules, moduleDefOf }, { readPluginTable }, { HotResources },
    { QQTransportProvider }, { FeishuSdkProvider }, { default: plugin }, platform] = await Promise.all([
    load(root, "packages/core/dist/kernel/index.js"),
    load(root, "packages/core/dist/index.js"),
    load(root, "packages/hmr/dist/index.js"),
    load(root, "library/messaging/dist/qq-connector.js"),
    load(root, "library/messaging/dist/feishu-connector.js"),
    load(portable, "dist/index.js"),
    json(api),
  ]);
  const table = readPluginTable(portable);
  const manifests = { ...platform.modules, ...table.manifests };
  const ifaces = {
    ifaces: { ...platform.ifaces, ...table.ifaces.ifaces },
    types: { ...platform.types, ...table.ifaces.types },
  };
  const published = { ifaces: { PluginLibraryModule: {
    library: platform.ifaces["@prismshadow/penguin-server#PluginLibrary"],
  } }, values: {} };
  const resources = new HotResources();
  let tree;
  try {
    tree = await bootModules({
      manifest: { name: "QQPreview", requires: {}, provides: {}, contributes: {},
        children: ["QQTransportProvider", "FeishuSdkProvider", "WorldReceiver"] },
      create: () => ({ api: {} }),
      children: [QQTransportProvider, FeishuSdkProvider, plugin.modules[0]]
        .map(c => moduleDefOf(c, { manifests })),
    }, { resources, ifaces, published });
    const { receiver } = tree.api("WorldReceiver", "WorldReceiver");
    if (!receiver.accepts(config.appId)) throw Error("receiver_disabled");
    const pending = async params => {
      const res = await fetch("http://127.0.0.1:" + port + "/v1", {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(5000),
        headers: { authorization: "Bearer " + token, "content-type": "application/json" },
        body: JSON.stringify({ action: "inbox.pending", params }),
      });
      const packet = await res.json();
      if (!res.ok || packet.simulated !== false || !Array.isArray(packet.data)) throw Error("inbox_unavailable");
      return packet.data;
    };
    await run({ receiver, pending });
  } finally {
    try { tree?.dispose() } finally { resources.disposeAll() }
  }
}
