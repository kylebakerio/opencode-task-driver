// 0.4.4-c1 (cand-1129) adds four focus options: todo (off by default), hideTools, singleInert, shortBash. At 0.4.3-2 values, 0.4.4-c1 records exactly what the frozen 0.4.3-2 build
// records -- every string the model sees, every state file and event (test/script.mjs).
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runScript } from "./script.mjs";
import { C1_OFF } from "./v4-off.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const V0432 = path.join(HERE, "fixtures/opencode-task-driver-0.4.3-2.js");
const IMPLS = { src: path.join(HERE, "../src/plugin.js"), dist: path.join(HERE, "../dist/opencode-task-driver.js") };
const OFF_031 = { fileMap: false, testRule: false, requirementsCheck: false };

test("the 0.4.3-2 fixture is the 0.4.3-2 build (sha256 pinned)", () => {
  assert.equal(crypto.createHash("sha256").update(fs.readFileSync(V0432)).digest("hex"), "9dfaad443ce8e9c46cf1a07511625c957010c5dc62052fd642423c88566eb673");
});

for (const [impl, file] of Object.entries(IMPLS)) {
  for (const delivery of ["prompt", "file"]) {
    for (const [label, extra] of [["0.3.x features on", {}], ["0.3.x features off", OFF_031]]) {
      test(`[${impl}] focus with the 0.4.3-2 values, ${label} (delivery ${delivery}): records exactly what 0.4.3-2 recorded`, async () => {
        const old = await runScript(V0432, "focus", delivery, extra);
        const cur = await runScript(file, "focus", delivery, { ...extra, ...C1_OFF });
        assert.equal(cur.length, old.length);
        for (let i = 0; i < old.length; i++) assert.deepEqual(cur[i], old[i], `step ${i}: ${old[i][0]}`);
      });
    }
  }
  test(`[${impl}] tasks and enforce are 0.4.3-2's exactly`, async () => {
    for (const mode of ["tasks", "enforce"]) assert.deepEqual(await runScript(file, mode, "file"), await runScript(V0432, mode, "file"), mode);
  });
  test(`[${impl}] the defaults differs from 0.4.3-2 (failing-first for the check above)`, async () => {
    assert.notDeepEqual(await runScript(file, "focus", "file"), await runScript(V0432, "focus", "file"));
  });
}
