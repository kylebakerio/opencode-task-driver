// 0.4.4-cb4 (candidate B4, cand-1203b4; Kyle 12-03: "research the issue (if it's a bug, work out the underlying cause), and when you have a
// firm grasp of it, write a todolist. You can do reads but not writes until you have submitted your todolist."): cb3.1 with investigateFirst
// (on with the gate) -- wording only. The protocol said up front: after start_single_task's reply, and in place of the step-list line in each
// filed task's context; and a refusal that says nothing was changed (Inkling B3 read a refused bash write as done). The gate itself --
// what counts as a write, per-task lists, strikes, the escape -- is cb3.1's. Off = 0.4.4-cb3.1 exactly (the frozen fixture).
// Failing-first: OTD_IMPL_FILE=test/fixtures/opencode-task-driver-0.4.4-cb3.1.js.
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runScript } from "./script.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CB31 = path.join(HERE, "fixtures/opencode-task-driver-0.4.4-cb3.1.js");
const IMPLS = process.env.OTD_IMPL_FILE ? { [path.basename(process.env.OTD_IMPL_FILE)]: path.resolve(process.env.OTD_IMPL_FILE) }
  : { src: path.join(HERE, "../src/plugin.js"), dist: path.join(HERE, "../dist/opencode-task-driver.js") };
