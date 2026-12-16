// 0.4.4-cb3 (candidate B3, cand-1203b3; Kyle 12-03) is 0.4.4-cb2 plus one option, todoBeforeWrite (on unless the todo option is). Off, it records
// exactly what the frozen 0.4.4-cb2 build records -- every string the model sees, every state file and event (test/script.mjs) -- and the
// loaded features are B2's. What it does on: test/cb3-plugin.test.js.
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runScript } from "./script.mjs";
import { CB3_OFF } from "./v4-off.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CB2 = path.join(HERE, "fixtures/opencode-task-driver-0.4.4-cb2.js");
const IMPLS = { src: path.join(HERE, "../src/plugin.js"), dist: path.join(HERE, "../dist/opencode-task-driver.js") };
const OFF_031 = { fileMap: false, testRule: false, requirementsCheck: false };

test("the 0.4.4-cb2 fixture is candidate B2's build (sha256 pinned)", () => {
  assert.equal(crypto.createHash("sha256").update(fs.readFileSync(CB2)).digest("hex"), "8df830f5c454f1aa96334be5025c768211dd39933d1eee66ab2bd158abd9e52c");
});

for (const [impl, file] of Object.entries(IMPLS)) {
  for (const delivery of ["prompt", "file"]) {
    for (const [label, extra] of [["defaults", {}], ["0.3.x features off", OFF_031], ["planLine off", { planLine: false }], ["singleCheck on", { singleCheck: true }],
                                  ["shortClose off", { shortClose: false }], ["todo on", { todo: true }], ["0.4.3-2's values", { todo: true, hideTools: false, singleInert: false, shortBash: false, twoStepClose: false, planLine: false, shortClose: false }]]) {
      test(`[${impl}] focus with todoBeforeWrite off, ${label} (delivery ${delivery}): records exactly what 0.4.4-cb2 recorded`, async () => {
        const old = await runScript(CB2, "focus", delivery, extra);
        const cur = await runScript(file, "focus", delivery, { ...extra, ...CB3_OFF });
        assert.equal(cur.length, old.length);
        for (let i = 0; i < old.length; i++) assert.deepEqual(cur[i], old[i], `step ${i}: ${old[i][0]}`);
      });
    }
  }
  test(`[${impl}] the todo option on: todoBeforeWrite has nothing to add, the same record either way`, async () => {
    for (const delivery of ["prompt", "file"]) assert.deepEqual(await runScript(file, "focus", delivery, { todo: true, edgeCheck: false, improveCheck: false, continueLast: false, multiTurnReset: false, directPath: false, dividerSplit: false, resumeFrame: false, collectedClose: false, plainToolDesc: false }), await runScript(CB2, "focus", delivery, { todo: true }), delivery);
  });
  test(`[${impl}] tasks and enforce are 0.4.4-cb2's exactly`, async () => {
    for (const mode of ["tasks", "enforce"]) assert.deepEqual(await runScript(file, mode, "file"), await runScript(CB2, mode, "file"), mode);
  });
}
