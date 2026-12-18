// One account owns a single set of subscriptions, session queues and grants.
// Only the parent can access QQ. This process holds no QQ client credentials.
import { randomBytes } from "node:crypto";
import { createServer } from "node:net";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { enroll, describe } from "./catalog.mjs";
import { roles } from "./roles.mjs";

const send = p => { if (process.connected) process.send(p, () => {}) };
const load = (dir, file) => import(pathToFileURL(join(dir, file)).href);
let finish, deliver, drain, manage, preparing = false, stage = "init", stopping = false;
const waiters = new Map();
const done = new Promise(resolve => { finish = resolve });
function stop() {
  stopping = true;
  deliver = undefined;
  finish();
}
process.on("disconnect", stop);
process.on("message", p => {
  if (p.type === "init" && !preparing) {
    preparing = true;
    run(p).catch(err => {
      const code = /^[a-z_]{1,50}$/.test(err.message) ? err.message : "account_failed";
      send({ type: "error", stage, code });
    }).finally(() => { if (process.connected) process.disconnect() });
  } else if (p.type === "receipt") waiters.get(p.id)?.(p.ok);
  else if (p.type === "message") deliver?.(p);
  else if (p.type === "drain") drain?.();
  else if (p.type === "manage" && !stopping) manage?.(p);
  else if (p.type === "stop") stop();
});

function reply(id, text) {
  if (!process.connected || stopping) throw Error("gateway_gone");
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => ack(false), 15000);
    function ack(ok) {
      clearTimeout(timeout);
      waiters.delete(id);
      if (ok) resolve(); else reject(Error("send_unconfirmed"));
    }
    waiters.set(id, ack);
    send({ type: "reply", id, text });
  });
}

async function run({ joint, home, appId, channels, retired, workspace, agentId, projectId, db, port, portable }) {
  const world = join(joint, "receiver/runtime/node_modules/world");
  const { invokeHost } = await load(world, "src/hook.mjs");
  const { host } = await load(joint, "penguin/plugins/world-receiver/test/qq-host.mjs");
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const owner = { WORLD_HOOK_PORT: String(probe.address().port), WORLD_HOOK_TOKEN: randomBytes(32).toString("hex") };
  await new Promise(resolve => probe.close(resolve));
  Object.assign(process.env, owner, { PENGUIN_HOME: home, PORT: String(port),
    WORLD_TEST_PORTABLE: portable,
    PENGUIN_WORLD_HOOK: JSON.stringify({ projectId, agentId, workspace, db }) });
  const catalog = channels.map(({ name, kind, peer, sender }) => ({
    name, kind, peer, reply: { subscription: name, consumer: "penguin" },
    controllers: kind === "private" ? [sender] : [],
    ...(kind === "group" && { receive: "mention", autoSession: true }),
  }));
  stage = "receiver";
  if (stopping) return;
  await host(world, { appId, alias: "qq1", channels: catalog }, async ({ receiver, call }) => {
    let input;
    const link = await receiver.open(appId, async observer => {
      input = observer;
      observer.onReady();
      return { close() { input = undefined } };
    });
    const hook = body => invokeHost(body, owner);
    const permissions = roles(hook, channels);
    let timer, refreshing = false, editing = false, last;
    async function refresh() {
      if (refreshing || stopping) return;
      refreshing = true;
      try {
        const rows = await hook({ op: "ls", status: true });
        const state = { type: "bindings", rows: describe(channels, rows), roles: await permissions.views(rows) };
        const serialized = JSON.stringify(state);
        if (serialized !== last) send(state);
        last = serialized;
      } finally { refreshing = false }
    }
    try {
      if (stopping) return;
      stage = "binding";
      await enroll(hook, channels, retired);
      stage = "subscriptions";
      if (stopping) return;
      deliver = ({ id, event }) => {
        if (input?.owns(event)) input.onOwned(event, text => {
          if (!id) throw Error("no_reply_to_control");
          return reply(id, text);
        });
      };
      manage = async ({ cmd, name, ticket, id }) => {
        if (editing) return send({ type: "managed", id, ok: false });
        editing = true;
        try {
          const command = await permissions.act(cmd, name, ticket);
          await refresh();
          send({ type: "managed", id, ok: true, command });
        } catch { send({ type: "managed", id, ok: false }) }
        finally { editing = false }
      };
      drain = async () => {
        deliver = undefined;
        try {
          while (!stopping) {
            const inboxes = await Promise.all(catalog.map(c => call("inbox.pending", c.reply)));
            if (inboxes.every(items => items.length === 0)) break;
            await delay(160);
          }
        } catch {} finally { send({ type: "drained" }) }
      };
      await refresh();
      timer = setInterval(() => refresh().catch(() => { send({ type: "checking" }); last = null }), 850);
      await done;
    } finally {
      clearInterval(timer);
      stop();
      for (const ack of waiters.values()) ack(false);
      link.close();
    }
  });
}
