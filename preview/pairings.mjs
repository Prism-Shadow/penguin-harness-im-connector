// Atomic, bot-scoped persistence for paired QQ preview slots.
// Never persists credentials, secrets, one-time pairing codes, or elevated roles.
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { places } from "./admission.mjs";

export const PAIRINGS_VERSION = 1;

const MAX_FILE_BYTES = 65536;
const ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const HEX64_RE = /^[a-f0-9]{64}$/;
const RESERVED_RE = /联接码|\/(?:pair|confirm|link)\b/i;

const ALLOWED_TOP_KEYS = new Set(["version", "botKey", "updatedAt", "slots"]);
const ALLOWED_SLOT_KEYS = new Set([
  "name",
  "alias",
  "kind",
  "openid",
  "senderOpenid",
  "peer",
  "key",
  "sender",
  "session",
  "paused",
  "pairedAt",
]);
const FORBIDDEN_KEYS = new Set([
  "appSecret",
  "secret",
  "token",
  "apiKey",
  "password",
  "cookie",
  "code",
  "proof",
  "role",
  "roles",
  "grant",
  "grants",
  "ticket",
]);

function isPlainObject(value) {
  return !!value && typeof value === "object" && !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

export function botScopeKey(appId) {
  if (typeof appId !== "string" || !appId.trim() || appId.length > 128)
    throw Error("invalid_bot_identity");
  return createHash("sha256")
    .update(JSON.stringify(["penguin-qq-pairings-v1", appId]))
    .digest("hex");
}

export function pairingsPath(dir, appId) {
  return join(dir, "qq-pairings-" + botScopeKey(appId).slice(0, 24) + ".json");
}

function sanitizeSlot(name, raw) {
  if (!Object.hasOwn(places, name) || !isPlainObject(raw)) return null;
  for (const key of Object.keys(raw)) {
    if (FORBIDDEN_KEYS.has(key) || !ALLOWED_SLOT_KEYS.has(key)) return null;
  }
  const expectedKind = name === "dm" ? "c2c" : "group";
  if (raw.name !== name || raw.kind !== expectedKind) return null;
  if (typeof raw.alias !== "string" || !raw.alias.trim() || raw.alias.length > 64) return null;
  if (typeof raw.openid !== "string" || !ID_RE.test(raw.openid)) return null;
  if (typeof raw.senderOpenid !== "string" || !ID_RE.test(raw.senderOpenid)) return null;
  if (expectedKind === "c2c" && raw.senderOpenid !== raw.openid) return null;
  if (typeof raw.peer !== "string" || !raw.peer.trim() || raw.peer.length > 256) return null;
  if (typeof raw.key !== "string" || !HEX64_RE.test(raw.key)) return null;
  if (typeof raw.sender !== "string" || !HEX64_RE.test(raw.sender)) return null;
  if (raw.session !== null && raw.session !== undefined &&
      (typeof raw.session !== "string" || !ID_RE.test(raw.session))) return null;
  if (typeof raw.paused !== "boolean") return null;
  if (typeof raw.pairedAt !== "number" || !Number.isSafeInteger(raw.pairedAt) || raw.pairedAt <= 0)
    return null;
  for (const text of [raw.alias, raw.openid, raw.senderOpenid, raw.peer, raw.session ?? ""]) {
    if (RESERVED_RE.test(text)) return null;
  }
  return {
    name,
    alias: raw.alias,
    kind: raw.kind,
    openid: raw.openid,
    senderOpenid: raw.senderOpenid,
    peer: raw.peer,
    key: raw.key,
    sender: raw.sender,
    session: raw.session ?? null,
    paused: raw.paused,
    pairedAt: raw.pairedAt,
  };
}

function writeAtomic(file, dir, text) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = file + "." + randomUUID() + ".tmp";
  writeFileSync(tmp, text, { encoding: "utf8", flag: "wx", mode: 0o600 });
  try {
    renameSync(tmp, file);
  } finally {
    try { unlinkSync(tmp); } catch {}
  }
}

