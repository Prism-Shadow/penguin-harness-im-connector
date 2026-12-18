import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { admission, places } from "./admission.mjs";
import { load } from "./penguin.mjs";
import { launch } from "./process.mjs";
import { activityIssue } from "./catalog.mjs";
import { reviews } from "./review.mjs";

export async function switchboard({ pg, appId, client, transport, update = () => {} }) {
  const world = join(pg.fields.joint, "receiver/runtime/node_modules/world");
  const { qqPeer } = await load(world, "src/qq-receiver.mjs");
  const { channelKey, digest } = await load(world, "src/event.mjs");
  const bot = "qq-" + digest(["qq", appId]).slice(0, 24);
  const db = join(pg.fields.home, "trial-" + randomUUID() + ".db");
  const rooms = new Map(), retired = new Set(), titled = new Set();
  const sharedHistory = new Set();
  function ticket() {
    const role = rooms.get("dm")?.role;
    if (!stopped && online && !changing && role?.state === "granted" &&
        Object.keys(places).every(n => rooms.get(n)?.state === "ready" && !gate.status(n).paused))
      return role.ticket;
  }
  const review = reviews(ticket);
  const { receiverMedia } = await load(pg.fields.joint, "penguin/library/messaging/src/qq-receiver-media.ts");
  const prepareMedia = transport && (items => receiverMedia(transport, items));
  const gate = admission({ prepareMedia, allowControl(name, action, text) {
    const r = rooms.get(name);
    if (action === "confirm" && name === "dm") return review.consume(text);
    return !changing && r?.state === "ready" && action === "pair" && r.role?.state === "waiting";
  } });
  let online = false, stopped = false, worker, changing = false;
  let revision = 0, serial = Promise.resolve();

  function snapshot() {
    return {
      online, model: pg.model, review: review.status(), rooms: Object.entries(places).map(([name, label]) => {
        const r = rooms.get(name);
        return { ...gate.status(name), label, state: r?.state ?? "idle",
          received: r?.received ?? 0, replies: r?.replies ?? 0, version: r?.version,
          queued: r?.queue?.length ?? 0, running: !!r?.running, shared: !!r?.shared, changed: !!r?.changed,
          hasSession: !!r?.session, issue: r?.issue, role: r?.role,
          retainedHistory: !!r?.session && !r.shared && sharedHistory.has(r.session) };
      }),
    };
  }
  function notify() { if (!stopped) update(snapshot()) }
  function retire(name, issue) {
    gate.revoke(name);
    const room = rooms.get(name);
    if (room?.channel) retired.add(room.channel.key);
    rooms.delete(name);
    if (issue) rooms.set(name, { state: "failed", issue });
    if (room?.channel) reload(true);
    notify();
  }
  function pair({ name, kind, openid, senderOpenid }) {
    const type = kind === "group" ? "group" : "private";
    const peer = qqPeer(appId, type, openid);
    const key = channelKey({ platform: "qq", bot, kind: type, topic: null, peer });
    const channel = { name, kind: type, peer, key, sender: digest([key, senderOpenid]) };
    rooms.set(name, { state: "starting", channel, received: 0, replies: 0, queue: [] });
    reload();
  }
  function dispatch(r, turn) {
    if (!turn.current()) { r.issue = "expired"; return }
    if (turn.read && r.channel.kind === "group" && !r.session) { r.issue = "firstText"; return }
    const w = worker;
    const id = randomUUID();
    w.pending.set(id, turn);
    setTimeout(() => w.pending.delete(id), 60000).unref();
    r.received++;
    w.send({ type: "message", id, event: turn.event });
  }
  function apply(row) {
    const r = rooms.get(row.name);
    if (!r?.channel) return;
    r.state = row.blocked ? "blocked" : "ready";
    if (r.version !== row.version || r.session !== row.session) {
      if (r.session && r.session !== row.session) r.changed = true;
      delete r.counts;
      delete r.issue;
    }
    r.session = row.session;
    r.version = row.version;
    r.shared = row.shared;
    if (r.shared) sharedHistory.add(r.session);
    if (r.session && !titled.has(r.session)) {
      titled.add(r.session);
      const label = r.shared ? "两群共享" : places[row.name];
      pg.api("sessions/" + encodeURIComponent(r.session), { title: "QQ · " + label }, "PATCH").catch(() => {});
    }
    const counts = row.counts ?? {};
    const issue = activityIssue(counts, r.counts);
    if (issue && r.issue !== "unconfirmed") r.issue = issue;
    r.running = row.running;
    r.counts = counts;
    if (row.blocked) r.queue.length = 0;
    else for (const t of r.queue.splice(0)) dispatch(r, t);
  }
  async function receive(w, rev, m) {
    if (worker !== w || stopped) return;
    if (m.type === "read") {
      const turn = w.pending.get(m.id);
      const current = () => !!turn?.read && worker === w && !stopped && turn.current() &&
        w.pending.get(m.id) === turn && rooms.get(turn.name)?.state !== "blocked";
      let parts;
      if (current()) {
        try { parts = await turn.read() } catch {}
      }
      w.send({ type: "parts", id: m.id, parts: current() ? parts : undefined });
      return;
    }
    if (m.type === "reply") {
      const turn = w.pending.get(m.id);
      const r = rooms.get(turn?.name);
      let ok = false;
      try {
        if (turn && r && turn.current()) {
          const live = m.review && (() => turn.name === "dm" && !!m.review.ticket && m.review.ticket === ticket());
          await turn.reply(client, m.text, live);
          if (live?.()) review.delivered({ ...m.review, text: m.text });
          ok = true;
          r.replies++;
          delete r.issue;
        }
      } catch { r.issue = "unconfirmed" }
      w.send({ type: "receipt", id: m.id, ok });
      w.pending.delete(m.id);
    } else if (revision === rev && m.type === "bindings") {
      changing = false;
      retired.clear();
      for (const row of m.rows) {
        const r = rooms.get(row.name);
        if (r?.channel) r.role = m.roles[row.name];
        apply(row);
      }
    } else if (revision === rev && m.type === "checking") {
      for (const r of rooms.values()) if (r.channel) r.state = "checking";
    }
    notify();
  }
  function invalidate() {
    for (const r of rooms.values()) if (r.channel) {
      gate.revoke(r.channel.name);
      retired.add(r.channel.key);
    }
  }
  function reload(interrupt = false) {
    review.clear();
    const rev = ++revision;
    changing = true;
    const current = () => revision === rev && !stopped;
    for (const r of rooms.values()) if (r.channel) {
      r.state = "starting";
      delete r.role;
      delete r.counts;
      delete r.running;
    }
    if (interrupt) worker?.close();
    notify();
    const fail = reason => {
      if (!current()) return;
      invalidate();
      for (const [name, r] of rooms) if (r.channel) rooms.set(name, { state: "failed", issue: reason });
      reload(true);
    };
    serial = serial.then(async () => {
      if (!current()) return;
      const old = worker;
      if (old && !interrupt) await old.drain();
      if (!current()) return;
      worker = undefined;
      await old?.close();
      if (!current() || !online) return;
      const channels = [...rooms.values()].map(r => r.channel).filter(Boolean);
      if (!channels.length) { changing = false; return }
      const dm = channels.find(c => c.name === "dm");
      if (dm && !dm.session) {
        dm.session = await pg.create("QQ · " + places.dm, true);
        titled.add(dm.session);
      }
      if (!current()) return;
      const w = launch(pg, { appId, db, agentId: pg.qq.agentId, agentEnv: pg.qq.env, channels, retired: [...retired] },
        m => receive(w, rev, m), fail);
      worker = w;
    }).catch(() => fail("startup"));
  }
  function network(value) {
    if (online === value || stopped) return;
    online = value;
    gate.network(online);
    for (const r of rooms.values()) if (r.channel) r.queue.length = 0;
    reload(true);
  }
  const handlers = {
    receivesGroup: (_, mentioned) => !stopped && mentioned === true,
    onReady: () => network(true),
    onError: () => network(false),
    onPermission(change) {
      if (change?.removed !== true || stopped) return;
      const name = gate.lookup(change);
      if (name) retire(name, "removed");
    },
    onMessage(e) {
      if (stopped) return;
      const turn = gate.accept(e);
      if (!turn) return;
      if (turn.type === "pair") return pair(turn);
      if (turn.type === "control") {
        worker?.send({ type: "message", event: turn.event });
        notify();
        return;
      }
      const r = rooms.get(turn.name);
      if (!r?.channel || r.state === "blocked") return;
      if (!changing && r.state === "ready") dispatch(r, turn);
      else if (r.queue.length < 8) r.queue.push(turn);
      else r.issue = "queue";
      notify();
    },
  };
  return {
    handlers, snapshot,
    session(name) { return rooms.get(name)?.session },
    async manage(cmd, name, ticket) {
      const r = rooms.get(name);
      const blocked = r?.state === "blocked";
      if (stopped || !online || changing || !(blocked || r?.state === "ready") || !r.role ||
          r.role.ticket !== ticket || (gate.status(name).paused && cmd !== "drop") ||
          !(blocked ? ["drop", "fresh"] : ["begin", "cancelRole", "grant", "drop"]).includes(cmd))
        throw Error("role_unavailable");
      const w = worker;
      if (cmd === "drop") review.clear();
      const code = await w.manage({ id: randomUUID(), cmd, name, ticket });
      if (worker !== w || stopped || changing || !online) throw Error("role_changed");
      return code;
    },
    act(cmd, name) {
      if (stopped || !Object.hasOwn(places, name)) throw Error("invalid_location");
      const r = rooms.get(name);
      let code;
      if (cmd === "code") {
        code = gate.issue(name);
        rooms.delete(name);
      } else if (cmd === "remove") retire(name);
      else if (cmd === "viewed" && r?.session) r.changed = false;
      else if ((cmd === "pause" || cmd === "resume") && r?.channel) {
        gate.pause(name, cmd === "pause");
        review.clear();
        r.queue.length = 0;
        if (cmd === "pause" && worker && [...worker.pending.values()].some(t => t.name === name))
          reload(true);
      } else throw Error("invalid_action");
      notify();
      return code;
    },
    async close() {
      stopped = true;
      online = false;
      gate.network(false);
      invalidate();
      await worker?.close();
      await serial;
      await worker?.close();
      rooms.clear();
    },
  };
}
