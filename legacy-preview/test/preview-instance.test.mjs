import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { singleAccount } from "../preview/instance.mjs";

test("concurrent launches acquire one gateway slot, duplicate requests focus and exit", async () => {
  const name = randomUUID();
  let focus = 0;
  const take = () => singleAccount(name, () => focus++);
  const launched = await Promise.all([take(), take(), take()]);
  const owners = launched.filter(Boolean);
  try {
    assert.equal(owners.length, 1);
    assert.equal(focus, 2);
    const other = await singleAccount(randomUUID(), () => assert.fail());
    assert.ok(other);
    await other();
  } finally { for (const close of owners) await close() }
  const again = await take();
  assert.ok(again);
  await again();
});
