import { createHash } from "node:crypto";

const titles = {
  share: "以下群将共用一个新会话，后续对话可跨群影响回答。",
  split: "以下群将拆分，每个群各用一个独立的新会话。",
};
const warning = "只变更以上群。旧会话保留历史，历史不会转入新会话。";
const instruction = "请在 5 分钟内于本私聊直接发送 ";
const hash = text => createHash("sha256").update(text).digest("hex");
const command = text => /\/confirm [a-f0-9]{24}$/.exec(text)?.[0];

// A model cannot mint a confirmation. Require the exact host preview for
// both live bindings. The real commit still goes through Proposals.confirm.
export function checkReview(text, rows, permission) {
  const code = command(text);
  if (!code || permission?.role !== "steward" || permission.state !== "granted") return;
  const groups = rows.filter(r => r.kind === "group").sort((a, b) => a.name < b.name ? -1 : 1);
  if (groups.length !== 2 || !["four", "five"].every(n => groups.some(g => g.scope === "qq1/" + n))) return;
  const sessions = [...new Set(groups.map(g => g.session))];
  const mode = Object.keys(titles).find(k => text.startsWith(titles[k]));
  if (!mode || (mode === "split" && sessions.length !== 1)) return;
  const details = groups.map(g => g.name + "（" + g.scope + "，版本 " + g.version +
    "，当前会话 " + (sessions.indexOf(g.session) + 1) + "）");
  if (text !== [titles[mode], ...details, warning, instruction + code].join("\n")) return;
  // Internal auto_* names have no meaning to QQ users. Keep membership,
  // existing session equivalence, versions and the explicit history warning.
  const labels = groups.map((g, i) => details[i].replace(g.name + "（" + g.scope,
    (g.scope === "qq1/four" ? "4 人群" : "5 人群") + "（当前挂载"));
  return { ticket: permission.ticket, mode, text: [titles[mode], ...labels, warning, instruction + code].join("\n") };
}

// Retain only a digest, after QQ acknowledged the private preview. A later
// preview supersedes the previous one even within the same five minutes.
export function reviews(currentTicket, now = Date.now) {
  let last;
  function valid() {
    return !!last && last.ticket === currentTicket() && now() >= last.at && now() < last.at + 300000;
  }
  return {
    clear() { last = undefined },
    delivered({ ticket, text, mode }) {
      const proof = command(text);
      last = proof && ticket && ticket === currentTicket() ? { ticket, mode, proof: hash(proof), at: now() } : undefined;
    },
    consume(text) {
      if (!valid() || last.proof !== hash(text)) return false;
      last = undefined;
      return true;
    },
    status() { if (valid()) return { mode: last.mode, until: last.at + 300000 } },
  };
}
