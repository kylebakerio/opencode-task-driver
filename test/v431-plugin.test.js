// 0.4.3-1 (v4.3-1) through the opencode adapter: choiceGate (on by default). The one line before any list is the forced start
// choice (wording A); start_multi_task / start_single_task replace start_task_list;
// before the choice every other tool call is refused through tool.execute.before (one strike per step; the 3rd proceeds as one
// task); a stop before the choice gets one re-prompt. Failing-first: OTD_IMPL_FILE=<the 0.4.2-3 build> runs these against v4.2.2.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { V432_OFF } from "./v4-off.mjs";   // 0.4.3-2: these cases pin 0.4.3-1 (gate wording A) with choiceOneTask off

const HERE = path.dirname(fileURLToPath(import.meta.url));
const IMPLS = process.env.OTD_IMPL_FILE ? { [path.basename(process.env.OTD_IMPL_FILE)]: path.resolve(process.env.OTD_IMPL_FILE) }
  : { src: path.join(HERE, "../src/plugin.js"), dist: path.join(HERE, "../dist/opencode-task-driver.js") };
const SID = "ses_v431";
const REQUEST = "There are three problems:\n1. config.txt must read `limit = 10`.\n2. cache entries must expire after 60 s.\n3. page.txt needs `title: Home`.";
const TASKS = [{ title: "Task 1", details: "Details 1." }, { title: "Task 2", details: "Details 2." }, { title: "Task 3", details: "Details 3." }];
const GATE = "Before you start working, call one of these two tools: if the user's request is multiple discrete tasks that can be split up and worked on sequentially, call start_multi_task(); otherwise, if it is one task (even if it may have many sub-tasks as you work towards completion), call start_single_task().";
const MULTI = "Call this before you start working when the user's request is multiple discrete tasks that can be split up and worked on sequentially.";
const SINGLE = "Call this before you start working when the user's request is one task (even if it may have many sub-tasks as you work towards completion).";
const REFUSED = "Not run: before anything else, call start_single_task() or start_multi_task(): nothing else first.";
const NO_CHOICE = "Not run: no choice is needed any more, so work on the request as one task. Make this call again to run it.";
const FIRST = "Before anything else, call start_single_task() or start_multi_task(): nothing else first.";
const FEATURES = ["file-map", "test-rule", "requirements-check", "implicit-tasks", "compaction-anchor", "step-lists", "request-words", "planner-notes",
  "done-notes", "notes-any-task", "start-gate", "lean-tools", "interactive-answers", "typed-first-message", "task-wording", "file-first", "final-report", "choice-gate",
  "single-todo-first", "single-todo-end-check"];
const TODO_GUIDE = "Start a todo list (todowrite) for this task: what the request asks for, in its own words, with the steps you plan beside it. Keep one item in progress at a time, and mark an item completed only once its change is made and checked. Update the list in the same message as your next tool call, not as a step of its own.\nBefore your final message, look at the list. If an item is still open, work on it.\nIn a long session, earlier context may be replaced by a summary. The todo list carries over, so keep it current.";
const LEAK = /benchmark|harness|grading|hidden test|graded|trial/i;

