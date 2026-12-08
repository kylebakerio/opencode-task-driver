// 0.4.4-c2 (cand-1130) adds one focus option, on by default: twoStepClose. Off, 0.4.4-c2 records exactly what the frozen 0.4.4-c1 build
// records -- every string the model sees, every state file and event (test/script.mjs).
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runScript } from "./script.mjs";
import { C2_OFF } from "./v4-off.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const V044C1 = path.join(HERE, "fixtures/opencode-task-driver-0.4.4-c1.js");
const IMPLS = { src: path.join(HERE, "../src/plugin.js"), dist: path.join(HERE, "../dist/opencode-task-driver.js") };
const OFF_031 = { fileMap: false, testRule: false, requirementsCheck: false };

test("the 0.4.4-c1 fixture is the 0.4.4-c1 build (sha256 pinned)", () => {
  assert.equal(crypto.createHash("sha256").update(fs.readFileSync(V044C1)).digest("hex"), "310049c343816278781726c0feffd53817e1da85591fedc9ad0c6170608aa594");
});

for (const [impl, file] of Object.entries(IMPLS)) {
  for (const delivery of ["prompt", "file"]) {
    for (const [label, extra] of [["0.3.x features on", {}], ["0.3.x features off", OFF_031]]) {
      test(`[${impl}] focus with twoStepClose off, ${label} (delivery ${delivery}): records exactly what 0.4.4-c1 recorded`, async () => {
        const old = await runScript(V044C1, "focus", delivery, extra);
        const cur = await runScript(file, "focus", delivery, { ...extra, ...C2_OFF });
        assert.equal(cur.length, old.length);
        for (let i = 0; i < old.length; i++) assert.deepEqual(cur[i], old[i], `step ${i}: ${old[i][0]}`);
      });
    }
  }
  test(`[${impl}] tasks and enforce are 0.4.4-c1's exactly`, async () => {
    for (const mode of ["tasks", "enforce"]) assert.deepEqual(await runScript(file, mode, "file"), await runScript(V044C1, mode, "file"), mode);
  });
  test(`[${impl}] the defaults differs from 0.4.4-c1 (failing-first for the check above)`, async () => {
    assert.notDeepEqual(await runScript(file, "focus", "file"), await runScript(V044C1, "focus", "file"));
  });
}
