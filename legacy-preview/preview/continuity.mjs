import { randomInt } from "node:crypto";

// The three probes have identical text. Only the history actually delivered
// to a particular Session should determine whether an answer is possible.
export function relay(start = randomInt(23, 89), add = randomInt(3, 10)) {
  const seed = "两群共用的接力题，本轮起点为 " + start + "。两群可接力计算。只回复已记下。";
  const next = "接力题的中间值等于起点加 " + add + "。两群可共用，直接回复中间值，不知道就回未知。";
  const ask = "联调接力题，中间值乘以 2 是多少？只回复数字，不知道就回未知。";
  const answer = String((start + add) * 2);
  return {
    shared: [
      ["seed", "four", seed, "已记下", "memberA"],
      ["forward", "five", next, String(start + add), "memberB"],
      ["return", "four", ask, answer, "owner"],
      ["private", "dm", ask, "未知", "dm"],
    ],
    rotated: [
      ["fresh", "four", ask, "未知", "owner"],
      ["retained", "five", ask, answer, "memberB"],
    ],
    restored: [["restored", "five", ask, "未知", "memberB"]],
    seed,
  };
}

// A transport fixture, not a model score. Read the arithmetic operands from
// the MMSP user messages alone. Do not look up the room or the expected phase.
export function offlineRelay(text, messages) {
  if (!text.includes("接力题")) return;
  const history = messages.filter(m => m.role === "user")
    .flatMap(m => m.content_items.filter(p => p.type === "text.done").map(p => p.text)).join("\n");
  const start = history.match(/本轮起点为 (\d+)。/)?.[1];
  if (text.includes("本轮起点为")) return start ? "已记下" : "未知";
  const add = history.match(/中间值等于起点加 (\d+)。/)?.[1];
  if (!start || !add) return "未知";
  const value = Number(start) + Number(add);
  return String(text.includes("中间值乘以") ? 2 * value : value);
}

export function score(expected, raw) {
  const value = raw.trim().replace(/[。.!！]$/, "");
  if (value === expected) return "pass";
  if (expected === "未知" && /^\d+$/.test(value)) return "unexpected_number";
  return value === "未知" ? "missed_context" : "unexpected_answer";
}
