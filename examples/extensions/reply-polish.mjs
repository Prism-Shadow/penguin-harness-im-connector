/**
 * World 扩展插件：出站脱敏修饰与投递审计（对标 AstrNa 运行时出站修饰器）
 *
 * 能力特性：
 * - `onBeforeSend`：
 *   1. 严格拦截包含 `[INTERNAL_DRAFT]` 标记的内部草稿，禁止外发
 *   2. 自动脱敏中国大陆手机号（`13912345678` -> `139****5678`）与 `sk-...` API Key（-> `[REDACTED_KEY]`）
 *   3. 可选追加由 `ctx.kv.get("footer")` 配置的签名页脚
 * - `onAfterSend`：累加 `stats:delivered_count` 投递计数器用于审计核验
 */

const INTERNAL_DRAFT_MARKER = "[INTERNAL_DRAFT]";
const CN_MOBILE_RE = /(?<!\d)(1[3-9]\d)\d{4}(\d{4})(?!\d)/g;
const API_KEY_RE = /sk-[A-Za-z0-9]{12,}/g;

async function resolveFooter(ctx) {
  const scoped = await ctx.kv.get("footer");
  const raw =
    typeof scoped === "string" && scoped.trim()
      ? scoped.trim()
      : await ctx.kv.get("footer", "*");
  return typeof raw === "string" && raw.trim() ? raw.trim() : "";
}

export default {
  name: "reply-polish",
  title: "出站脱敏修饰与投递审计",
  version: "1.0.0",
  description: "拦截内部草稿、自动脱敏手机号与 API Key、支持可选页脚签名，并记录出站送达统计。",

  async onBeforeSend(payload, ctx) {
    const original = typeof payload?.text === "string" ? payload.text : "";

    if (original.includes(INTERNAL_DRAFT_MARKER)) {
      return { action: "drop", reason: "internal_draft_blocked" };
    }

    let polished = original
      .replace(CN_MOBILE_RE, "$1****$2")
      .replace(API_KEY_RE, "[REDACTED_KEY]");

    const footer = await resolveFooter(ctx);
    if (footer && !polished.endsWith(footer)) {
      polished = `${polished}\n${footer}`;
    }

    if (polished !== original) {
      return {
        action: "modify",
        textOverride: polished,
        reason: "reply_polished",
      };
    }

    return { action: "next" };
  },

  async onAfterSend(_receipt, ctx) {
    const current = Number((await ctx.kv.get("stats:delivered_count")) || 0);
    await ctx.kv.set("stats:delivered_count", current + 1);
    return { action: "next" };
  },
};
