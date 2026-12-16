// 0.4.4b (v4.4b): 0.4.4 plus one closing turn, the edge check (option edgeCheck, on by default; off = 0.4.4 exactly, the
// frozen fixture). After everything 0.4.4 does for a request -- a task list's closing message, a one-task request's final
// answer, its open-items follow-up -- the idle that 0.4.4 would leave alone gets ONE more follow-up, when the request changed
// a file (an edit / write / patch tool, or a bash command that writes a file):
//   "Are there any edge cases you might have missed in this implementation? Check them and fix any you find. If you find
//    nothing, leave the code as it is and say so."
// Once per request; nothing follows it for that request. A request that changed nothing (a question, a review) never gets it,
// and neither does a session whose idle gets no follow-up (plan first / interactive) or a sub-agent's.
// Failing-first: OTD_IMPL_FILE=test/fixtures/opencode-task-driver-0.4.4.js (no edge check at all).
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runScript } from "./script.mjs";
import { V44C_OFF } from "./v4-off.mjs";   // 0.4.4c: these pin 0.4.4b (test/v44c-closing.test.js has 0.4.4c's own)

const HERE = path.dirname(fileURLToPath(import.meta.url));
const V44 = path.join(HERE, "fixtures/opencode-task-driver-0.4.4.js");
const IMPLS = process.env.OTD_IMPL_FILE ? { [path.basename(process.env.OTD_IMPL_FILE)]: path.resolve(process.env.OTD_IMPL_FILE) }
  : { src: path.join(HERE, "../src/plugin.js"), dist: path.join(HERE, "../dist/opencode-task-driver.js") };
