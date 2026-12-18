// One account owns a single set of subscriptions, session queues and grants.
// Only the parent can access QQ. This process holds no QQ client credentials.
import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { enroll, describe } from "./catalog.mjs";
import { roles } from "./roles.mjs";
import { checkReview } from "./review.mjs";
import { host } from "./host.mjs";

const send = p => { if (process.connected) process.send(p, () => {}) };
const load = (dir, file) => import(pathToFileURL(join(dir, file)).href);
let finish, deliver, drain, manage, preparing = false, stage = "init", stopping = false;
const waiters = new Map(), readers = new Map();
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
  else if (p.type === "parts") readers.get(p.id)?.(p.parts);
  else if (p.type === "message") deliver?.(p);
  else if (p.type === "drain") drain?.();
  else if (p.type === "manage" && !stopping) manage?.(p);
  else if (p.type === "stop") stop();
});

// Called by the Receiver only when the matching World delivery is claimed.
// The worker has no API to supply a path, select a URL or read a different peer.
function parts(id) {
  if (!id || !process.connected || stopping || readers.has(id)) throw Error("media_unavailable");
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => finishRead(), 11000);
    function finishRead(value) {
      clearTimeout(timeout);
      readers.delete(id);
      if (Array.isArray(value)) resolve(value); else reject(Error("media_unavailable"));
    }
    readers.set(id, finishRead);
    send({ type: "read", id });
  });
}

function reply(id, text, review) {
  if (!process.connected || stopping) throw Error("gateway_gone");
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => ack(false), 15000);
    function ack(ok) {
      clearTimeout(timeout);
      waiters.delete(id);
      if (ok) resolve(); else reject(Error("send_unconfirmed"));
    }
    waiters.set(id, ack);
    send({ type: "reply", id, text, review });
  });
}

async function run({ joint, home, appId, channels, retired, workspace, agentId, agentEnv, projectId, db, port, portable }) {
  const world = join(joint, "receiver/runtime/node_modules/world");
  const { invokeHost } = await load(world, "src/hook.mjs");
  const owner = { WORLD_HOOK_PORT: agentEnv.WORLD_HOOK_PORT, WORLD_HOOK_TOKEN: randomBytes(32).toString("hex") };
  Object.assign(process.env, agentEnv, owner, { PENGUIN_HOME: home, PORT: String(port), PENGUIN_IM_DELEGATED: "1",
    PENGUIN_WORLD_HOOK: JSON.stringify({ projectId, agentId, workspace, db }) });
  const catalog = channels.map(({ name, kind, peer, sender }) => ({
    name, kind, peer, reply: { subscription: name, consumer: "penguin" },
    controllers: kind === "private" ? [sender] : [],
    media: { subscription: name, consumer: "penguin" },
    ...(kind === "group" && { receive: "mention", autoSession: true }),
  }));
  stage = "receiver";
  if (stopping) return;
  await host(joint, portable, { appId, alias: "qq1", channels: catalog }, async ({ receiver, pending }) => {
    let input;
    const link = await receiver.open(appId, async observer => {
      input = observer;
      observer.onReady();
      return { close() { input = undefined } };
    });
    const hook = body => invokeHost(body, owner);
    const permissions = roles(hook, channels);
    const proposed = new Map();
    async function review(id, text) {
      const rows = await hook({ op: "ls", status: true });
      const permission = (await permissions.views(rows)).dm;
      const preview = checkReview(text, rows, permission);
      const dm = rows.find(r => r.scope === "qq1/dm" && r.kind === "private");
      const version = dm?.id + "/" + dm?.version;
      const count = dm?.activity?.counts?.change_proposed ?? 0;
      if (!preview || count <= (proposed.get(version) ?? 0)) throw Error("invalid_proposal");
      proposed.set(version, count);
      return reply(id, preview.text, { ticket: preview.ticket, mode: preview.mode });
    }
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
          if (event.kind === "c2c" && text.includes("/confirm ")) return review(id, text);
          return reply(id, text);
        }, event.media?.length ? () => parts(id) : undefined);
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
            const inboxes = await Promise.all(catalog.map(c => pending(c.reply)));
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
      for (const end of readers.values()) end();
      link.close();
    }
  });
}
