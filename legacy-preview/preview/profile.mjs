import { DatabaseSync } from "node:sqlite";
import { existsSync } from "node:fs";
import { readFile, writeFile, rename, unlink } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { resolve, join } from "node:path";

export function checkProfile(home) {
  const file = join(home, "web.db");
  if (!existsSync(file)) return;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='messaging_bindings'").get() &&
        db.prepare("SELECT 1 FROM messaging_bindings WHERE enabled<>0 LIMIT 1").get())
      throw Error("other_connector_active");
  } finally { db.close() }
}

export async function localSession(root, pg) {
  const file = join(root, "local-session");
  const saved = (await readFile(file, "utf8").catch(err => {
    if (err.code === "ENOENT") return "";
    throw err;
  })).trim();
  if (saved) {
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(saved)) throw Error("invalid_local_session");
    const info = await pg.api("sessions/" + encodeURIComponent(saved)).catch(err => {
      if (err.message === "api_404") return null;
      throw err;
    });
    const row = info?.session;
    if (info !== null && row?.sessionId !== saved) throw Error("invalid_session_response");
    if (row && !row.archived && row.agentId === pg.fields.agentId &&
        row.projectId === pg.fields.projectId && row.approvalMode === "deny-all" &&
        resolve(row.workspace) === pg.fields.workspace && !row.messagingChannel) return saved;
  }
  const result = await pg.create("Ema · 本地试聊");
  const tmp = file + "." + randomUUID();
  await writeFile(tmp, result, { mode: 0o600, flag: "wx" });
  try { await rename(tmp, file) }
  finally { await unlink(tmp).catch(() => {}) }
  return result;
}
