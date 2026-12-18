// A view of the preview Agent's own user records. Do not use a badge, a
// sender number, or any part of this UI-only projection to authorize a call.
const rooms = new Map([["qq1/dm", "私聊"], ["qq1/four", "4 人群"], ["qq1/five", "5 人群"]]);
const ids = /^[a-f0-9]{64}$/;
const isId = s => typeof s === "string" && ids.test(s);
const members = new WeakMap();

function caption(model, origin, sender) {
  const room = rooms.get(origin.scope);
  if (origin.kind === "private") return room;
  // Number speakers in order of appearance within the loaded conversation.
  // No cross-group identity linking and no persistent nickname database.
  if (!members.has(model)) members.set(model, new Map());
  const scopes = members.get(model);
  if (!scopes.has(origin.scopeId)) scopes.set(origin.scopeId, new Map());
  const people = scopes.get(origin.scopeId);
  if (!people.has(sender)) people.set(sender, people.size + 1);
  return room + " · 成员 " + people.get(sender);
}

function describe(a) {
  if (!a || typeof a.content !== "string" || a.content.length > 32768) return;
  const unavailable = a.content === "内容不可用，请勿猜测";
  if (a.kind === "voice") {
    if (Object.keys(a).length !== 4 || typeof a.note !== "string" ||
        !["platform_asr", "unavailable"].includes(a.transcript)) return;
    return a.transcript === "platform_asr"
      ? { label: "语音 · QQ 参考转写", text: a.content }
      : { label: "语音 · 未提供转写" };
  }
  if (Object.keys(a).length !== 2) return;
  if (a.kind === "image") return { label: unavailable ? "图片 · 未读取" : "图片" };
  if (a.kind === "file") return unavailable ? { label: "文本文件 · 未读取" }
    : { label: "文本文件", text: a.content };
  if (a.kind === "unsupported") return { label: "附件 · 暂不支持" };
}

// Consume exactly one Connector envelope. Never interpret the inner text as
// Markdown, a host marker, an image path, a second envelope or a command.
export function qqBubble(model, p) {
  // Four 32 KiB attachments plus the caption, including JSON escape expansion.
  if (model.nested || !/[\\/]agents[\\/]ema_qq[\\/]agent_state[\\/]?$/.test(model.agentState ?? "") ||
      p.role !== "user" || p.type !== "text" || p.sender !== undefined ||
      typeof p.text !== "string" || p.text.length > 850000 || !p.text.startsWith('{"origin":{')) return;
  let packet;
  try { packet = JSON.parse(p.text) } catch { return }
  const { origin, sender, text, attachments } = packet;
  if (!origin || !rooms.has(origin.scope) || !isId(origin.scopeId) || !isId(origin.eventId) || !isId(sender) ||
      typeof text !== "string" || text.length > 4000) return;
  const group = origin.scope !== "qq1/dm";
  const { scope, scopeId, eventId, kind, mentioned } = origin;
  if (kind !== (group ? "group" : "private") || mentioned !== group) return;
  if (attachments !== undefined && (!Array.isArray(attachments) || !attachments.length || attachments.length > 4)) return;
  if (JSON.stringify({ origin: { scope, scopeId, eventId, kind, mentioned }, sender, text, attachments }) !== p.text) return;
  const media = (attachments ?? []).map(describe);
  if (media.some(x => !x) || (!text && !media.length)) return;
  const label = caption(model, origin, sender);
  return { label, body: text, media };
}
