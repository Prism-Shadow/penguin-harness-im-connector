import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { previewAdapter } from "../scripts/preview-web.mjs";

const root = resolve("test-penguin");
const chat = "library/session/src/web/chat/";
const files = {
  "packages/web/src/lib/amsp/stream-model.ts":
    'export interface UserTextItem {\n}\nmodel.items.push({\n          kind: "user_text",\n          id: nextId(model),\n          text: p.text,\n});',
  [chat + "message-item.tsx"]: 'case "user_text": {',
  [chat + "input-history.ts"]: 'if (item.sender === "harness") continue;',
  [chat + "stopped-turn.ts"]: 'if (item.kind === "user_image") {',
};

test("desktop adapter stops on missing, moved or duplicated chat sources", () => {
  const plugin = previewAdapter(root);
  assert.throws(() => plugin.generateBundle(), /missing QQ preview view/);
  assert.equal(plugin.transform("unmodified", resolve(root, "unrelated.tsx")), undefined);
  for (const [file, contents] of Object.entries(files)) {
    const path = resolve(root, file);
    assert.throws(() => plugin.transform("unrelated", path), /review preview web adapter/);
    assert.throws(() => plugin.transform(contents + contents, path), /review preview web adapter/);
  }
});

test("trial web compiles a presentation-only user item and skips QQ drafts", () => {
  const plugin = previewAdapter(root);
  const out = Object.entries(files).map(([file, source]) =>
    plugin.transform(source.replaceAll("\n", "\r\n"), resolve(root, file)));
  plugin.generateBundle();
  assert.match(out[0], /qqBubble\(model, p\)/);
  assert.doesNotMatch(out[0], /p\.text\s*=/);
  assert.match(out[1], /copyText: body/);
  assert.match(out[1], /followingImages\.map\(routedUrl\)/);
  assert.doesNotMatch(out[1], /dangerouslySetInnerHTML|parseSkills|splitAttachments|innerHTML/);
  assert.match(out[2], /item\.qq \|\| item\.sender/);
  assert.match(out[3], /item\.qq\) return null/);
});
