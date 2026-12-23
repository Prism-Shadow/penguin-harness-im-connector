/**
 * World 扩展插件：实时天气查询（对标 AstrBot 天气查询插件）
 *
 * 能力特性：
 * - 零 Token 处理 `/天气 <城市>`（别名 `/weather`、`/tq`）
 * - 默认调用 `https://wttr.in/<city>?format=j1`，并支持通过 `ctx.kv.get("api_base")` 覆盖接口地址以便离线/本地确定性测试
 * - 受限模式（`mode: "restricted"`）下优雅捕获 `EXTENSION_RESTRICTED_NETWORK` 并给出清晰的中文提示
 */

const DEFAULT_WEATHER_API_BASE = "https://wttr.in";

function isWeatherCommand(rawName) {
  const verb = String(rawName || "").trim().toLowerCase();
  return verb === "天气" || verb === "weather" || verb === "tq";
}

function readFirstValue(arr) {
  if (!Array.isArray(arr) || arr.length === 0) return "";
  const first = arr[0];
  return first && typeof first.value === "string" ? first.value.trim() : "";
}

async function resolveApiBase(ctx) {
  const scopedBase = await ctx.kv.get("api_base");
  const base =
    typeof scopedBase === "string" && scopedBase.trim()
      ? scopedBase.trim()
      : await ctx.kv.get("api_base", "*");
  if (typeof base === "string" && base.trim()) {
    return base.trim().replace(/\/+$/, "");
  }
  return DEFAULT_WEATHER_API_BASE;
}

export default {
  name: "weather-query",
  title: "实时天气查询",
  version: "1.0.0",
  description: "零 Token 查询城市实时天气（温度、天气状况、湿度、风速），支持受限模式网络隔离提示。",
  commands: [
    {
      name: "天气",
      aliases: ["weather", "tq"],
      usage: "/天气 <城市>",
      description: "查询指定城市的实时天气信息",
      permission: "anyone",
    },
  ],

  async onCommand(cmd, ctx) {
    if (!isWeatherCommand(cmd.name)) {
      return { action: "next" };
    }

    const city = String(
      cmd.rawArgs || (Array.isArray(cmd.args) ? cmd.args.join(" ") : ""),
    ).trim();
    if (!city) {
      return ctx.reply("🌤️ 请提供要查询的城市名称，用法：/天气 <城市>（例如：/天气 北京 或 /weather Tokyo）。", {
        reason: "weather_missing_city",
      });
    }

    const apiBase = await resolveApiBase(ctx);
    const url = `${apiBase}/${encodeURIComponent(city)}?format=j1`;

    let response;
    try {
      response = await ctx.fetch(url, {
        headers: {
          Accept: "application/json",
          "User-Agent": "penguin-world-weather/1.0",
        },
      });
    } catch (err) {
      const msg = err && err.message ? String(err.message) : String(err);
      if (msg.includes("EXTENSION_RESTRICTED_NETWORK")) {
        return ctx.reply(
          "🔒 当前「实时天气查询」扩展处于受限模式（restricted），已禁止访问外网接口（EXTENSION_RESTRICTED_NETWORK）。如需查询天气，请在控制台将该扩展切换为标准模式。",
          { reason: "weather_restricted_network" },
        );
      }
      return ctx.reply(`⚠️ 查询「${city}」天气失败：网络请求异常（${msg.slice(0, 120)}）。`, {
        reason: "weather_fetch_error",
      });
    }

    if (!response || !response.ok) {
      const status = response ? response.status : "unknown";
      return ctx.reply(`⚠️ 查询「${city}」天气失败：天气服务返回异常状态码（HTTP ${status}）。`, {
        reason: "weather_http_error",
      });
    }

    let payload;
    try {
      payload = await response.json();
    } catch {
      return ctx.reply(`⚠️ 天气接口返回内容无法解析，请稍后重试「/天气 ${city}」。`, {
        reason: "weather_parse_error",
      });
    }

    const current = Array.isArray(payload?.current_condition) ? payload.current_condition[0] : null;
    if (!current || typeof current !== "object") {
      return ctx.reply(`⚠️ 未找到「${city}」的实时天气数据，请检查城市名称是否正确。`, {
        reason: "weather_no_data",
      });
    }

    const areaName = readFirstValue(payload?.nearest_area?.[0]?.areaName) || city;
    const desc =
      readFirstValue(current.lang_zh) ||
      readFirstValue(current.weatherDesc) ||
      "晴朗";
    const tempC = current.temp_C ?? "--";
    const feelsLikeC = current.FeelsLikeC;
    const humidity = current.humidity ?? "--";
    const windKmph = current.windspeedKmph ?? "--";
    const windDir = typeof current.winddir16Point === "string" && current.winddir16Point.trim()
      ? ` ${current.winddir16Point.trim()}`
      : "";

    const tempLine =
      feelsLikeC !== undefined && feelsLikeC !== null && String(feelsLikeC) !== ""
        ? `${tempC}°C（体感 ${feelsLikeC}°C）`
        : `${tempC}°C`;

    return ctx.reply(
      [
        `🌤️ ${areaName} 实时天气`,
        `• 天气状况：${desc}`,
        `• 当前温度：${tempLine}`,
        `• 相对湿度：${humidity}%`,
        `• 风速风向：${windKmph} km/h${windDir}`,
      ].join("\n"),
      { reason: "weather_query_ok" },
    );
  },
};
