// 0.4.4 = 0.4.4-cb4 released under its own version: the same code, options and defaults, with only the version string
// changed (core.VERSION, and so dist's header line). The frozen fixture is the 0.4.4-cb4 dist byte for byte; this file
// holds the two equal apart from those lines, and every default the earlier build loaded with.
// Failing-first: before the version change core.VERSION is "0.4.4-cb4" and the dist's two version lines are the fixture's.
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CB4 = path.join(HERE, "fixtures/opencode-task-driver-0.4.4-cb4.js");
const DIST = path.join(HERE, "fixtures/opencode-task-driver-0.4.4.js");   // 0.4.4b: the 0.4.4 build is this frozen fixture (the release v0.4.4)
const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
const events = (dir) => fs.readFileSync(path.join(dir, ".events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
async function loaded(file, opts = {}) {
  delete process.env.OPENCODE_TASK_DRIVER;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "otd-v44-"));
  const mod = await import(pathToFileURL(file).href + "?" + Math.random());
  await mod.TaskDriver({ client: { session: {} }, directory: "/nonexistent-dir" }, { dir, delivery: "file", mode: "focus", ...opts });
  return events(dir)[0];
}

test("the 0.4.4-cb4 fixture is candidate B4's build (sha256 pinned)", () => {
  assert.equal(sha(fs.readFileSync(CB4)), "ecd512bb8f6eee62e7b3cb2d18c38f65dcbaf6f728b1334b7ed797e0152299f4");
  assert.match(fs.readFileSync(CB4, "utf8").split("\n")[0], /^\/\/ opencode-task-driver 0\.4\.4-cb4 -- /);
});

test("the version is 0.4.4", () => {
  assert.match(fs.readFileSync(DIST, "utf8").split("\n")[0], /^\/\/ opencode-task-driver 0\.4\.4 -- built from src\/core\.js \+ src\/plugin\.js \(source sha256 [0-9a-f]{16}\)/);
});

test("the dist is the 0.4.4-cb4 dist with only its two version lines changed", () => {
  const a = fs.readFileSync(CB4, "utf8").split("\n"), b = fs.readFileSync(DIST, "utf8").split("\n");
  assert.equal(b.length, a.length);
  const diff = a.map((l, i) => (l === b[i] ? null : i)).filter((i) => i !== null);
  assert.deepEqual(diff.map((i) => [a[i].replace(/source sha256 [0-9a-f]{16}/, "source sha256 X"), b[i].replace(/source sha256 [0-9a-f]{16}/, "source sha256 X")]), [
    ["// opencode-task-driver 0.4.4-cb4 -- built from src/core.js + src/plugin.js (source sha256 X). Do not edit; run `npm run build`.",
     "// opencode-task-driver 0.4.4 -- built from src/core.js + src/plugin.js (source sha256 X). Do not edit; run `npm run build`."],
    ['const VERSION = "0.4.4-cb4";', 'const VERSION = "0.4.4";'],
  ]);
});

test("the defaults load exactly as 0.4.4-cb4's: the same features in the same order, only the version differs", async () => {
  const a = await loaded(CB4), b = await loaded(DIST);
  assert.equal(a.version, "0.4.4-cb4"); assert.equal(b.version, "0.4.4");
  assert.deepEqual({ ...b, version: null, t: null }, { ...a, version: null, t: null });
  for (const k of ["investigate-first", "todo-before-write", "bash-write-gate", "choice-gate", "choice-one-task", "final-report", "interactive-answers"]) assert.ok(b.features.includes(k), k);
});

// the interaction modes (v4.2's: another plugin publishes the session's mode under this key) at the release defaults
const KEY = Symbol.for("opencode.interaction-mode");
const SID = "ses_v44";
const REQUEST = "There are three problems:\n1. config.txt must read `limit = 10`.\n2. cache entries must expire after 60 s.\n3. page.txt needs `title: Home`.";
const ev = (type, properties) => ({ event: { type, properties } });
const say = (hooks, text) => hooks["chat.message"]({ sessionID: SID, agent: "build", model: { providerID: "p", modelID: "m" } }, { message: {}, parts: [{ type: "text", text }] });
async function idle(hooks, dir) {
  await hooks.event(ev("session.status", { sessionID: SID, status: { type: "busy" } }));
  await hooks.event(ev("message.updated", { info: { role: "assistant", sessionID: SID, time: { created: 1, completed: 2 }, finish: "stop" } }));
  await hooks.event(ev("session.status", { sessionID: SID, status: { type: "idle" } }));
  const f = path.join(dir, SID + ".json"); return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")).pending : null;
}
async function modeRun(file, mode) {
  const had = Object.prototype.hasOwnProperty.call(globalThis, KEY);
  globalThis[KEY] = new Map([[SID, mode]]);
  try {
    delete process.env.OPENCODE_TASK_DRIVER;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "otd-v44m-"));
    const mod = await import(pathToFileURL(file).href + "?" + Math.random());
    const hooks = await mod.TaskDriver({ client: { session: {} }, directory: "/nonexistent-dir" }, { dir, delivery: "file", mode: "focus" });
    await say(hooks, REQUEST);
    const first = await idle(hooks, dir);                 // the model answered with a question and stopped
    await say(hooks, "Use 10, not 12.");                  // the user's answer
    const s = JSON.parse(fs.readFileSync(path.join(dir, SID + ".json"), "utf8"));
    return { first: first && first.kind, tasks: s.tasks.map((t) => [t.id, t.status, t.details]) };
  } finally { if (!had) delete globalThis[KEY]; }
}
for (const mode of ["autonomous", "interactive", "plan-first"]) {
  test(`${mode}: the same as 0.4.4-cb4`, async () => {
    const b = await modeRun(DIST, mode);
    assert.deepEqual(b, await modeRun(CB4, mode));
    if (mode === "autonomous") {
      assert.equal(b.first, "choice", "a stop before the start choice gets its one reminder");
      assert.deepEqual(b.tasks.map((t) => [t[0], t[1]]), [[1, "done"], [2, "open"]], "a new message is a new request");
    } else {
      assert.equal(b.first, null, "no follow-up while the user is being asked");
      assert.deepEqual(b.tasks, [[1, "open", `${REQUEST}\n\nAdded later:\nUse 10, not 12.`]], "the answer joins the request");
    }
  });
}
