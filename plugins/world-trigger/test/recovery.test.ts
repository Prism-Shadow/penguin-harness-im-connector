import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { Hooks, type HookInput } from "../src/hooks.js";
import { workerLock } from "../src/lifetime.js";
import {
  ackReceipt,
  initRecovery,
  markInterrupted,
  recordReceipt,
  recoveryStatus,
} from "../src/recovery.js";

const chat: HookInput = {
  scope: "qq1/confidential",
  key: "a".repeat(64),
  session: "private_session",
  name: "private_name",
  kind: "group",
  on: "mention",
  back: "origin",
  observe: false,
};
const event = "d".repeat(64);
const live = { exclusive: true, subscribed: () => true };

function store() {
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const root = mkdtempSync(join(tmpdir(), "hook-recovery-"));
  const file = join(root, "hooks.db");
  const hooks = new Hooks(file, "project");
  const db = new DatabaseSync(file);
  onTestFinished(() => {
    db.close();
    hooks.close();
    rmSync(root, { recursive: true, force: true });
  });
  initRecovery(db);
  const restart = () => {
    const unlock = workerLock(file);
    try {
      db.exec("BEGIN IMMEDIATE");
      markInterrupted(db);
      db.exec("COMMIT");
    } finally {
      if (db.isTransaction) db.exec("ROLLBACK");
      unlock();
    }
  };
  return { hooks, db, restart, file, status: () => recoveryStatus(db, live) };
}

test("only the next exclusive worker marks interrupted receipts and claims", () => {
  const { hooks, db, restart, file, status } = store();
  const a = hooks.set(chat);
  const b = hooks.set({ ...chat, name: "second", back: "none", session: "other" });
  const unlock = workerLock(file);
  try {
    expect(() => recordReceipt(db, "not_an_event_digest", [a])).toThrow("invalid_event_digest");
    recordReceipt(db, event, [a, b]);
    recordReceipt(db, event, [a, b]);
    expect(hooks.claim(a, event)).toBe(true);
    expect(() => restart()).toThrow("hook_worker_busy");
    expect(() => markInterrupted(db)).toThrow("recovery_transaction_required");
    initRecovery(db);
    db.exec("PRAGMA query_only=ON");
    expect(status()).toMatchObject({ receipts: { received: 2 }, tasks: { inFlight: 1 } });
    db.exec("PRAGMA query_only=OFF");
  } finally {
    unlock();
  }
  restart();
  restart();
  expect(status()).toMatchObject({
    receipts: { received: 0, interrupted: 2 },
    tasks: { inFlight: 0, interrupted: 1 },
  });
  expect(hooks.finish(a, event, true)).toBe(false);
  // Only an authenticated redelivery can bring the body back. The previous
  // claim is final, while the other destination never started a Task.
  recordReceipt(db, event, [a, b]);
  expect(hooks.claim(a, event)).toBe(false);
  expect(hooks.claim(b, event)).toBe(true);
  hooks.finish(b, event, true);
  ackReceipt(db, event, [a]);
  expect(status().receipts).toEqual({ received: 1, interrupted: 0, acknowledged: 1 });
  ackReceipt(db, event, [a, b]);
  recordReceipt(db, event, [b]);
  restart();
  expect(status().receipts).toEqual({ received: 0, interrupted: 0, acknowledged: 2 });
  expect(status().tasks).toMatchObject({ interrupted: 1, completed: 1 });
  expect(Object.keys(db.prepare("SELECT * FROM input_receipts").get()!)).toEqual([
    "event",
    "hook",
    "state",
  ]);
});

test("an output-only rebind cannot turn a scope send into an origin receipt", () => {
  const { hooks, restart, status } = store();
  const prior = hooks.set(chat);
  hooks.claim(prior, event);
  hooks.reserveOutput(prior, event, 1, 1);
  hooks.confirmOutput(prior, event, 1);
  hooks.finish(prior, event, true, false);
  const out = hooks.set({ ...chat, session: "desktop", on: "none", back: "scope" }, prior.version);
  hooks.reserveOutput(out, event, 1, 1);
  restart();
  expect(status().output).toMatchObject({ sent: 1, originUnconfirmed: 0, scopeUnconfirmed: 1 });
});

test("unconfirmed origin and scope sends remain fenced after restart and removal", () => {
  const { hooks, restart, status } = store();
  const h = hooks.set({ ...chat, emit: "each" });
  const daily = hooks.set({
    ...chat,
    name: "daily",
    on: "none",
    back: "scope",
    session: "desktop",
  });
  hooks.claim(h, event);
  hooks.reserveOutput(h, event, 1, 3);
  hooks.confirmOutput(h, event, 1);
  hooks.reserveOutput(h, event, 2, 3);
  hooks.reserveOutput(daily, "report", 1, 2);
  const legacy = hooks.set(
    { ...chat, name: "legacy", scope: "qq1/b", key: "b".repeat(64) },
    undefined,
    true,
  );
  hooks.claim(legacy, "older");
  expect(hooks.finish(legacy, "older", true)).toBe(true);
  expect(status().output.reserved).toBe(2);
  restart();
  expect(() => hooks.reserveOutput(h, event, 3, 3)).toThrow("output_unconfirmed");
  expect(() => hooks.reserveOutput(daily, "report", 2, 2)).toThrow("output_unconfirmed");
  expect(() => hooks.confirmOutput(h, event, 2)).toThrow("unknown_output");
  for (const hook of hooks.list()) hooks.remove(hook.name, hook.version);
  expect(status().output).toEqual({
    sent: 1,
    reserved: 0,
    originUnconfirmed: 2,
    scopeUnconfirmed: 1,
  });
});

