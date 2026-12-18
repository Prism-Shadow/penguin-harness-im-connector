import { fork } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { admission, places } from "./admission.mjs";
import { load, safeEnv } from "./penguin.mjs";

export async function switchboard({ pg, appId, client, update = () => {} }) {
  const world = join(pg.fields.joint, "receiver/runtime/node_modules/world");
  const { qqPeer } = await load(world, "src/qq-receiver.mjs");
  const gate = admission(), rooms = new Map(), closing = new Set();
  let online = false, stopped = false;
  function snapshot() {
    return {
      online, model: pg.model, rooms: Object.entries(places).map(([name, label]) => {
        const item = rooms.get(name);
        return { ...gate.status(name), label, state: item?.state ?? "idle",
          received: item?.received ?? 0, replies: item?.replies ?? 0, version: item?.version,
          hasSession: !!item?.session, issue: item?.issue };
      }),
    };
  }
  function notify() { if (!stopped) update(snapshot()) }
  function retire(name, abnormal) {
    gate.revoke(name);
    const item = rooms.get(name);
    if (!item) return;
    rooms.delete(name);
    item.pending?.clear();
    if (abnormal) rooms.set(name, { state: "failed", issue: abnormal });
    if (item.child) {
      if (item.child.connected) item.child.send({ type: "stop" }, () => {});
      const p = (async () => {
        await Promise.race([item.closed, delay(4500, undefined, { ref: false })]);
        if (item.child.exitCode === null && item.child.signalCode === null) item.child.kill();
        await item.closed;
      })();
      closing.add(p);
      p.finally(() => closing.delete(p));
    }
    notify();
  }
  async function pair({ name, kind, openid, senderOpenid }) {
    const item = { state: "starting", received: 0, replies: 0, pending: new Map() };
    rooms.set(name, item);
    const current = () => rooms.get(name) === item && !stopped;
    notify();
    try {
      const session = await pg.create("QQ · " + places[name]);
      if (!current()) return;
      const child = item.child = fork(new URL("./room.mjs", import.meta.url), [], {
        stdio: ["ignore", "ignore", "ignore", "ipc"],
        env: { ...safeEnv(), HOME: pg.fields.home, USERPROFILE: pg.fields.home },
        execArgv: ["--import", pg.loader], windowsHide: true, cwd: pg.fields.workspace,
      });
      item.closed = once(child, "close").catch(() => {});
      const fail = (why) => { if (current()) retire(name, why) };
      child.on("error", () => fail("process"));
      child.once("exit", () => fail("stopped"));
      const timer = setTimeout(() => fail("timeout"), 35000);
      item.closed.then(() => clearTimeout(timer));
      child.on("message", async (m) => {
        if (!current()) return;
        if (m.type === "error") return fail(m.stage + "/" + m.code);
        if (m.type === "checking") item.state = "checking";
        if (m.type === "binding") {
          clearTimeout(timer);
          item.state = "ready";
          item.session = m.session;
          item.version = m.version;
          const counts = m.counts ?? {};
          if (Object.entries(counts).some(([k, n]) => n > (item.counts?.[k] ?? 0) &&
            /failed|timeout|denied|unknown|expired/.test(k))) item.issue = "turn";
          item.counts = counts;
        }
        if (m.type === "reply") {
          const turn = item.pending.get(m.id);
          item.pending.delete(m.id);
          let ok = false;
          try {
            if (turn && current()) {
              await turn.reply(client, m.text);
              ok = true;
              item.replies++;
              delete item.issue;
            }
          } catch { item.issue = "unconfirmed" }
          if (child.connected) child.send({ type: "receipt", id: m.id, ok }, () => {});
        }
        notify();
      });
      const type = kind === "group" ? "group" : "private";
      child.send({ type: "init", ...pg.fields, name, kind: type, peer: qqPeer(appId, type, openid),
        appId, session, senderOpenid, db: join(pg.fields.home, "trial-" + randomUUID() + ".db") });
    } catch { if (current()) retire(name, "session") }
  }
  function network(value) {
    online = value && !stopped;
    gate.network(online);
    for (const r of rooms.values()) r.pending?.clear();
    notify();
  }
  const handlers = {
    receivesGroup: (_, mentioned) => !stopped && mentioned === true,
    onReady: () => network(true),
    onError: () => network(false),
    onPermission(change) {
      if (change?.removed !== true) return;
      const name = gate.lookup(change);
      if (name) retire(name, "removed");
    },
    onMessage(e) {
      const turn = gate.accept(e);
      if (!turn) return;
      if (turn.type === "pair") return void pair(turn);
      const item = rooms.get(turn.name);
      if (item?.state !== "ready" || !item.child.connected) return;
      const id = randomUUID();
      item.pending.set(id, turn);
      setTimeout(() => item.pending.delete(id), 60000).unref();
      item.received++;
      item.child.send({ type: "message", id, event: turn.event }, () => {});
      notify();
    },
  };
  return {
    handlers, snapshot,
    session(name) { return rooms.get(name)?.session },
    act(cmd, name) {
      if (stopped || !Object.hasOwn(places, name)) throw Error("invalid_location");
      let code;
      if (cmd === "code") {
        code = gate.issue(name);
        rooms.delete(name);
      } else if (cmd === "remove") retire(name);
      else if (cmd === "pause" || cmd === "resume") {
        gate.pause(name, cmd === "pause");
        rooms.get(name)?.pending?.clear();
      } else throw Error("invalid_action");
      notify();
      return code;
    },
    async close() {
      stopped = true;
      network(false);
      for (const name of rooms.keys()) retire(name);
      await Promise.all([...closing]);
    },
  };
}