export function createPairingStore({ dir, appId, now = Date.now }) {
  const botKey = botScopeKey(appId);
  const file = pairingsPath(dir, appId);

  function load({ validate } = {}) {
    let rawText;
    try {
      const info = statSync(file);
      if (!info.isFile() || info.size > MAX_FILE_BYTES) {
        return { ok: false, reason: "invalid_file", slots: {} };
      }
      rawText = readFileSync(file, "utf8");
    } catch (err) {
      if (err?.code === "ENOENT") return { ok: true, slots: {} };
      return { ok: false, reason: "unreadable", slots: {} };
    }
    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      return { ok: false, reason: "corrupted", slots: {} };
    }
    if (!isPlainObject(parsed)) return { ok: false, reason: "corrupted", slots: {} };
    for (const key of Object.keys(parsed)) {
      if (FORBIDDEN_KEYS.has(key) || !ALLOWED_TOP_KEYS.has(key)) {
        return { ok: false, reason: "corrupted", slots: {} };
      }
    }
    if (parsed.version !== PAIRINGS_VERSION) {
      return { ok: false, reason: "version_mismatch", slots: {} };
    }
    if (parsed.botKey !== botKey) {
      return { ok: false, reason: "bot_mismatch", slots: {} };
    }
    if (typeof parsed.updatedAt !== "number" || !Number.isSafeInteger(parsed.updatedAt) || parsed.updatedAt < 0) {
      return { ok: false, reason: "corrupted", slots: {} };
    }
    if (!isPlainObject(parsed.slots)) {
      return { ok: false, reason: "corrupted", slots: {} };
    }
    const slots = {};
    const seenPeers = new Set();
    const seenKeys = new Set();
    for (const [name, entry] of Object.entries(parsed.slots)) {
      const clean = sanitizeSlot(name, entry);
      if (!clean) return { ok: false, reason: "corrupted", slots: {} };
      const peerTag = clean.kind + ":" + clean.openid;
      if (seenPeers.has(peerTag) || seenKeys.has(clean.key)) {
        return { ok: false, reason: "corrupted", slots: {} };
      }
      if (validate) {
        let valid = false;
        try { valid = validate(clean) === true; } catch { valid = false; }
        if (!valid) return { ok: false, reason: "validation_failed", slots: {} };
      }
      seenPeers.add(peerTag);
      seenKeys.add(clean.key);
      slots[name] = clean;
    }
    return { ok: true, slots };
  }

  function save(slotsInput) {
    if (!isPlainObject(slotsInput)) throw Error("invalid_slots");
    const slots = {};
    const seenPeers = new Set();
    const seenKeys = new Set();
    for (const [name, entry] of Object.entries(slotsInput)) {
      const clean = sanitizeSlot(name, {
        alias: places[name],
        paused: false,
        pairedAt: now(),
        ...entry,
        name,
      });
      if (!clean) throw Error("invalid_slot_" + name);
      const peerTag = clean.kind + ":" + clean.openid;
      if (seenPeers.has(peerTag) || seenKeys.has(clean.key)) throw Error("duplicate_slot");
      seenPeers.add(peerTag);
      seenKeys.add(clean.key);
      slots[name] = clean;
    }
    const payload = {
      version: PAIRINGS_VERSION,
      botKey,
      updatedAt: now(),
      slots,
    };
    writeAtomic(file, dir, JSON.stringify(payload, null, 2) + "\n");
    return payload;
  }

  function remove(name) {
    if (!Object.hasOwn(places, name)) throw Error("unknown_place");
    const loaded = load();
    const next = loaded.ok ? { ...loaded.slots } : {};
    delete next[name];
    return save(next);
  }

  function clear() {
    try { unlinkSync(file); } catch (err) {
      if (err?.code !== "ENOENT") throw err;
    }
  }

  return { file, botKey, load, save, remove, clear };
}
