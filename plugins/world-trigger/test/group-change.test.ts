import { test, expect, vi, onTestFinished } from "vitest";
import { Hooks } from "../src/hooks.js";
import { Manager } from "../src/manager.js";
import { scopeIdentity, digest } from "../src/delivery.js";
function fixture() {
  const hooks = new Hooks(":memory:", "p");
  onTestFinished(() => hooks.close());
  const rows = ["a", "b", "d"].map((name) => {
    const channel = {
      platform: "qq",
      bot: "bot",
      peer: name,
      kind: name === "d" ? ("private" as const) : ("group" as const),
      topic: null,
    };
    return {
      key: scopeIdentity(channel).key,
      exclusive: true,
      channel,
      on: "qq/" + name,
      events: ["mention", "message"],
      reply: { subscription: name, consumer: "worker" },
    };
  });
  const [a, b, d] = rows.map(({ key, channel, on }) =>
    hooks.set({
      name: channel.peer,
      key,
      scope: on,
      session: "s" + channel.peer,
      kind: channel.kind,
      back: channel.peer === "b" ? "none" : "origin",
      on: channel.kind === "private" ? "message" : "mention",
      observe: false,
    }),
  );
  let n = 0;
  const create = vi.fn(async () => ({ sessionId: "clean" + ++n }));
  const m = new Manager(
    hooks,
    { agentId: "a", projectId: "p", port: 1, workspace: "." },
    async () => {
      throw Error("unexpected");
    },
    async (action, args) => {
      if (action === "ls") return rows.find((r) => r.key === (args as { scopeId: string }).scopeId);
      if (action === "subscriptions.create")
        return {
          ...args,
          key: rows.find((r) => r.on === (args as { on: string }).on)!.key,
          cursor: { epoch: "e", seq: 6 },
        };
      throw Error(action);
    },
    create,
  );
  const receipt = { event: digest(["event"]), generation: digest(["grant"]) };
  return { hooks, create, m, a: a!, b: b!, d: d!, receipt };
}
const live = async () => true;
const ok = () => true;
test("atomic share and split use empty host Sessions; old tasks and duplicate confirms cannot send or reallocate", async () => {
  const { m, hooks, a, b, d, create, receipt } = fixture();
  expect(hooks.claim(a, "earlier")).toBe(true);
  const shared = await m.switchGroup([a, b], "share", live, ok, receipt);
  expect(shared.map((h) => h.session)).toEqual(["clean1", "clean1"]);
  expect(shared.map((h) => h.back)).toEqual(["origin", "none"]);
  expect(shared.map((h) => h.after?.seq)).toEqual([6, 6]);
  expect(hooks.get("d")).toEqual(d);
  expect(hooks.finish(a, "earlier", true)).toBe(false);
  await expect(m.switchGroup(shared, "share", live, ok, receipt)).rejects.toThrow(
    "proposal_consumed",
  );
  expect(create).toHaveBeenCalledTimes(1);
  const split = await m.switchGroup(shared, "split", live, ok, {
    ...receipt,
    event: digest(["split"]),
  });
  expect(split.map((h) => h.session)).toEqual(["clean2", "clean3"]);
  expect(hooks.get("d")).toEqual(d);
});
test("one changed version or a lost permission cannot publish the other half", async () => {
  const { m, hooks, a, b, create, receipt } = fixture();
  create.mockImplementationOnce(async () => {
    hooks.set({ ...b, session: "newer" }, 1);
    return { sessionId: "unclaimed" };
  });
  await expect(m.switchGroup([a, b], "share", live, ok, receipt)).rejects.toThrow("stale_hook");
  expect(hooks.get("a")).toEqual(a);
  expect(hooks.get("b")?.session).toBe("newer");
  let valid = true;
  create.mockImplementationOnce(async () => {
    valid = false;
    return { sessionId: "stale" };
  });
  await expect(
    m.switchGroup([a, hooks.get("b")!], "share", live, () => valid, {
      ...receipt,
      event: digest(["lost"]),
    }),
  ).rejects.toThrow("stale_proposal");
  expect(hooks.get("a")).toEqual(a);
});
test("unexpected existing Session and a partial create failure never reconnect old data", async () => {
  const { m, hooks, a, b, d, create, receipt } = fixture();
  create.mockResolvedValueOnce({ sessionId: d.session });
  await expect(m.switchGroup([a, b], "share", live, ok, receipt)).rejects.toThrow(
    "fresh_session_required",
  );
  create.mockResolvedValueOnce({ sessionId: "new" }).mockRejectedValueOnce(Error("host_failed"));
  await expect(
    m.switchGroup([a, b], "split", live, ok, { ...receipt, event: digest(["split"]) }),
  ).rejects.toThrow("host_failed");
  expect(hooks.list()).toEqual([a, b, d]);
});
