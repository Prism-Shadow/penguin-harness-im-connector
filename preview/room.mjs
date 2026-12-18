// One scoped receiver and one managed worker. The parent owns the sole QQ
// connection. This process cannot pick a QQ destination or start a gateway.
import { randomBytes } from "node:crypto";
import { createServer } from "node:net";
import { once } from "node:events";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const send = (p) => { if (process.connected) process.send(p) };
const secret = () => randomBytes(32).toString("hex");
const load = (dir, file) => import(pathToFileURL(join(dir, file)).href);
let finish, deliver, preparing = false, stage = "init";
const waiters = new Map();
const done = new Promise((resolve) => { finish = resolve });
process.on("disconnect", () => { if (preparing) finish(); else process.exit(0) });
process.on("message", (p) => {
  if (p.type === "init" && !preparing) {
    preparing = true;
    run(p).catch((err) => {
      const code = /^[a-z_]{1,50}$/.test(err.message) ? err.message : "room_failed";
      send({ type: "error", stage, code });
    }).finally(() => { if (process.connected) process.disconnect() });
  } else if (p.type === "receipt") {
    waiters.get(p.id)?.(p.ok);
  } else if (p.type === "message" && deliver) {
    deliver(p);
  } else if (p.type === "stop") finish();
});

async function run({ joint, home, appId, name, kind, peer, senderOpenid, workspace,
  session, agentId, projectId, db, port, portable }) {
  const world = join(joint, "receiver/runtime/node_modules/world");
  const { channelKey, digest } = await load(world, "src/event.mjs");
  const { invokeHost } = await load(world, "src/hook.mjs");
  const { host } = await load(joint, "penguin/plugins/world-receiver/test/qq-host.mjs");
  const key = channelKey({ platform: "qq", bot: "qq-" + digest(["qq", appId]).slice(0, 24),
    kind, topic: null, peer });
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const owner = { WORLD_HOOK_PORT: String(probe.address().port), WORLD_HOOK_TOKEN: secret() };
  await new Promise((resolve) => probe.close(resolve));
  Object.assign(process.env, owner, { PENGUIN_HOME: home, PORT: String(port),
    WORLD_TEST_PORTABLE: portable,
    PENGUIN_WORLD_HOOK: JSON.stringify({ projectId, agentId, workspace, db }) });
  const channel = { name, kind, peer, reply: { subscription: name, consumer: "penguin" },
    controllers: [digest([key, senderOpenid])],
    ...(kind === "group" && { receive: "mention" }) };
  stage = "receiver";
  await host(world, { appId, alias: "qq1", channels: [channel] }, async ({ receiver }) => {
    let input;
    const link = await receiver.open(appId, async (observer) => {
      input = observer;
      observer.onReady();
      return { close() { input = undefined } };
    });
    const hook = (body) => invokeHost(body, owner);
    let timer, refreshing = false, last;
    async function refresh() {
      if (refreshing) return;
      refreshing = true;
      try {
        const rows = await hook({ op: "ls", status: true });
        if (rows.length !== 1 || rows[0].name !== name) throw Error("invalid_binding");
        const row = rows[0];
        const state = { type: "binding", session: row.session, version: row.version,
          counts: row.activity.counts };
        if (JSON.stringify(state) !== last) send(state);
        last = JSON.stringify(state);
      } finally { refreshing = false }
    }
    try {
      stage = "binding";
      await hook({ op: "set", name, scope: "qq1/" + name, session,
        on: kind === "group" ? "mention" : "message", back: "origin" });
      stage = "subscriptions";
      deliver = ({ id, event }) => {
        if (!input?.owns(event)) return;
        input.onOwned(event, async (text) => {
          if (!process.connected) throw Error("gateway_gone");
          await new Promise((resolve, reject) => {
            const timeout = setTimeout(() => ack(false), 15000);
            function ack(ok) {
              clearTimeout(timeout);
              waiters.delete(id);
              if (ok) resolve(); else reject(Error("send_unconfirmed"));
            }
            waiters.set(id, ack);
            send({ type: "reply", id, text });
          });
        });
      };
      await refresh();
      timer = setInterval(() => refresh().catch(() => { send({ type: "checking" }); last = null }), 2200);
      await done;
    } finally {
      clearInterval(timer);
      deliver = undefined;
      for (const ack of waiters.values()) ack(false);
      link.close();
    }
  });
}