test("an interrupted rotation never creates a second Session or revives a refusal", async () => {
  const { hooks, db, restart, status } = store();
  const h = hooks.set(chat);
  db.prepare("INSERT INTO rotations VALUES (?,?,'started',NULL)").run(event, h.id);
  hooks.refuseRotation("denied");
  expect(status().rotations.inFlight).toBe(1);
  restart();
  const create = vi.fn(async () => "forbidden");
  await expect(hooks.rotate(h.name, h.version, create, event)).rejects.toThrow(
    "rotation_unconfirmed",
  );
  await expect(hooks.rotate(h.name, h.version, create, "denied")).rejects.toThrow(
    "control_refused",
  );
  expect(create).not.toHaveBeenCalled();
  expect(hooks.get(h.name)).toEqual(h);
  expect(status().rotations).toMatchObject({ inFlight: 0, interrupted: 1, refused: 1 });
});

test("operator summary separates worker ownership, live feeds, and retained history", () => {
  const { hooks, db, status } = store();
  expect(status()).toMatchObject({
    exclusive: true,
    exclusiveScope: "worker",
    state: "exclusive_without_binding",
  });
  expect(recoveryStatus(db, { ...live, exclusive: false }).state).toBe("unbound");
  const observer = hooks.set({ ...chat, name: "observer", observe: true, back: "none" });
  expect(status().state).toBe("observing");
  const h = hooks.set(chat);
  const offline = recoveryStatus(db, { exclusive: true, subscribed: () => false });
  expect(offline).toMatchObject({ state: "unavailable", bindings: { unavailable: 2 } });
  const partial = recoveryStatus(db, {
    exclusive: true,
    subscribed: (_, on, origin) => on === "mention" && !origin,
  });
  expect(partial.bindings).toMatchObject({ observing: 1, subscribed: 0, unavailable: 1 });
  hooks.set({ ...chat, scope: "qq1/other", name: "partner", key: "b".repeat(64) }, undefined, true);
  expect(status()).toMatchObject({
    state: "subscribed",
    bindings: { subscribed: 2, observing: 1 },
  });
  recordReceipt(db, event, [h]);
  const json = JSON.stringify(status());
  for (const id of [event, h.id, h.name, h.session, h.scope, h.key, observer.id, "qq1"])
    expect(json).not.toContain(id);
  for (const row of hooks.list()) hooks.remove(row.name, row.version);
  expect(status().history).toEqual({ trackedSessions: 1, previouslySharedSessions: 1 });
  hooks.set({ ...chat, session: "out", on: "none", back: "scope" });
  expect(status().state).toBe("output_only");
});

test("unknown allocations stay blocked, paused slots stay paused, first input deduplicates", async () => {
  const { hooks, db, restart, status } = store();
  const scopes = ["a", "b", "c"].map((key) => ({
    key: key.repeat(64),
    scope: "qq1/" + key,
    reply: true,
  }));
  const catalog = { bot: "bot", account: "qq1", scopes };
  const accounts = hooks.accounts;
  const rule = accounts.set(
    {
      account: "qq1",
      name: "all",
      agent: "agent",
      selection: accounts.preview(catalog, "agent").selection,
    },
    catalog,
    "owner",
    new Map(scopes.map((s) => [s.key, { epoch: "world", seq: 0 }])),
  );
  expect(status().state).toBe("awaiting_first_input");
  const [a, b, c] = accounts.pending();
  accounts.toggle(rule.name, rule.version, c!.key);
  await expect(
    accounts.allocate(a!, async () => {
      throw Error("timeout");
    }),
  ).rejects.toThrow("timeout");
  recordReceipt(db, event, [b!]);
  const h = await accounts.allocate(b!, async () => "created");
  const before = accounts.list();
  restart();
  expect(accounts.list()).toEqual(before);
  expect(accounts.pending()).toEqual([]);
  expect(status().sessions).toMatchObject({ pending: 0, paused: 1, unconfirmed: 1 });
  const create = vi.fn(async () => "duplicate");
  await expect(accounts.allocate(a!, create)).rejects.toThrow("stale_account");
  expect(create).not.toHaveBeenCalled();
  recordReceipt(db, event, [h]);
  ackReceipt(db, event, [h]);
  expect(status().receipts).toEqual({ received: 0, interrupted: 0, acknowledged: 1 });
  hooks.remove(h.name, h.version);
  expect(status().state).toBe("allocation_unconfirmed");
  accounts.toggle(rule.name, accounts.find(rule.name)!.version, a!.key);
  expect(status().state).toBe("paused");
});
