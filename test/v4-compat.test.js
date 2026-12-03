// 0.4.0 (v4) puts each of its changes behind a focus option, all on by default: implicitTasks (the request is task 1, a new
// message a new task), compactionAnchor (checklist + the task's words + step list after a summary), stepLists (a step
// list per task, one follow-up for an implicit task's open steps) and requestWords (the "request's own words" filing
// texts). With the four off, 0.4.0 records exactly what the frozen 0.3.2 build records -- every string the model sees,
// every state file and event -- with 0.3.x's own features on or off, under either delivery.
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runScript } from "./script.mjs";
import { V4_OFF, V42_OFF } from "./v4-off.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const V032 = path.join(HERE, "fixtures/opencode-task-driver-0.3.2.js");
const IMPLS = { src: path.join(HERE, "../src/plugin.js"), dist: path.join(HERE, "../dist/opencode-task-driver.js") };
const OFF_031 = { fileMap: false, testRule: false, requirementsCheck: false };

test("the 0.3.2 fixture is the 0.3.2 build (sha256 pinned)", () => {
  const sha = crypto.createHash("sha256").update(fs.readFileSync(V032)).digest("hex");
  assert.equal(sha, "81a9e93e047dd8fdfdf1b587e1c82bdafbd469dd6c50daacaaf3e0d0ff8cb8de");
});

for (const [impl, file] of Object.entries(IMPLS)) {
  for (const delivery of ["prompt", "file"]) {
    for (const [label, extra] of [["0.3.x features on", {}], ["0.3.x features off", OFF_031]]) {
      test(`[${impl}] focus with the v4 options off, ${label} (delivery ${delivery}): records exactly what 0.3.2 recorded`, async () => {
        const old = await runScript(V032, "focus", delivery, extra);
        const cur = await runScript(file, "focus", delivery, { ...extra, ...V4_OFF });
        assert.equal(cur.length, old.length);
        for (let i = 0; i < old.length; i++) assert.deepEqual(cur[i], old[i], `step ${i}: ${old[i][0]}`);
      });
    }
    test(`[${impl}] the default (v4 on) does differ from 0.3.2 (delivery ${delivery})`, async () => {
      const old = await runScript(V032, "focus", delivery);
      const cur = await runScript(file, "focus", delivery, V42_OFF);   // 0.4.2: its own options off (its pre-list block has no step-list line)
      const at = (rec, k) => JSON.stringify((rec.find(([x]) => x === k) || [])[1]);
      assert.notEqual(at(cur, "tools"), at(old, "tools"));
      assert.match(at(cur, "tools"), /the request's own words about that problem/);
      assert.match(at(cur, "request: nothing filed"), /keep a short step list in the todo list/);
    });
  }
}
