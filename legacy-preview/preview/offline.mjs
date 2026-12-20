// Exercise the actual MMSP request emitted by Penguin. No real credentials,
// no transcript forwarding and no substitute or reduced list of tools.
import { createServer } from "node:http";
import { offlineRelay } from "./continuity.mjs";
import { randomBytes } from "node:crypto";
import { once } from "node:events";

const expect = (ok, code) => { if (!ok) throw Error(code) };
const names = ["rotate_current", "inspect_current", "reply_current", "list_bindings",
  "propose_bindings", "create_report", "send_artifact"].map(n => "mcp__world__" + n);
const data = packet => "data: " + JSON.stringify(packet) + "\n\n";
function respond({ config, messages }, id, icon) {
  expect(config.tools?.length === names.length && names.every(n => config.tools.some(t => t.name === n)), "tools");
  expect(!JSON.stringify(config.tools).includes('"uniqueItems":'), "unsupported_schema");
  const index = messages.findLastIndex(m => m.role === "user" &&
    m.content_items?.some(i => i.type === "text.done" && i.text?.includes('"origin"')));
  expect(index >= 0, "no_input");
  const source = messages[index].content_items.find(i => i.type === "text.done" && i.text.includes('"origin"')).text;
  const { origin, text, attachments } = JSON.parse(source.slice(source.indexOf("{"), source.lastIndexOf("}") + 1));
  const results = messages.slice(index + 1).flatMap(m => m.content_items.filter(i => i.type === "tool_result.done"));
  const tool = (name, args = {}) => ({ type: "tool_call.done", name: "mcp__world__" + name,
    tool_call_id: "mock_" + id, arguments: JSON.stringify({ event: origin.eventId, ...args }) });
  const answer = text => ({ type: "text.done", text });
  if (attachments?.length) {
    expect(!JSON.stringify(messages[index]).includes("fixture_ticket"), "media_address_leak");
    if (origin.kind === "private") {
      const image = messages[index].content_items.find(i => i.type === "image_url.done");
      expect(image?.image_url === "data:image/png;base64," + icon.toString("base64"), "image_mismatch");
      expect(attachments.length === 2 && attachments[0].kind === "image" && attachments[1].kind === "file" &&
        attachments[1].content === "本次代号 Z82", "file_mismatch");
      return answer("Z82");
    }
    expect(attachments.length === 1 && attachments[0].kind === "voice", "voice_mismatch");
    const first = attachments[0];
    if (first.transcript === "platform_asr") {
      expect(first.content === "本次代号 V83", "asr_mismatch");
      return answer("V83");
    }
    expect(first.transcript === "unavailable" && first.note.includes("补充文字"), "asr_missing");
    return answer("V00");
  }
  if (/^只回复 [A-Z][0-9]{2}$/.test(text)) return answer(text.slice(-3));
  const result = offlineRelay(text, messages);
  if (result !== undefined) return answer(result);
  if (text === "我们重新开个对话吧") {
    if (!results.length) return tool("rotate_current");
    return answer(results[0].text?.includes('"rotated"') ? "已处理" : "这次重开没有获准。请由已获授权的本群配对人发起。");
  }
  if (text.includes("共用一个新会话") || text.includes("拆分为独立的新会话")) {
    expect(origin.kind === "private", "private_only");
    if (!results.length) return tool("list_bindings");
    if (results.length === 1) {
      const { bindings } = JSON.parse(results[0].text);
      expect(bindings.map(b => b.scope).sort().join() === "qq1/five,qq1/four", "wrong_groups");
      return tool("propose_bindings", { names: bindings.map(b => b.name), mode: text.includes("拆分") ? "split" : "share" });
    }
    return answer("此处必须替换为宿主预览");
  }
  throw Error("unexpected_case");
}

export async function offline(icon) {
  const secret = randomBytes(24).toString("hex");
  let failure, count = 0;
  const server = createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/v1/stream" || req.headers.authorization !== "Bearer " + secret)
      return res.writeHead(403).end();
    try {
      expect(++count <= 56, "request_limit");
      const parts = [];
      let size = 0;
      for await (const part of req) {
        expect((size += part.length) <= 4 * 1024 * 1024, "request_size");
        parts.push(part);
      }
      const response = respond(JSON.parse(Buffer.concat(parts).toString("utf8")), count, icon);
      const delta = data({ role: "assistant", event_type: "delta", content_items: [response],
        finish_reason: null, usage_metadata: null });
      const end = data({ role: "assistant", event_type: "stop", content_items: [],
        finish_reason: response.type === "text.done" ? "stop" : "tool_call",
        usage_metadata: { prompt_tokens: 3, response_tokens: 2, thoughts_tokens: 0, cached_tokens: null } });
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(delta + end + "data: [DONE]\n\n");
    } catch (e) {
      failure ??= Error(/^[a-z_]+$/.test(e.message) ? e.message : "invalid_fixture");
      res.writeHead(400).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const model = { provider: "lab", model_id: "offline" };
  return {
    config: { default_model: model, models: [{ ...model, context_window: 32000 }], providers: {
      lab: { client_type: "mmsp", api_key: secret, base_url: "http://127.0.0.1:" + server.address().port + "/v1" },
    } },
    check() { if (failure) throw failure },
    close() { server.closeAllConnections(); server.close() },
  };
}