const EDGE = "Are there any edge cases you might have missed in this implementation? Check them and fix any you find. If you find nothing, leave the code as it is and say so.";
const LEAK = /benchmark|harness|grading|hidden test|graded/i;
const SID = "ses_edge", ctx = { sessionID: SID, messageID: "m", agent: "build" };
const KEY = Symbol.for("opencode.interaction-mode");
const ev = (type, properties) => ({ event: { type, properties } });
async function make(file, opts = {}, dir = fs.mkdtempSync(path.join(os.tmpdir(), "otd-edge-"))) {
  delete process.env.OPENCODE_TASK_DRIVER;
  const mod = await import(pathToFileURL(file).href + "?" + Math.random());
  return { hooks: await mod.TaskDriver({ client: { session: {} }, directory: "/nonexistent-dir" }, { dir, delivery: "file", mode: "focus", continueTexts: ["Please continue."], ...V44C_OFF, ...opts }), dir };
}
const say = (hooks, text) => hooks["chat.message"]({ sessionID: SID, agent: "build" }, { message: {}, parts: [{ type: "text", text }] });
const events = (dir) => fs.readFileSync(path.join(dir, ".events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
const state = (dir) => JSON.parse(fs.readFileSync(path.join(dir, SID + ".json"), "utf8"));
const kinds = (dir) => events(dir).filter((e) => e.event === "followup").map((e) => e.kind);
const idle = async (hooks) => {
  await hooks.event(ev("session.status", { sessionID: SID, status: { type: "busy" } }));
  await hooks.event(ev("message.updated", { info: { role: "assistant", sessionID: SID, time: { created: 1, completed: 2 }, finish: "stop" } }));
  await hooks.event(ev("session.status", { sessionID: SID, status: { type: "idle" } }));
};
let n = 0;
async function call(hooks, tool, args = {}) {      // one tool call as opencode runs it: before (may refuse), then after
  const id = "c" + (++n);
  try { await hooks["tool.execute.before"]({ tool, sessionID: SID, callID: id }, { args }); } catch (e) { return "REFUSED"; }
  await hooks["tool.execute.after"]({ tool, sessionID: SID, callID: id, args }, { title: "", output: "ok", metadata: {} });
  return "RAN";
}
const steps = { todos: [{ content: "fix it", status: "in_progress", priority: "high" }] };
// the model's turns until nothing more is pending: each follow-up is answered (it arrives as the next user message)
async function settle(x, k = 6) { for (let i = 0; i < k; i++) { await idle(x.hooks); const p = state(x.dir).pending; if (!p) return; await say(x.hooks, p.text); } }
async function singleWrite(file, opts, write = ["edit", { filePath: "a.js" }]) {
  const x = await make(file, opts); await say(x.hooks, "Fix the bug in a.js.");
  await x.hooks.tool.start_single_task.execute({}, ctx);
  await call(x.hooks, "read", { filePath: "a.js" }); await call(x.hooks, "todowrite", steps);
  x.wrote = await call(x.hooks, write[0], write[1]);
  return x;
}

test("the text: the closing-lines pilot's edge line, word for word; plain workflow words", () => assert.doesNotMatch(EDGE, LEAK));

for (const [impl, file] of Object.entries(IMPLS)) {
  test(`[${impl}] the feature: edge-check on by default, off with edgeCheck: false, version 0.4.4b`, async () => {
    const f = async (o) => events((await make(file, o)).dir)[0];
    const on = await f(); assert.ok(on.features.includes("edge-check"));
    if (!process.env.OTD_IMPL_FILE) assert.match(on.version, /^(0\.4\.4[bcd]|0\.4\.5|0\.4\.6)$/);   // 0.4.4c / 0.4.4d / 0.4.5 / 0.4.6 carry 0.4.4b's edge check
    const off = await f({ edgeCheck: false }); assert.equal(off.features.includes("edge-check"), false);
    assert.deepEqual(off.features, on.features.filter((k) => k !== "edge-check"));
  });

  test(`[${impl}] one task that changed a file: after its final answer, one edge-check follow-up with the exact line; nothing after it`, async () => {
    const x = await singleWrite(file); assert.equal(x.wrote, "RAN");
    await idle(x.hooks);
    const p = state(x.dir).pending; assert.ok(p, "a follow-up"); assert.deepEqual([p.kind, p.text], ["edge-check", EDGE]);
    await say(x.hooks, p.text); await settle(x);
    assert.deepEqual(kinds(x.dir), ["edge-check"], "once for the request");
  });

  test(`[${impl}] a bash command that writes a file counts; a read-only one does not`, async () => {
    const w = await singleWrite(file, {}, ["bash", { command: "printf 'x\\n' > a.js" }]); assert.equal(w.wrote, "RAN");
    await settle(w); assert.deepEqual(kinds(w.dir), ["edge-check"]);
    const r = await singleWrite(file, {}, ["bash", { command: "npm test 2>&1 | tail -5" }]);
    await settle(r); assert.deepEqual(kinds(r.dir), []);
  });

  test(`[${impl}] a request that changed nothing (a question, a read) never gets it`, async () => {
    const x = await make(file); await say(x.hooks, "What does a.js do?");
    await x.hooks.tool.start_single_task.execute({}, ctx); await call(x.hooks, "read", { filePath: "a.js" });
    await settle(x); assert.deepEqual(kinds(x.dir), []);
  });

  test(`[${impl}] a task list: after the closing message (all tasks done), the edge check; never before the list is closed`, async () => {
    const x = await make(file); await say(x.hooks, "Fix A. Also B.");
    await x.hooks.tool.start_multi_task.execute({}, ctx);
    await x.hooks.tool.file_tasks.execute({ tasks: [{ title: "A", details: "a" }, { title: "B", details: "b" }] }, ctx);
    await call(x.hooks, "todowrite", steps); await call(x.hooks, "edit", { filePath: "a.js" });
    await x.hooks.tool.finish_task.execute({ id: 1, handoff: "h", report: "r" }, ctx);
    await idle(x.hooks); assert.equal((state(x.dir).pending || {}).kind, "nudge", "task 2 still open: 0.4.4's own follow-up first");
    await say(x.hooks, state(x.dir).pending.text);
    const last = await x.hooks.tool.finish_task.execute({ id: 2, handoff: "h", report: "r" }, ctx);
    assert.match(last, /All tasks are closed/);
    await idle(x.hooks); assert.deepEqual([(state(x.dir).pending || {}).kind, (state(x.dir).pending || {}).text], ["edge-check", EDGE]);
    await say(x.hooks, EDGE); await settle(x);
    assert.deepEqual(kinds(x.dir), ["nudge", "edge-check"]);
  });

  test(`[${impl}] plan first and interactive (the user is there): no edge check, as with every follow-up`, async () => {
    for (const mode of ["interactive", "plan-first"]) {
      const had = Object.prototype.hasOwnProperty.call(globalThis, KEY);
      globalThis[KEY] = new Map([[SID, mode]]);
      try { const x = await singleWrite(file); await settle(x); assert.deepEqual(kinds(x.dir), [], mode); }
      finally { if (!had) delete globalThis[KEY]; }
    }
  });

  test(`[${impl}] each request gets its own: a new request after the edge check, with a change, gets one more`, async () => {
    const x = await singleWrite(file); await settle(x);
    await say(x.hooks, "Now also fix b.js.");
    await x.hooks.tool.start_single_task.execute({}, ctx); await call(x.hooks, "todowrite", steps); await call(x.hooks, "write", { filePath: "b.js" });
    await settle(x); assert.deepEqual(kinds(x.dir), ["edge-check", "edge-check"]);
  });

  test(`[${impl}] edgeCheck: false sends nothing extra`, async () => {
    const x = await singleWrite(file, { edgeCheck: false }); await settle(x); assert.deepEqual(kinds(x.dir), []);
  });
}

test("the 0.4.4 fixture is the v0.4.4 release's build (sha256 pinned)", () => {
  assert.equal(crypto.createHash("sha256").update(fs.readFileSync(V44)).digest("hex"), "01f7a6f800d4d19404582eee0cceff7e138342c7d4f381e00d95c4d677fd346b");
});

for (const [impl, file] of Object.entries(process.env.OTD_IMPL_FILE ? {} : IMPLS)) {
  for (const delivery of ["prompt", "file"]) {
    for (const [label, extra] of [["defaults", {}], ["investigateFirst off", { investigateFirst: false }], ["todo on", { todo: true }], ["shortClose off", { shortClose: false }]]) {
      test(`[${impl}] focus with edgeCheck off, ${label} (delivery ${delivery}): records exactly what 0.4.4 recorded`, async () => {
        const old = await runScript(V44, "focus", delivery, extra);
        const cur = await runScript(file, "focus", delivery, { ...extra, edgeCheck: false, ...V44C_OFF });
        assert.equal(cur.length, old.length);
        for (let i = 0; i < old.length; i++) assert.deepEqual(cur[i], old[i], `step ${i}: ${old[i][0]}`);
      });
    }
  }
  test(`[${impl}] tasks and enforce are 0.4.4's exactly`, async () => {
    for (const mode of ["tasks", "enforce"]) assert.deepEqual(await runScript(file, mode, "file"), await runScript(V44, mode, "file"), mode);
  });
}
