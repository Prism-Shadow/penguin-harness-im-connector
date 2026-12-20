import test from "node:test";
import assert from "node:assert/strict";
import { admission } from "../preview/admission.mjs";

function sample(load = async () => ["样本文字"]) {
  let n = 0;
  const calls = [];
  const gate = admission({ prepareMedia(items) {
    calls.push("prepared");
    assert.equal(items.length, 1);
    return { kinds: ["file"], async read() { calls.push("read"); return load() } };
  }, allowControl: () => true });
  gate.network(true);
  const source = { kind: "group", openid: "g", senderOpenid: "x", full: true, mentioned: true };
  const pair = () => gate.accept({ ...source, original: true, messageId: String(++n), content: gate.issue("five") });
  const media = options => gate.accept({ ...source, content: "", attachments: [
    { url: "https://media.qq.com/file?secret=synthetic", filename: "private.txt", contentType: "text/plain" },
  ], messageId: String(++n), ...options });
  return { gate, pair, media, calls };
}

test("only an admitted attachment may be read once, and never as a command", async () => {
  const { gate, pair, media, calls } = sample();
  assert.ok(!media());
  assert.ok(!media({ original: true, content: gate.issue("five") }));
  pair();
  for (const options of [{ mentioned: false }, { quoted: "a" }, { media: ["file"] },
    { content: "/pair " + "a".repeat(24) }, { content: "/confirm " + "b".repeat(24) },
    { content: "/new" }, { content: "联接码 " + "a".repeat(24) }, { openid: "other" }])
    assert.ok(!media(options));
  assert.deepEqual(calls, []);
  const incoming = media({ original: true });
  assert.equal(incoming.event.original, false);
  assert.deepEqual(incoming.event.media, ["file"]);
  assert.doesNotMatch(JSON.stringify(incoming), /secret|private\.txt|样本文字/);
  assert.deepEqual(calls, ["prepared"]);
  const first = incoming.read();
  await assert.rejects(incoming.read(), /media_denied/);
  assert.deepEqual(await first, ["样本文字"]);
  assert.deepEqual(calls, ["prepared", "read"]);
});

test("pause, re-pair, credential text and reader mismatch fail closed", async () => {
  const { gate, pair, media } = sample();
  pair();
  const paused = media();
  gate.pause("five", true);
  assert.ok(!media());
  gate.pause("five", false);
  await assert.rejects(paused.read(), /media_denied/);
  const interrupted = media().read();
  gate.revoke("five");
  pair();
  await assert.rejects(interrupted, /media_denied/);
  for (const parts of [[], ["a", "b"], [true], ["x".repeat(32769)], ["联接码 " + "c".repeat(24)]]) {
    const row = sample(async () => parts);
    row.pair();
    await assert.rejects(row.media().read(), /media_denied/);
  }
});
