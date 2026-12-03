// 0.4.1 (v4.1) adds one focus option, plannerNotes (on by default): file_tasks' items take an optional `notes` field,
// shown labelled in its own task's context. Off, 0.4.1 records exactly what the frozen 0.4.0 build records -- every
// string the model sees, every state file and event. On, with no notes filed (test/script.mjs files none), the record
// differs from 0.4.0's in exactly three places: the file_tasks definition (one sentence, the notes field), the loaded
// event's feature list and the state's feature keys. Under either delivery, with 0.3.x's features on or off.
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runScript } from "./script.mjs";
import { V42_OFF } from "./v4-off.mjs";   // 0.4.2: its own options off (then 0.4.1 exactly: test/v42-compat.test.js)

const HERE = path.dirname(fileURLToPath(import.meta.url));
const V040 = path.join(HERE, "fixtures/opencode-task-driver-0.4.0.js");
const IMPLS = { src: path.join(HERE, "../src/plugin.js"), dist: path.join(HERE, "../dist/opencode-task-driver.js") };
const OFF_031 = { fileMap: false, testRule: false, requirementsCheck: false };
const SENTENCE = " A task can also carry notes on what you saw in the code for it.";

test("the 0.4.0 fixture is the 0.4.0 build (sha256 pinned)", () => {
  const sha = crypto.createHash("sha256").update(fs.readFileSync(V040)).digest("hex");
  assert.equal(sha, "3e7dc2a5853f8aec2b53ab324dd29c1c640455315d5c9fd560354564dc968b4a");
});

// the record with the three documented differences taken out; n counts what was taken out
function strip(rec, n) {
  return rec.map(([label, v]) => {
    v = structuredClone(v);
    if (label === "tools" && v && v.file_tasks) {
      const ft = v.file_tasks;
      if (ft.description.includes(SENTENCE)) { ft.description = ft.description.replace(SENTENCE, ""); n.sentence++; }
      const props = ft.args.tasks.items.properties;
      if (props.notes) { delete props.notes; n.field++; }
    }
    if (label === "events") for (const e of v) if (Array.isArray(e.features) && e.features.includes("planner-notes")) { e.features = e.features.filter((f) => f !== "planner-notes"); n.features++; }
    if (label === "state files") for (const s of Object.values(v)) if (s.features && "planner_notes" in s.features) { delete s.features.planner_notes; n.state++; }
    return [label, v];
  });
}

for (const [impl, file] of Object.entries(IMPLS)) {
  for (const delivery of ["prompt", "file"]) {
    for (const [label, extra] of [["0.3.x features on", {}], ["0.3.x features off", OFF_031]]) {
      test(`[${impl}] focus with plannerNotes off, ${label} (delivery ${delivery}): records exactly what 0.4.0 recorded`, async () => {
        const old = await runScript(V040, "focus", delivery, extra);
        const cur = await runScript(file, "focus", delivery, { ...extra, ...V42_OFF, plannerNotes: false });
        assert.equal(cur.length, old.length);
        for (let i = 0; i < old.length; i++) assert.deepEqual(cur[i], old[i], `step ${i}: ${old[i][0]}`);
      });
      test(`[${impl}] focus by default, ${label} (delivery ${delivery}): 0.4.0's record but for the file_tasks definition and the feature lists`, async () => {
        const old = await runScript(V040, "focus", delivery, extra);
        const n = { sentence: 0, field: 0, features: 0, state: 0 };
        const cur = strip(await runScript(file, "focus", delivery, { ...extra, ...V42_OFF }), n);
        assert.ok(n.sentence === 1 && n.field === 1 && n.features === 1 && n.state >= 3, JSON.stringify(n));
        assert.equal(cur.length, old.length);
        for (let i = 0; i < old.length; i++) assert.deepEqual(cur[i], old[i], `step ${i}: ${old[i][0]}`);
      });
    }
  }
  test(`[${impl}] tasks and enforce are 0.4.0's exactly (the option is focus-only)`, async () => {
    for (const mode of ["tasks", "enforce"]) {
      const old = await runScript(V040, mode, "file");
      const cur = await runScript(file, mode, "file");
      assert.deepEqual(cur, old, mode);
    }
  });
}
