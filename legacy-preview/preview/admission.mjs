// An operating-session admission code is local to this account and process.
// Keep raw routing and signed attachment addresses inside the gateway.
import { randomBytes, createHmac } from "node:crypto";

export const places = { dm: "私聊", four: "4 人群", five: "5 人群" };
const lifetime = 5 * 60_000;
const valid = (s) => typeof s === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(s);
const reserved = /联接码|\/(?:pair|confirm|link)\b|\b[a-f0-9]{24}\b/i;

export function admission({ now = Date.now, allowControl = () => false, prepareMedia } = {}) {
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
  function restore({ name, kind, openid, senderOpenid, paused = false } = {}) {
    const r = room(name);
    if (r.peer || kind !== r.kind || !valid(openid) || !valid(senderOpenid))
      throw Error("invalid_restore");
    if (kind === "c2c" && senderOpenid !== openid) throw Error("invalid_restore");
    const peer = digest(kind, openid);
    if ([...rooms.values()].some((other) => other.peer === peer))
      throw Error("duplicate_restore");
    r.peer = peer;
    r.issuer = digest("issuer", peer, senderOpenid);
    r.paused = paused === true;
    r.generation++;
    delete r.proof;
    return true;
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
    const hasMedia = Array.isArray(e.attachments) && e.attachments.length > 0;
    if (e.quoted || e.media != null || typeof e.content !== "string" ||
        (e.attachments != null && !Array.isArray(e.attachments)) ||
        (!hasMedia && e.original !== true)) return;
    const text = e.content.trim();
    if ((!text && !hasMedia) || text.length > 4000) return;
    if (hasMedia && (!prepareMedia || reserved.test(text) || /^\/new(?:\s|$)/i.test(text))) return;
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
    // An attachment is never proof of a control request. Only the admitted
    // lease can read, even after a disconnect followed by a rapid re-pair.
    let media, read;
    if (hasMedia) {
      let reader;
      try { reader = prepareMedia(e.attachments.slice(0, 4)) } catch { return }
      if (!Array.isArray(reader?.kinds) || reader.kinds.length !== Math.min(e.attachments.length, 4) ||
          !reader.kinds.every(k => ["file", "image", "voice", "unsupported"].includes(k)) ||
          typeof reader.read !== "function") return;
      media = [...reader.kinds];
      read = async () => {
        if (!current() || !reader) throw Error("media_denied");
        const before = reader;
        reader = undefined;
        const parts = await before.read();
        if (!current() || !Array.isArray(parts) || parts.length !== media.length ||
            parts.some((p, i) => typeof p !== "string" || p.length > (media[i] === "image" ? 2800000 : 32768) ||
              (media[i] !== "image" && reserved.test(p)))) throw Error("media_denied");
        return parts;
      };
    }
    return {
      type: "message", name: existing.name, current, ...(read && { read }),
      event: { kind, openid, senderOpenid, messageId, original: !media, content: text, ...(media && { media }),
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
  return { status, issue, network, accept, revoke, pause, restore, lookup };
}
