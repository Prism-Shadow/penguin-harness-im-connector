import { createHash } from "node:crypto";
import { createConnection, createServer } from "node:net";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Hold the account before initializing an agent token or starting a gateway.
// A second launch can only bring the existing panel forward. No application
// data, credentials, or arguments are accepted over this local endpoint.
export async function singleAccount(appId, focus) {
  const hash = createHash("sha256").update("penguin-qq-preview/" + appId).digest("hex").slice(0, 32);
  const name = "penguin-qq-" + hash;
  const endpoint = process.platform === "win32" ? "\\\\.\\pipe\\" + name : join(tmpdir(), name + ".sock");
  const server = createServer(peer => {
    peer.on("error", () => {});
    peer.end("active", () => peer.destroy());
    focus();
  });
  try {
    server.listen({ path: endpoint, exclusive: true });
    await once(server, "listening");
  } catch (reason) {
    if (reason.code !== "EADDRINUSE") throw reason;
    const peer = createConnection(endpoint);
    peer.setTimeout(1500, () => peer.destroy(Error("instance_timeout")));
    try {
      const [reply] = await once(peer, "data");
      if (reply.toString() !== "active") throw Error("instance_busy");
      return;
    } finally { peer.destroy() }
  }
  return () => new Promise(resolve => server.close(resolve));
}
