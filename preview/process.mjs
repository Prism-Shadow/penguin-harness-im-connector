import { fork } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { safeEnv } from "./penguin.mjs";

// A change of catalog needs a fresh Receiver. Drain only on additions, while
// the previous origin grants remain live. Removal/interrupt always preempts it.
export function launch(pg, init, receive, fail) {
  const child = fork(new URL("./account.mjs", import.meta.url), [], {
    stdio: ["ignore", "ignore", "ignore", "ipc"],
    env: { ...safeEnv(), HOME: pg.fields.home, USERPROFILE: pg.fields.home },
    execArgv: ["--import", pg.loader], windowsHide: true, cwd: pg.fields.workspace,
  });
  const closed = once(child, "close").catch(() => {});
  const requests = new Map();
  const send = packet => { if (child.connected) child.send(packet, () => {}) };
  const startup = setTimeout(() => fail("timeout"), 35000);
  let drained, stopping, ready = false;
  const exhausted = new Promise(resolve => { drained = resolve });
  child.on("error", () => fail("process"));
  child.once("exit", () => fail("stopped"));
  child.on("message", m => {
    if (m.type === "managed") return requests.get(m.id)?.(m);
    if (m.type === "error") return fail(m.stage + "/" + m.code);
    if (m.type === "drained") return drained();
    if (m.type === "bindings") {
      clearTimeout(startup);
      ready = true;
    }
    receive(m);
  });
  send({ type: "init", ...pg.fields, ...init });
  return {
    send, pending: new Map(),
    manage(packet) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => end(), 10000);
        function end(m) {
          clearTimeout(timer);
          requests.delete(packet.id);
          if (m?.ok) resolve(m.command); else reject(Error("role_changed"));
        }
        requests.set(packet.id, end);
        send({ type: "manage", ...packet });
      });
    },
    async drain() {
      if (!ready || !child.connected || !this.pending.size) return;
      send({ type: "drain" });
      await Promise.race([exhausted, closed, delay(35000, undefined, { ref: false })]);
    },
    close() {
      if (stopping) return stopping;
      clearTimeout(startup);
      drained();
      this.pending.clear();
      for (const end of requests.values()) end();
      send({ type: "stop" });
      return stopping = (async () => {
        await Promise.race([closed, delay(5500, undefined, { ref: false })]);
        if (child.exitCode === null && child.signalCode === null) child.kill();
        await closed;
      })();
    },
  };
}
