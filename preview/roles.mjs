import { createHash } from "node:crypto";

const fingerprint = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const requireRole = allowed => { if (!allowed) throw Error("role_changed") };
const ref = h => ({ name: h.name, version: h.version });
const matches = (p, groups) => p.targets.length === groups.length &&
  groups.every(h => p.targets.includes(h.name));

// Commands are local UI intents, never caller-provided host requests. Select
// the physical sender from the original pairing and targets from the catalog.
// Do not return credentials or peer IDs to the renderer.
export function roles(hook, channels) {
  const pending = new Map();
  async function inspect(rows) {
    const [grants, proofs] = await Promise.all([
      hook({ op: "identity.ls" }),
      pending.size ? hook({ op: "identity.pending" }) : [],
    ]);
    const result = new Map();
    for (const c of channels) {
      const source = rows.find(h => h.key === c.key);
      if (!source) continue;
      const multi = c.kind === "private";
      const role = multi ? "steward" : "operator";
      const targets = multi ? rows.filter(h => h.kind === "group") : [source];
      if (multi && (targets.length !== 2 || targets.some(t => t.contextBlocked !== false))) continue;
      const expected = p => p.name === source.name && p.role === role && matches(p, targets);
      const grant = grants.find(p => expected(p) && p.sender === c.sender);
      const proof = proofs.find(p => p.id === pending.get(c.name) && expected(p) && p.expected === c.sender);
      if (proof) requireRole(!proof.sender || proof.sender === c.sender);
      const state = grant ? "granted" : proof?.sender ? "verified" : proof ? "waiting" : "none";
      const ticket = fingerprint([c.key, c.sender, source.id, source.version, !!source.contextBlocked, role, state, grant?.id,
        proof?.id, targets.map(t => [t.id, t.version])]);
      result.set(c.name, { source, targets, grant, proof, c,
        view: { role, state, ticket, until: proof?.expiresAt } });
    }
    return result;
  }

  return {
    async views(rows) {
      return Object.fromEntries([...(await inspect(rows))].map(([name, info]) => [name, info.view]));
    },
    async act(cmd, name, ticket) {
      const rows = await hook({ op: "ls", status: true });
      const info = (await inspect(rows)).get(name);
      requireRole(info && info.view.ticket === ticket);
      const { view, c, source, targets, proof, grant } = info;
      if (cmd === "fresh") {
        requireRole(c.kind === "group" && source.contextBlocked === true);
        const next = await hook({ op: "rotate", ...ref(source) });
        requireRole(next.key === source.key && next.version > source.version && next.session !== source.session);
        return;
      }
      requireRole(!source.contextBlocked || cmd === "drop");
      if (cmd === "begin") {
        requireRole(!grant && !proof?.sender);
        const issued = await hook({ op: "identity.begin", ...ref(source), role: view.role,
          sender: c.sender, ...(view.role === "steward" && { targets: targets.map(ref) }) });
        requireRole(issued.expected === c.sender && matches(issued, targets) &&
          issued.name === source.name && issued.role === view.role && /^[0-9a-f]{24}$/.test(issued.code));
        pending.set(name, issued.id);
        return "/pair " + issued.code;
      }
      if (cmd === "cancelRole") {
        requireRole(proof && !grant);
        // A discarded challenge has no automatic effect. A subsequent begin
        // also invalidates its server-side proof. Only this host can confirm.
        pending.delete(name);
      } else if (cmd === "grant") {
        requireRole(!grant && proof?.sender === c.sender);
        const accepted = await hook({ op: "identity.confirm", id: proof.id, sender: c.sender });
        requireRole(accepted.role === view.role && accepted.sender === c.sender &&
          accepted.name === source.name && matches(accepted, targets));
        pending.delete(name);
      } else if (cmd === "drop") {
        requireRole(!!grant);
        const revoked = await hook({ op: "identity.revoke", id: grant.id });
        requireRole(revoked.revoked);
      } else throw Error("invalid_role_action");
    },
  };
}
