// 0.3.2 (v3.2): the handoff's description no longer offers "none" as an answer ("Write \"none\" if nothing." removed
// from both handoff descriptions, the file-map one and the 0.3.0 one). Nothing else changes: with the same options,
// 0.3.2 records exactly what the frozen 0.3.1 build recorded once that one sentence is taken out of it.
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runScript } from "./script.mjs";
import { V4_OFF, V422_OFF } from "./v4-off.mjs";   // 0.4.0: the v4 options off (test/v4-compat.test.js: then 0.3.2 exactly)

const HERE = path.dirname(fileURLToPath(import.meta.url));
const V031 = path.join(HERE, "fixtures/opencode-task-driver-0.3.1.js");
const IMPLS = { src: path.join(HERE, "../src/plugin.js"), dist: path.join(HERE, "../dist/opencode-task-driver.js") };
const SENTENCE = ' Write "none" if nothing.';
const OFF = { fileMap: false, testRule: false, requirementsCheck: false };

// every description string in a tool definition (the tool's own and its arguments', nested ones included)
function descriptions(v, out = []) {
  if (Array.isArray(v)) for (const x of v) descriptions(x, out);
  else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) {
    if (k === "description" && typeof x === "string") out.push(x);
    else if (k !== "execute") descriptions(x, out);
  }
  return out;
}
// the record with SENTENCE taken out of every string; n.count = how many were taken out
function strip(v, n) {
  if (typeof v === "string") { const parts = v.split(SENTENCE); n.count += parts.length - 1; return parts.join(""); }
  if (Array.isArray(v)) return v.map((x) => strip(x, n));
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, strip(x, n)]));
  return v;
}

test("the 0.3.1 fixture is the 0.3.1 build (sha256 pinned)", () => {
  const sha = crypto.createHash("sha256").update(fs.readFileSync(V031)).digest("hex");
  assert.equal(sha, "07e7c273a4bc389a04b348f1f03ca1873859da98e2b9246a4fd4c880272f64eb");
});

for (const [impl, file] of Object.entries(IMPLS)) {
  test(`[${impl}] no tool description tells the model it may answer "none" (every mode, features on and off)`, async () => {
    for (const [label, opts] of [["focus", {}], ["focus, features off", OFF], ["focus, file map only", { testRule: false, requirementsCheck: false }],
      ["focus, file map off", { fileMap: false }], ["tasks", { mode: "tasks" }], ["enforce", { mode: "enforce" }]]) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "otd-none-"));
      delete process.env.OPENCODE_TASK_DRIVER;
      const mod = await import(file);
      const hooks = await mod.TaskDriver({ client: { session: {} }, directory: "/w" }, { dir, delivery: "file", ...opts });
      const ds = descriptions(hooks.tool || {});
      if (label.startsWith("focus")) {
        assert.ok(ds.length >= 10, `${label}: ${ds.length} descriptions`);
        assert.ok(hooks.tool.finish_task.args.handoff.description.length > 50, `${label}: the handoff is still described`);
        assert.ok(hooks.tool.give_up_task.args.handoff.description.length > 50, `${label}: the handoff is still described`);
      }
      for (const d of ds) {
        assert.doesNotMatch(d, /\bnone\b/i, `${label}: ${d}`);
        assert.doesNotMatch(d, /if nothing/i, `${label}: ${d}`);
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test(`[${impl}] the handoff stays required: finish_task(id, handoff) and give_up_task(id, reason, handoff) in focus`, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "otd-none-"));
    delete process.env.OPENCODE_TASK_DRIVER;
    const mod = await import(file);
    const hooks = await mod.TaskDriver({ client: { session: {} }, directory: "/w" }, { dir, delivery: "file", ...V422_OFF });   // 0.4.2-3: + report when on (v422-plugin)
    assert.deepEqual(Object.keys(hooks.tool.finish_task.args), ["id", "handoff"]);
    assert.deepEqual(Object.keys(hooks.tool.give_up_task.args), ["id", "reason", "handoff"]);
    assert.equal(hooks.tool.finish_task.args.handoff.type, "string");
    assert.equal(hooks.tool.finish_task.args.handoff.optional, undefined);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  for (const delivery of ["prompt", "file"]) {
    for (const [label, extra] of [["features on (the default)", {}], ["features off", OFF]]) {
      test(`[${impl}] focus, ${label} (delivery ${delivery}): records exactly what 0.3.1 recorded, minus the "none" sentence`, async () => {
        const n = { count: 0 };
        const old = strip(await runScript(V031, "focus", delivery, extra), n);
        assert.ok(n.count >= 2, `0.3.1 offered "none" in both handoff descriptions (${n.count} found)`);
        const cur = await runScript(file, "focus", delivery, { ...extra, ...V4_OFF });
        assert.equal(cur.length, old.length);
        for (let i = 0; i < old.length; i++) assert.deepEqual(cur[i], old[i], `step ${i}: ${old[i][0]}`);
        assert.ok(!JSON.stringify(cur).includes('Write \\"none\\"'), "the sentence is gone everywhere");
      });
    }
  }
}
