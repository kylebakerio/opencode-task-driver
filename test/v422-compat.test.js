// 0.4.2-3 (v4.2.2) adds one focus option, on by default: finalReport. Off, 0.4.2-3 records exactly what the frozen 0.4.2-2
// build records -- every string the model sees, every state file and event (test/script.mjs).
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runScript } from "./script.mjs";
import { V422_OFF } from "./v4-off.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const V0422_2 = path.join(HERE, "fixtures/opencode-task-driver-0.4.2-2.js");
const IMPLS = { src: path.join(HERE, "../src/plugin.js"), dist: path.join(HERE, "../dist/opencode-task-driver.js") };
const OFF_031 = { fileMap: false, testRule: false, requirementsCheck: false };

test("the 0.4.2-2 fixture is the 0.4.2-2 build (sha256 pinned)", () => {
  const sha = crypto.createHash("sha256").update(fs.readFileSync(V0422_2)).digest("hex");
  assert.equal(sha, "e182a1e7bb05f317d80e1106c97c354ae2c5467bff76cd75679a09911fe31cc4");
});

for (const [impl, file] of Object.entries(IMPLS)) {
  for (const delivery of ["prompt", "file"]) {
    for (const [label, extra] of [["0.3.x features on", {}], ["0.3.x features off", OFF_031]]) {
      test(`[${impl}] focus with finalReport off, ${label} (delivery ${delivery}): records exactly what 0.4.2-2 recorded`, async () => {
        const old = await runScript(V0422_2, "focus", delivery, extra);
        const cur = await runScript(file, "focus", delivery, { ...extra, ...V422_OFF });
        assert.equal(cur.length, old.length);
        for (let i = 0; i < old.length; i++) assert.deepEqual(cur[i], old[i], `step ${i}: ${old[i][0]}`);
      });
    }
  }
  test(`[${impl}] tasks and enforce are 0.4.2-2's exactly (the option is focus-only)`, async () => {
    for (const mode of ["tasks", "enforce"]) {
      const old = await runScript(V0422_2, mode, "file");
      const cur = await runScript(file, mode, "file");
      assert.deepEqual(cur, old, mode);
    }
  });
  test(`[${impl}] finalReport ON differs from 0.4.2-2 (failing-first for the check above: the option is not inert)`, async () => {
    const old = await runScript(V0422_2, "focus", "file");
    const cur = await runScript(file, "focus", "file");
    assert.notDeepEqual(cur, old);
  });
}
