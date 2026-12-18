// An operating-session admission code is local to this account and process.
// The QQ adapter supplies normalized, direct text. Keep raw routing in the gateway.
import { randomBytes, createHmac } from "node:crypto";

export const places = { dm: "私聊", four: "4 人群", five: "5 人群" };
const lifetime = 5 * 60_000;
const valid = (s) => typeof s === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(s);
const reserved = /联接码|\/(?:pair|confirm|link)\b|\b[a-f0-9]{24}\b/i;

export function admission({ now = Date.now, allowControl = () => false } = {}) {
  const key = randomBytes(32);
  const digest = (...parts) => createHmac("sha256", key).update(JSON.stringify(parts)).digest("hex");
  const rooms = new Map(Object.keys(places).map((name) => [name, {
    name, kind: name === "dm" ? "c2c" : "group", generation: 0,
  }]));
  const seen = new Map();
  let online = false, epoch = 0;
  function room(name) {
    if (!rooms.has(name)) throw Error("unknown_place");
    return rooms.get(name);
  }
  function status(name) {
    const r = room(name);
    return { name, online, paired: !!r.peer, paused: !!r.paused,
      waiting: !!r.proof && now() < r.until, until: r.proof ? r.until : 0 };
  }
  function issue(name) {
    const r = room(name);
    if (!online || r.peer) throw Error("unavailable");
    const command = "联接码 " + randomBytes(12).toString("hex");
    r.proof = digest("join", command);
    r.until = now() + lifetime;
    return command;
  }
  function revoke(name) {
    const r = room(name);
    r.generation++;
    delete r.proof;
    delete r.peer;
    delete r.issuer;
    delete r.paused;
  }
  function pause(name, value) {
    const r = room(name);
    if (!r.peer || typeof value !== "boolean") return;
    r.paused = value;
    r.generation++;
  }
  function network(value) {
    online = value === true;
    epoch++;
    for (const r of rooms.values()) delete r.proof;
  }
  function lookup({ kind, openid } = {}) {
    if (!["c2c", "group"].includes(kind) || !valid(openid)) return;
    const peer = digest(kind, openid);
    return [...rooms.values()].find(r => r.kind === kind && r.peer === peer)?.name;
  }
  function accept(e) {
    if (!online || !e || !["c2c", "group"].includes(e.kind) || !valid(e.openid) ||
        !valid(e.senderOpenid) || typeof e.messageId !== "string" || !e.messageId.trim() ||
        e.messageId.length > 1024) return;
    const { kind, openid, senderOpenid, messageId } = e;
    if (kind === "c2c" && (senderOpenid !== openid || e.full || e.mentioned)) return;
    if (kind === "group" && (e.full ? e.mentioned !== true : e.mentioned === false)) return;
    const peer = digest(kind, openid);
    const delivery = digest("id", peer, messageId);
    const t = now();
    for (const [id, at] of seen) {
      if (at + 24 * 3600_000 > t) break;
      seen.delete(id);
    }
    if (seen.has(delivery) || seen.size >= 50000) return;
    seen.set(delivery, t);
    if (e.original !== true || e.quoted || e.attachments?.length || e.media?.length ||
        typeof e.content !== "string") return;
    const text = e.content.trim();
    if (!text || text.length > 4000) return;
    const existing = [...rooms.values()].find((r) => r.peer === peer);
    if (reserved.test(text)) {
      const control = /^\/(pair|confirm) [a-f0-9]{24}$/.exec(text);
      if (control && existing && !existing.paused &&
          existing.issuer === digest("issuer", peer, senderOpenid) &&
          (control[1] === "pair" || kind === "c2c") && allowControl(existing.name, control[1], text)) {
        return { type: "control", name: existing.name, event: {
          kind, openid, senderOpenid, messageId, original: true, content: text,
          ...(e.full ? { full: true, mentioned: true } : {}),
        } };
      }
      if (existing || !/^联接码 [0-9a-f]{24}$/.test(text)) return;
      const r = [...rooms.values()].find((x) => x.kind === kind && !x.peer &&
        x.until > t && x.proof === digest("join", text));
      if (!r) return;
      r.peer = peer;
      r.issuer = digest("issuer", peer, senderOpenid);
      r.generation++;
      delete r.proof;
      return { type: "pair", name: r.name, kind, openid, senderOpenid };
    }
    if (!existing || existing.paused) return;
    const gen = existing.generation, arrival = epoch;
    let used = false;
    const current = () => online && arrival === epoch && existing.generation === gen &&
      existing.peer === peer && !existing.paused && now() - t < 60000;
    return {
      type: "message", name: existing.name, current,
      event: { kind, openid, senderOpenid, messageId, original: true, content: text,
        ...(e.full ? { full: true, mentioned: true } : {}) },
      async reply(client, content, reviewValid) {
        const live = () => current() && (!reviewValid || kind === "c2c" && reviewValid());
        if (used || !live() || typeof content !== "string" || !content.trim() ||
            content.length > 1500 || (reserved.test(content) && !reviewValid)) throw Error("reply_denied");
        used = true;
        await client.sendMessage({ kind, openid, msgId: messageId, msgSeq: 1,
          content, replyValid: live });
      },
    };
  }
  return { status, issue, network, accept, revoke, pause, lookup };
}
