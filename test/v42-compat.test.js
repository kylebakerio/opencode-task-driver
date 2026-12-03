// 0.4.2 (v4.2) adds six focus options, all on by default: doneNotes, notesAnyTask, startGate, leanTools,
// interactiveAnswers, typedFirstMessage. All six off, 0.4.2 records exactly what the frozen 0.4.1 build records --
// every string the model sees, every state file and event (test/script.mjs). interactiveAnswers on its own is inert
// without the interaction-mode key (and with every session "autonomous"); typedFirstMessage on its own changes nothing
// the script sends (it has no synthetic parts): the record then differs from 0.4.1's only in the feature lists.
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runScript } from "./script.mjs";
import { V42_OFF } from "./v4-off.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const V041 = path.join(HERE, "fixtures/opencode-task-driver-0.4.1.js");
const IMPLS = { src: path.join(HERE, "../src/plugin.js"), dist: path.join(HERE, "../dist/opencode-task-driver.js") };
const OFF_031 = { fileMap: false, testRule: false, requirementsCheck: false };
const KEY = Symbol.for("opencode.interaction-mode");

test("the 0.4.1 fixture is the 0.4.1 build (sha256 pinned)", () => {
  const sha = crypto.createHash("sha256").update(fs.readFileSync(V041)).digest("hex");
  assert.equal(sha, "bad0a8e04e939152c00b515c76fa62ef832fc2dd19ed4c7495520ffe44998675");
});

// the record with the feature names of `names` taken out of the loaded event and the state files
function strip(rec, feats, keys) {
  return rec.map(([label, v]) => {
    v = structuredClone(v);
    if (label === "events") for (const e of v) if (Array.isArray(e.features)) e.features = e.features.filter((f) => !feats.includes(f));
    if (label === "state files") for (const s of Object.values(v)) if (s.features) for (const k of keys) delete s.features[k];
    return [label, v];
  });
}

for (const [impl, file] of Object.entries(IMPLS)) {
  for (const delivery of ["prompt", "file"]) {
    for (const [label, extra] of [["0.3.x features on", {}], ["0.3.x features off", OFF_031]]) {
      test(`[${impl}] focus with the six v4.2 options off, ${label} (delivery ${delivery}): records exactly what 0.4.1 recorded`, async () => {
        const old = await runScript(V041, "focus", delivery, extra);
        const cur = await runScript(file, "focus", delivery, { ...extra, ...V42_OFF });
        assert.equal(cur.length, old.length);
        for (let i = 0; i < old.length; i++) assert.deepEqual(cur[i], old[i], `step ${i}: ${old[i][0]}`);
      });
    }
    for (const [label, mode] of [["no key", undefined], ["every session autonomous", "autonomous"], ["an empty Map", null]]) {
      test(`[${impl}] interactiveAnswers + typedFirstMessage on, ${label} (delivery ${delivery}): 0.4.1's record but for the feature lists`, async () => {
        const old = await runScript(V041, "focus", delivery);
        if (mode !== undefined) globalThis[KEY] = new Map(mode ? ["ses_one", "ses_two", "ses_three", "ses_child"].map((s) => [s, mode]) : []);
        try {
          const cur = strip(await runScript(file, "focus", delivery, { ...V42_OFF, interactiveAnswers: true, typedFirstMessage: true }),
            ["interactive-answers", "typed-first-message"], ["interactive_answers", "typed_first_message"]);
          assert.equal(cur.length, old.length);
          for (let i = 0; i < old.length; i++) assert.deepEqual(cur[i], old[i], `step ${i}: ${old[i][0]}`);
        } finally { delete globalThis[KEY]; }
      });
    }
  }
  test(`[${impl}] tasks and enforce are 0.4.1's exactly (the options are focus-only)`, async () => {
    for (const mode of ["tasks", "enforce"]) {
      const old = await runScript(V041, mode, "file");
      const cur = await runScript(file, mode, "file");
      assert.deepEqual(cur, old, mode);
    }
  });
}
