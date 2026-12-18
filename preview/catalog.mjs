// The parent supplies only sources proven in this launch. Verify both the
// user-facing path and the provider's immutable physical key before enrolling.
const account = "qq1";
const path = c => account + "/" + c.name;
const expect = ok => { if (!ok) throw Error("unexpected_catalog") };

export async function enroll(hook, channels, retired = [], { resetRoles = false } = {}) {
  const groups = channels.filter(c => c.kind === "group");
  const dm = channels.find(c => c.kind === "private");
  expect(channels.length === new Set(channels.map(c => c.key)).size);
  expect(channels.length === new Set(channels.map(c => c.name)).size);
  expect(channels.length === groups.length + Number(!!dm));
  const planFor = () => hook({ op: "account.ls", account });
  const validate = plan => {
    expect(plan.account === account && plan.scopes.length === groups.length);
    expect(groups.every(c => plan.scopes.some(s =>
      s.scope === path(c) && s.key === c.key && s.reply && s.state !== "fixed")));
    expect(!plan.rule || (plan.rule.name === account && plan.rule.back === "origin"));
  };
  validate(await planFor());
  let current;
  for (const row of await hook({ op: "ls" })) {
    const channel = channels.find(c => c.key === row.key && path(c) === row.scope);
    if (!channel || retired.includes(row.key)) {
      await hook({ op: "rm", name: row.name, version: row.version });
      continue;
    }
    expect(row.back === "origin" && !row.observe && channel.kind === row.kind);
    if (channel === dm) {
      expect(!current && row.name === dm.name && row.on === "message");
      current = row;
    } else expect(row.managedBy === account && row.on === "mention");
  }
  const plan = await planFor();
  validate(plan);
  if (plan.rule || groups.length) {
    let rule = await hook({ op: "account.set", account, name: account, agent: plan.agent,
      selection: plan.selection, version: plan.rule?.version, back: "origin" });
    for (const entry of plan.scopes) {
      if (entry.state === "paused") {
        expect(retired.includes(entry.key));
        rule = await hook({ op: "account.resume", name: account, key: entry.key, version: rule.version });
      }
    }
  }
  if (dm && !current) {
    expect(!!dm.session);
    await hook({ op: "set", name: dm.name, scope: { on: path(dm), key: dm.key },
      session: dm.session, on: "message", back: "origin" });
  }
  if (resetRoles) {
    for (const grant of await hook({ op: "identity.ls" })) {
      await hook({ op: "identity.revoke", id: grant.id });
    }
  }
}

// Translate only known host stages. No user text, provider errors, or raw IDs
// cross into the panel. Do not raise old failures again on each status poll.
export function activityIssue(counts, previous = {}) {
  const added = (...names) => names.some(k => counts[k] > (previous[k] ?? 0));
  if (added("reply_unconfirmed", "agent_reply_unconfirmed")) return "unconfirmed";
  if (added("task_timeout")) return "timeout";
  if (added("session_busy")) return "busy";
  if (added("input_expired", "reply_not_available")) return "expired";
  if (added("input_failed", "input_unavailable")) return "input";
  if (added("rotation_refused")) return "rotationRefused";
  if (Object.keys(counts).some(k => added(k) && /failed|timeout|denied|unknown|expired|unsafe_session|incomplete_task/.test(k)))
    return "turn";
}

export function describe(channels, rows) {
  expect(rows.length <= channels.length);
  for (const h of rows) {
    const c = channels.find(x => x.key === h.key && path(x) === h.scope);
    expect(c && c.kind === h.kind && h.back === "origin" && !h.observe);
    expect(c.kind === "group" ? h.managedBy === account && h.on === "mention" :
      h.on === "message" && h.name === c.name && !rows.some(x => x !== h && x.session === h.session));
  }
  return channels.map(c => {
    const matches = rows.filter(h => h.key === c.key);
    expect(matches.length === 1 || (!matches.length && c.kind === "group"));
    const h = matches[0];
    return { name: c.name, session: h?.session, version: h?.version, counts: h?.activity?.counts,
      blocked: h?.contextBlocked === true, running: h?.activity?.last === "task_attempted",
      shared: !!h && rows.some(x => x !== h && x.session === h.session) };
  });
}