const ACK = "Noted: work on the request as one task.";
const SINGLE = ACK + " First investigate: read the code and, for a bug, work out the underlying cause, not just the symptom. When you understand it, write a short step list with todowrite. Reading and running commands is fine before that; file changes are refused until the list exists.";
const STEPS = "First investigate this task: read the code and, for a bug, work out the underlying cause, not just the symptom. When you understand it, write a short step list for this task with todowrite. Reading and running commands is fine before that; file changes are refused until the list exists.";
const STEPS_OLD = "For a task with several steps, start a short step list for it in the todo list (todowrite), replacing any earlier items, and update it as you go.";
const REFUSED = "Not run, nothing was changed: first finish investigating (for a bug, its underlying cause), then write a short step list for this task with todowrite. File changes are accepted after that.";
const REFUSED_OLD = "Not run: before your first change, write a short step list for this task with todowrite.";
const LEAK = /benchmark|harness|grading|hidden test|graded/i;
const SID = "ses_cb4";
const ev = (type, properties) => ({ event: { type, properties } });
const ctx = { sessionID: SID, messageID: "m", agent: "build" };
let clock = 1000;
async function make(file, opts = {}, dir = fs.mkdtempSync(path.join(os.tmpdir(), "otd-cb4-"))) {
  delete process.env.OPENCODE_TASK_DRIVER;
  const mod = await import(pathToFileURL(file).href);
  return { hooks: await mod.TaskDriver({ client: { session: {} }, directory: "/nonexistent-dir" }, { dir, delivery: "file", mode: "focus", continueTexts: ["Please continue."], plainToolDesc: false, ...opts }), dir };
}
const say = (hooks, text) => hooks["chat.message"]({ sessionID: SID, agent: "build" }, { message: {}, parts: [{ type: "text", text }] });
async function request(hooks) {
  await hooks["experimental.chat.messages.transform"]({}, { messages: [{ info: { id: "u" + clock, sessionID: SID, role: "user", time: { created: clock++ } }, parts: [] }] });
  const out = { system: ["You are opencode"] }; await hooks["experimental.chat.system.transform"]({ sessionID: SID, model: {} }, out); return out.system[0];
}
const call = async (hooks, tool, args = {}) => { try { await hooks["tool.execute.before"]({ tool, sessionID: SID, callID: "c" }, { args }); return null; } catch (e) { return e.message; } };
const bash = (hooks, command) => call(hooks, "bash", { command, description: "x" });
const todowrite = async (hooks, items) => { const todos = items.map(([content, status]) => ({ content, status, priority: "high" })); const r = await call(hooks, "todowrite", { todos }); await hooks.event(ev("todo.updated", { sessionID: SID, todos })); return r; };
const events = (dir) => fs.readFileSync(path.join(dir, ".events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
const state = (dir) => JSON.parse(fs.readFileSync(path.join(dir, SID + ".json"), "utf8"));
const gate = (dir) => events(dir).filter((e) => e.gate === "write").map((e) => { const o = { ...e }; delete o.t; delete o.session; return o; });
const norm = (x) => JSON.parse(JSON.stringify(x).split(REFUSED).join("<refused>").split(REFUSED_OLD).join("<refused>").split(STEPS).join("<steps>").split(STEPS_OLD).join("<steps>")
  .split(SINGLE).join("<reply>").split(ACK).join("<reply>").replace(/"\d+\.[0-9a-z]+:(\d+)"/g, '"<proc>:$1"'));

// one task, then a composite: every reply, refusal, task context and the gate's events and state
async function scenario(file, opts = {}) {
  clock = 1000; const rec = [], put = (k, v) => rec.push([k, v]);
  const a = await make(file, opts); await say(a.hooks, "Fix it."); await request(a.hooks);
  put("single reply", await a.hooks.tool.start_single_task.execute({}, ctx)); put("single context", await request(a.hooks));
  put("read", await bash(a.hooks, "grep -rn x src | head")); put("edit", await call(a.hooks, "edit", {}));
  await request(a.hooks); put("bash write", await bash(a.hooks, "sed -i 's/a/b/' src/a.js"));
  await request(a.hooks); put("list", await todowrite(a.hooks, [["find the cause", "completed"], ["fix it", "in_progress"]]));
  await request(a.hooks); put("edit after", await call(a.hooks, "edit", {}));
  put("single gate", gate(a.dir)); put("single state", state(a.dir).tasks.map((t) => t.write_gate));
  const b = await make(file, opts); await say(b.hooks, "Fix A. Also B."); await request(b.hooks);
  await b.hooks.tool.start_multi_task.execute({}, ctx); await request(b.hooks);
  put("filed", await b.hooks.tool.file_tasks.execute({ tasks: [{ title: "A", details: "Fix A." }, { title: "B", details: "Fix B." }] }, ctx));
  put("task 1 context", await request(b.hooks)); put("t1 write", await call(b.hooks, "write", {}));
  await request(b.hooks); await todowrite(b.hooks, [["fix A", "in_progress"]]); await request(b.hooks); put("t1 write after", await call(b.hooks, "write", {}));
  put("finish 1", await b.hooks.tool.finish_task.execute({ id: 1, handoff: "h", report: "r" }, ctx));
  put("task 2 context", await request(b.hooks)); put("t2 bash", await bash(b.hooks, "echo b > src/b.js"));
  for (let i = 0; i < 2; i++) { await request(b.hooks); put(`t2 strike ${i + 2}`, await call(b.hooks, "edit", {})); }
  put("multi gate", gate(b.dir)); put("multi state", state(b.dir).tasks.map((t) => t.write_gate));
  return rec;
}

test("the 0.4.4-cb3.1 fixture is B3's build 2 (sha256 pinned)", () => {
  assert.equal(crypto.createHash("sha256").update(fs.readFileSync(CB31)).digest("hex"), "57e6e1409ae7c884fd954b794f03075c202b073f1587470b5628fa2109a94843");
});
test("the three texts: plain workflow words, nothing about the benchmark", () => { for (const t of [SINGLE, STEPS, REFUSED]) assert.doesNotMatch(t, LEAK); });

for (const [impl, file] of Object.entries(IMPLS)) {
  test(`[${impl}] the feature: investigate-first with the gate; off with investigateFirst: false, the gate off or the todo option`, async () => {
    const f = async (o) => events((await make(file, o)).dir)[0].features;
    if (!process.env.OTD_IMPL_FILE) assert.equal(events((await make(file)).dir)[0].version, "0.4.6");
    const on = await f(); for (const k of ["investigate-first", "todo-before-write", "bash-write-gate", "plan-line"]) assert.ok(on.includes(k), k);
    for (const o of [{ investigateFirst: false }, { todoBeforeWrite: false }, { todo: true }]) assert.equal((await f(o)).includes("investigate-first"), false, JSON.stringify(o));
    assert.deepEqual(await f({ investigateFirst: false }), on.filter((k) => k !== "investigate-first"));
  });

  test(`[${impl}] up front: start_single_task's reply is B2's plus the protocol; each filed task's context has the protocol line in place of the step-list line`, async () => {
    const r = Object.fromEntries(await scenario(file));
    assert.equal(r["single reply"], SINGLE);
    assert.equal(r["single context"], "You are opencode", "a one-task request has no block: the reply carries it");
    for (const k of ["task 1 context", "task 2 context"]) { assert.ok(r[k].includes(STEPS), k); assert.equal(r[k].includes(STEPS_OLD), false, k); }
    const x = await make(file, { planLine: false }); await say(x.hooks, "Fix it."); await request(x.hooks);
    assert.equal(await x.hooks.tool.start_single_task.execute({}, ctx), SINGLE, "the plan line off: the same words");
  });

  test(`[${impl}] the refusal says nothing was changed: edit / write tools and bash writes alike; reads run; the list opens the task`, async () => {
    const r = Object.fromEntries(await scenario(file));
    assert.deepEqual([r.read, r.edit, r["bash write"], r.list, r["edit after"]], [null, REFUSED, REFUSED, null, null]);
    assert.deepEqual([r["t1 write"], r["t1 write after"], r["t2 bash"], r["t2 strike 2"], r["t2 strike 3"]], [REFUSED, null, REFUSED, REFUSED, null], "task 2: its own list; the 3rd strike runs");
  });

  test(`[${impl}] the gate itself is cb3.1's: the same calls refused and run, the same events and per-task state (only the texts differ)`, async () => {
    assert.deepEqual(norm(await scenario(file)), norm(await scenario(CB31)));
  });

  test(`[${impl}] investigateFirst: false is cb3.1 exactly, text for text`, async () => {
    assert.deepEqual(JSON.parse(JSON.stringify(await scenario(file, { investigateFirst: false })).replace(/"\d+\.[0-9a-z]+:(\d+)"/g, '"<proc>:$1"')),
      JSON.parse(JSON.stringify(await scenario(CB31)).replace(/"\d+\.[0-9a-z]+:(\d+)"/g, '"<proc>:$1"')));
  });
}

for (const [impl, file] of Object.entries({ src: path.join(HERE, "../src/plugin.js"), dist: path.join(HERE, "../dist/opencode-task-driver.js") })) {
  test(`[${impl}] investigateFirst off records exactly what 0.4.4-cb3.1 recorded (runScript, both deliveries)`, async () => {
    for (const delivery of ["prompt", "file"]) for (const extra of [{}, { singleCheck: true }, { bashWriteGate: false }, { todoBeforeWrite: false }, { todo: true }])
      assert.deepEqual(await runScript(file, "focus", delivery, { ...extra, investigateFirst: false, edgeCheck: false, improveCheck: false, continueLast: false, multiTurnReset: false, directPath: false, dividerSplit: false, resumeFrame: false, collectedClose: false, plainToolDesc: false }), await runScript(CB31, "focus", delivery, extra), JSON.stringify([delivery, extra]));
  });
}
