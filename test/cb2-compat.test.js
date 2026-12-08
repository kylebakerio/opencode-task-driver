// 0.4.4-cb2 (candidate B2, cand-1201b2; Kyle 12-01) is 0.4.4-cb with one text changed: start_single_task's reply is cand-1130's again ("plan line" out).
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runScript } from "./script.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
// 0.4.4-cb3: the 0.4.4-cb2 build is frozen (test/fixtures/, sha pinned in test/cb3-compat.test.js); these checks hold for it as they did for its dist
const CB = path.join(HERE, "fixtures/opencode-task-driver-0.4.4-cb.js"), DIST = path.join(HERE, "fixtures/opencode-task-driver-0.4.4-cb2.js"), C2 = path.join(HERE, "fixtures/opencode-task-driver-0.4.4-c2.js");
const ACK = "Noted: work on the request as one task.", LONG = `${ACK} Before editing, write down what the request asks for and where in the code to look.`;

test("the 0.4.4-cb fixture is candidate B's build (sha256 pinned)", () => {
  assert.equal(crypto.createHash("sha256").update(fs.readFileSync(CB)).digest("hex"), "cb0dafb9e06f8e3e94caddc23154e74662d1b013ca297bf4cc9135a0f596c6c3");
});
test("the two builds differ in the header, the version and that text, nothing else", () => {
  const a = fs.readFileSync(CB, "utf8").split("\n"), b = fs.readFileSync(DIST, "utf8").split("\n");
  assert.equal(a.length, b.length);
  const d = a.map((l, i) => [l, b[i]]).filter(([x, y]) => x !== y);
  assert.equal(d.length, 3, JSON.stringify(d));
  assert.match(d[0][0], /^\/\/ opencode-task-driver 0\.4\.4-cb /); assert.match(d[0][1], /^\/\/ opencode-task-driver 0\.4\.4-cb2 /);
  assert.equal(d[1][0].replace("0.4.4-cb", "0.4.4-cb2"), d[1][1]); assert.match(d[1][1], /VERSION = "0\.4\.4-cb2"/);
  assert.equal(d[2][0].replace(LONG, ACK), d[2][1]); assert.match(d[2][1], /SINGLE_PLAN = "Noted: work on the request as one task\."/);
});
test("the reply is cand-1130's (A's), from the frozen build; every recorded string, state and event is 0.4.4-cb's", async () => {
  assert.ok(fs.readFileSync(C2, "utf8").includes(`const SINGLE_ACK = "${ACK}"`));
  for (const extra of [{}, { planLine: false }, { singleCheck: true }, { shortClose: false }]) for (const delivery of ["file", "prompt"])
    assert.deepEqual(await runScript(DIST, "focus", delivery, extra), await runScript(CB, "focus", delivery, extra), JSON.stringify([extra, delivery]));
});