async function make(file, opts = {}, dir = fs.mkdtempSync(path.join(os.tmpdir(), "otd-v431-"))) {
  delete process.env.OPENCODE_TASK_DRIVER;
  const mod = await import(pathToFileURL(file).href);
  const hooks = await mod.TaskDriver({ client: { session: {} }, directory: "/nonexistent-dir" }, { dir, delivery: "file", ...V432_OFF, ...opts });
  return { hooks, dir };
}
const ev = (type, properties) => ({ event: { type, properties } });
const ctx = (messageID = "msg_tool") => ({ sessionID: SID, messageID, agent: "build" });
const events = (dir) => fs.readFileSync(path.join(dir, ".events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
const stateOf = (dir) => JSON.parse(fs.readFileSync(path.join(dir, SID + ".json"), "utf8"));
const say = (hooks, text) => hooks["chat.message"]({ sessionID: SID, agent: "build", model: { providerID: "p", modelID: "m" } }, { message: {}, parts: [{ type: "text", text }] });
const step = (hooks) => hooks["experimental.chat.messages.transform"]({}, { messages: [{ info: { id: "msg_x", sessionID: SID, role: "user", time: { created: 4e15 } }, parts: [{ id: "px", type: "text", text: "go" }] }] });
async function request(hooks) {
  await step(hooks);
  const out = { system: ["You are opencode, an interactive CLI tool."] };
  await hooks["experimental.chat.system.transform"]({ sessionID: SID, model: {} }, out);
  return out.system;
}
let calls = 0;
async function before(hooks, tool, { args = {}, same = false } = {}) {
  if (!same) await step(hooks);
  const callID = `call_${++calls}`;
  if (!hooks["tool.execute.before"]) return { ran: true };
  try { await hooks["tool.execute.before"]({ tool, sessionID: SID, callID }, { args }); return { ran: true }; }
  catch (e) { return { ran: false, error: e instanceof Error ? e.message : String(e) }; }
}
async function idle(hooks, dir) {
  await hooks.event(ev("session.status", { sessionID: SID, status: { type: "busy" } }));
  await hooks.event(ev("message.updated", { info: { role: "assistant", sessionID: SID, time: { created: 1, completed: 2 }, finish: "stop" } }));
  await hooks.event(ev("session.status", { sessionID: SID, status: { type: "idle" } }));
  return stateOf(dir).pending;
}
async function definitions(hooks) {
  const out = {};
  for (const [id, t] of Object.entries(hooks.tool)) {
    const d = { description: t.description };
    if (hooks["tool.definition"]) await hooks["tool.definition"]({ toolID: id }, d);
    out[id] = d.description;
  }
  return out;
}

for (const [impl, file] of Object.entries(IMPLS)) {
  test(`[${impl}] v4.3-1 is the default focus: v4.2.2's features + choice-gate; the two start tools replace start_task_list`, async () => {
    const { hooks, dir } = await make(file);
    const loaded = events(dir)[0];
    assert.equal(loaded.version, "0.4.3-2");
    assert.deepEqual(loaded.features, FEATURES);
    assert.deepEqual(Object.keys(hooks.tool).slice(0, 2), ["start_multi_task", "start_single_task"]);
    assert.equal("start_task_list" in hooks.tool, false);
    assert.equal(hooks.tool.start_multi_task.description, MULTI);
    assert.equal(hooks.tool.start_single_task.description, SINGLE);
    assert.deepEqual([hooks.tool.start_multi_task.args, hooks.tool.start_single_task.args], [{}, {}]);
    await say(hooks, REQUEST);
    assert.deepEqual(await request(hooks), [`You are opencode, an interactive CLI tool.\n\n<task_planning>\n${GATE}\n</task_planning>`]);
    const defs = await definitions(hooks);
    assert.equal(defs.file_tasks, "File the tasks for a task list started with start_multi_task. Returns the first task.");
    assert.doesNotMatch(JSON.stringify(defs), /start_task_list/);
    assert.doesNotMatch(JSON.stringify(defs) + GATE, LEAK);
    const off = await make(file, { choiceGate: false });
    assert.ok("start_task_list" in off.hooks.tool && !("start_multi_task" in off.hooks.tool));
  });

  test(`[${impl}] choose multi: the task-list flow (start_task_list's instructions, file first, the task context)`, async () => {
    const { hooks, dir } = await make(file);
    const ref = await make(file, { choiceGate: false });
    for (const h of [hooks, ref.hooks]) await say(h, REQUEST);
    const r = await hooks.tool.start_multi_task.execute({}, ctx());
    assert.equal(r, await ref.hooks.tool.start_task_list.execute({}, ctx()));
    assert.deepEqual(await request(hooks), await request(ref.hooks));
    assert.deepEqual(await before(hooks, "read"), { ran: false, error: (await before(ref.hooks, "read")).error });
    await hooks.tool.file_tasks.execute({ tasks: TASKS }, ctx());
    assert.match((await request(hooks))[0], /The current task is task 1 of 3/);
    const evs = events(dir);
    assert.deepEqual(evs.filter((e) => e.event === "choice").map((e) => [e.choice, e.tool, e.calls_before, e.refused]), [["multi", "start_multi_task", 0, 0]]);
    assert.equal(stateOf(dir).started.via, "start_multi_task");
  });

  test(`[${impl}] choose single: nothing refused, no block from then on, no follow-up`, async () => {
    const { hooks, dir } = await make(file);
    await say(hooks, REQUEST);
    assert.equal(await hooks.tool.start_single_task.execute({}, ctx()), TODO_GUIDE);
    assert.deepEqual(await request(hooks), ["You are opencode, an interactive CLI tool."]);
    assert.deepEqual(await before(hooks, "todowrite"), { ran: true }, "the todo list first (singleTodoFirst): it runs");
    for (const t of ["read", "bash", "edit"]) assert.deepEqual(await before(hooks, t), { ran: true });
    assert.equal(await idle(hooks, dir), null);
    assert.deepEqual(stateOf(dir).choices.map((c) => [c.choice, c.tool, c.via, c.calls_before]), [["single", "start_single_task", "tool", 0]]);
  });

  test(`[${impl}] refused, then chooses: the record counts the calls before; 3 strikes proceed as one task (the 4th call runs)`, async () => {
    const a = await make(file);
    await say(a.hooks, REQUEST);
    assert.deepEqual(await before(a.hooks, "read"), { ran: false, error: REFUSED });
    assert.deepEqual(await before(a.hooks, "glob", { same: true }), { ran: false, error: REFUSED });
    assert.deepEqual(await before(a.hooks, "start_single_task"), { ran: true });
    await a.hooks.tool.start_single_task.execute({}, ctx());
    assert.deepEqual(await before(a.hooks, "todowrite"), { ran: true });
    assert.deepEqual(await before(a.hooks, "read"), { ran: true });
    const ca = stateOf(a.dir).choices[0];
    assert.deepEqual([ca.choice, ca.calls_before, ca.refused, ca.refused_calls, ca.refused_tools], ["single", 2, 1, 2, ["read", "glob"]]);
    assert.deepEqual(events(a.dir).filter((e) => e.event === "choice-refused").map((e) => [e.tool, e.n, !!e.same_step]), [["read", 1, false], ["glob", 1, true]]);
    const b = await make(file);
    await say(b.hooks, REQUEST);
    const got = [];
    for (let i = 0; i < 4; i++) got.push(await before(b.hooks, "bash"));
    assert.deepEqual(got, [{ ran: false, error: REFUSED }, { ran: false, error: REFUSED }, { ran: false, error: NO_CHOICE }, { ran: true }]);
    assert.deepEqual(await request(b.hooks), ["You are opencode, an interactive CLI tool."], "proceeding as one task: the normal prompt");
    const evb = events(b.dir);
    assert.deepEqual(evb.filter((e) => e.event === "choice").map((e) => [e.choice, e.via, e.calls_before, e.refused]), [["no_choice", "refusals", 3, 3]]);
    assert.equal(await idle(b.hooks, b.dir), null, "no re-prompt once it proceeds");
  });

  test(`[${impl}] a text-only stop before the choice: ONE re-prompt; a second stop proceeds as one task`, async () => {
    const { hooks, dir } = await make(file);
    await say(hooks, REQUEST);
    await request(hooks);
    const p = await idle(hooks, dir);
    assert.deepEqual([p.kind, p.text], ["choice", FIRST]);
    await say(hooks, p.text);                          // delivered: the same request, not a new one
    assert.equal(stateOf(dir).tasks.length, 1);
    assert.equal(await idle(hooks, dir), null);
    const c = stateOf(dir).choices[0];
    assert.deepEqual([c.choice, c.via, c.reprompted], ["no_choice", "reprompt", true]);
    assert.ok(events(dir).some((e) => e.event === "choice" && e.choice === "no_choice" && e.via === "reprompt"));
    assert.ok(events(dir).some((e) => e.event === "followup" && e.kind === "choice"));
    assert.doesNotMatch(JSON.stringify(events(dir)), LEAK);
  });
}
