// 0.4.2.1 (v4.2.1) adds two focus options, both on by default: taskWording and fileFirst. Both off, 0.4.2.1 records
// exactly what the frozen 0.4.2 build records -- every string the model sees, every state file and event (test/script.mjs).
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runScript } from "./script.mjs";
import { V421_OFF } from "./v4-off.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const V042 = path.join(HERE, "fixtures/opencode-task-driver-0.4.2.js");
const IMPLS = { src: path.join(HERE, "../src/plugin.js"), dist: path.join(HERE, "../dist/opencode-task-driver.js") };
const OFF_031 = { fileMap: false, testRule: false, requirementsCheck: false };

test("the 0.4.2 fixture is the 0.4.2 build (sha256 pinned)", () => {
  const sha = crypto.createHash("sha256").update(fs.readFileSync(V042)).digest("hex");
  assert.equal(sha, "34faa56d695c973c9e7d55b53d6b20d42718efa24724a6d41a4edb038efe40d0");
});

for (const [impl, file] of Object.entries(IMPLS)) {
  for (const delivery of ["prompt", "file"]) {
    for (const [label, extra] of [["0.3.x features on", {}], ["0.3.x features off", OFF_031]]) {
      test(`[${impl}] focus with the two v4.2.1 options off, ${label} (delivery ${delivery}): records exactly what 0.4.2 recorded`, async () => {
        const old = await runScript(V042, "focus", delivery, extra);
        const cur = await runScript(file, "focus", delivery, { ...extra, ...V421_OFF });
        assert.equal(cur.length, old.length);
        for (let i = 0; i < old.length; i++) assert.deepEqual(cur[i], old[i], `step ${i}: ${old[i][0]}`);
      });
    }
  }
  test(`[${impl}] tasks and enforce are 0.4.2's exactly (the options are focus-only)`, async () => {
    for (const mode of ["tasks", "enforce"]) {
      const old = await runScript(V042, mode, "file");
      const cur = await runScript(file, mode, "file");
      assert.deepEqual(cur, old, mode);
    }
  });
}
