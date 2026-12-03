// 0.4.3-1, the single path (Kyle 11-28): start_single_task's reply is the todo guidance the v1-3 system prompt dropped
// (TODO_GUIDE); singleTodoFirst -- after it, every call but todowrite is refused until the first todowrite (one strike per
// step; the 3rd strike goes on: todo_skipped); singleTodoEndCheck -- a stop on a one-task request with open todo items gets a
// follow-up naming them (at most 2 per session; nothing when every item is completed). The multi path has none of this.
// Failing-first: OTD_IMPL_FILE=<the build before these options> runs the adapter cases against it, where they fail.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { V432_OFF } from "./v4-off.mjs";   // 0.4.3-2: these cases pin 0.4.3-1 (gate wording A) with choiceOneTask off
import * as core from "../src/core.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const IMPLS = process.env.OTD_IMPL_FILE ? { [path.basename(process.env.OTD_IMPL_FILE)]: path.resolve(process.env.OTD_IMPL_FILE) }
  : { src: path.join(HERE, "../src/plugin.js"), dist: path.join(HERE, "../dist/opencode-task-driver.js") };
const GUIDE = "Start a todo list (todowrite) for this task: what the request asks for, in its own words, with the steps you plan beside it. Keep one item in progress at a time, and mark an item completed only once its change is made and checked. Update the list in the same message as your next tool call, not as a step of its own.\nBefore your final message, look at the list. If an item is still open, work on it.\nIn a long session, earlier context may be replaced by a summary. The todo list carries over, so keep it current.";
const TODO_REFUSED = "Not run: before anything else, write your todo list for this task with todowrite.";
const TODO_SKIP = "Not run: go on with the task without the todo list. Make this call again to run it.";
const check = (items) => `Before you finish: these items on your todo list are still open: ${items.join("; ")}. Finish them, or, if they are done or no longer needed, update the list.`;
const ALL = { file_map: true, test_rule: true, requirements_check: true, implicit_tasks: true, compaction_anchor: true, step_lists: true,
  request_words: true, planner_notes: true, done_notes: true, notes_any_task: true, start_gate: true, lean_tools: true,
  interactive_answers: true, typed_first_message: true, task_wording: true, file_first: true, final_report: true, choice_gate: true,
  single_todo_first: true, single_todo_end_check: true };
const REQUEST = "Fix the login loop: after logging in, the page goes back to the login form.";
const fresh = (extra = {}) => { const s = core.newState("ses_t", "focus", { ...ALL, ...extra }); core.seeRequest(s, REQUEST); return s; };
const todos = (...st) => st.map((status, i) => ({ content: `step ${i + 1}`, status }));
const LEAK = /benchmark|harness|grading|hidden test|graded/i;

test("the single reply is the todo guidance; the multi reply has no todo text", () => {
  assert.equal(core.TODO_GUIDE, GUIDE);
  assert.equal(core.startChoice(fresh(), "single").output, GUIDE);
  const m = core.startChoice(fresh(), "multi").output;
  assert.match(m, /^Task list started\./);
  assert.doesNotMatch(m, /todowrite|todo list/i);
  for (const t of [GUIDE, core.TODO_FIRST_REFUSED, core.TODO_SKIP_TEXT, core.todoCheckText(["a"])]) assert.doesNotMatch(t, LEAK);
});

test("todo first: after start_single_task every call but todowrite is refused until the first todowrite (one strike per step)", () => {
  const s = fresh();
  core.startChoice(s, "single");
  assert.equal(core.TODO_FIRST_REFUSED, TODO_REFUSED);
  assert.deepEqual(core.todoFirstGate(s, "read", { step: "p:1" }), { block: TODO_REFUSED, event: { event: "todo-refused", tool: "read", n: 1 } });
  assert.deepEqual(core.todoFirstGate(s, "glob", { step: "p:1" }).event, { event: "todo-refused", tool: "glob", n: 1, same_step: true });
  assert.equal(core.todoFirstGate(s, "start_single_task", { step: "p:2" }), null);
  assert.deepEqual(core.todoFirstGate(s, "todowrite", { step: "p:2" }), { pass: true, event: { event: "todo-first", outcome: "written", refused: 1, calls_before: 2 } });
  assert.equal(core.todoFirstGate(s, "read", { step: "p:3" }), null, "written: nothing refused any more");
  assert.deepEqual(s.choices[0].todo_first, { written: true, skipped: false, refused: 1, refused_calls: 2, refused_tools: ["read", "glob"], strike_step: "p:1" });
  // todowrite as the very first call: no refusal at all
  const t = fresh(); core.startChoice(t, "single");
  assert.deepEqual(core.todoFirstGate(t, "todowrite", { step: "q:1" }).event, { event: "todo-first", outcome: "written", refused: 0, calls_before: 0 });
});

test("todo first: the 3rd strike lets it go on without the list (todo_skipped); the 4th call runs", () => {
  const s = fresh();
  core.startChoice(s, "single");
  core.todoFirstGate(s, "bash", { step: "r:1" }); core.todoFirstGate(s, "bash", { step: "r:2" });
  const third = core.todoFirstGate(s, "bash", { step: "r:3" });
  assert.equal(core.TODO_SKIP_TEXT, TODO_SKIP);
  assert.deepEqual(third, { block: TODO_SKIP, event: { event: "todo-refused", tool: "bash", n: 3 }, done: { event: "todo-first", outcome: "skipped", refused: 3, calls_before: 3 } });
  assert.equal(core.todoFirstGate(s, "bash", { step: "r:4" }), null);
  assert.equal(s.choices[0].todo_first.skipped, true);
});

test("todo first applies only after start_single_task: not after multi, not after no_choice, not with the option off", () => {
  const m = fresh(); core.startChoice(m, "multi");
  assert.equal(core.todoFirstGate(m, "read"), null);
  const n = fresh();
  for (const st of ["a", "b", "c"]) core.choiceGate(n, "bash", { step: st });
  assert.equal(n.choices[0].choice, "no_choice");
  assert.equal(core.todoFirstGate(n, "bash", { step: "d" }), null);
  const off = fresh({ single_todo_first: false }); core.startChoice(off, "single");
  assert.equal(core.todoFirstGate(off, "read"), null);
  assert.equal("todo_first" in off.choices[0], false);
});

test("the end check: a stop with open todo items gets a follow-up naming them, at most 2 per session; all completed: nothing", () => {
  const s = fresh(); core.startChoice(s, "single");
  core.noteTodos(s, todos("completed", "in_progress", "pending"));
  const a = core.decide(s, core.DEFAULTS);
  assert.deepEqual(a, { kind: "todo-check", task: 1, n: 2, text: check(["step 2", "step 3"]) });
  assert.equal(a.text, "Before you finish: these items on your todo list are still open: step 2; step 3. Finish them, or, if they are done or no longer needed, update the list.");
  core.noteTodos(s, todos("completed", "completed", "pending"));
  assert.equal(core.decide(s, core.DEFAULTS).text, check(["step 3"]));
  assert.equal(core.decide(s, core.DEFAULTS), null, "at most 2 per session (and no step-list follow-up on top)");
  assert.deepEqual(s.choices[0].end_checks.map((x) => x.open), [["step 2", "step 3"], ["step 3"]]);
  const done = fresh(); core.startChoice(done, "single");
  core.noteTodos(done, todos("completed", "completed"));
  assert.equal(core.decide(done, core.DEFAULTS), null);
  const none = fresh(); core.startChoice(none, "single");
  assert.equal(core.decide(none, core.DEFAULTS), null, "no todo list at all: nothing");
  // no_choice is a one-task request too
  const nc = fresh(); for (const st of ["a", "b", "c"]) core.choiceGate(nc, "bash", { step: st });
  core.noteTodos(nc, todos("pending"));
  assert.equal(core.decide(nc, core.DEFAULTS).kind, "todo-check");
  // off: the v4 step-list follow-up, as in 0.4.2-3
  const off = fresh({ single_todo_end_check: false }); core.startChoice(off, "single");
  core.noteTodos(off, todos("pending"));
  assert.equal(core.decide(off, core.DEFAULTS).kind, "steps");
});

test("the multi path: no todo gate, no end check (its tasks have their own flow)", () => {
  const s = fresh(); core.startChoice(s, "multi");
  core.fileTasks(s, [{ title: "A", details: "a" }, { title: "B", details: "b" }], { request: REQUEST });
  core.noteTodos(s, todos("pending"));
  assert.equal(core.todoFirstGate(s, "read"), null);
  assert.equal(core.decide(s, core.DEFAULTS).kind, "nudge");
});

// ---- through the adapter ----
const SID = "ses_todo";
async function make(file, opts = {}, dir = fs.mkdtempSync(path.join(os.tmpdir(), "otd-v431t-"))) {
  delete process.env.OPENCODE_TASK_DRIVER;
  const mod = await import(pathToFileURL(file).href);
  return { hooks: await mod.TaskDriver({ client: { session: {} }, directory: "/nonexistent-dir" }, { dir, delivery: "file", ...V432_OFF, ...opts }), dir };
}
const ev = (type, properties) => ({ event: { type, properties } });
const ctx = { sessionID: SID, messageID: "m", agent: "build" };
const events = (dir) => fs.readFileSync(path.join(dir, ".events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
const stateOf = (dir) => JSON.parse(fs.readFileSync(path.join(dir, SID + ".json"), "utf8"));
const say = (hooks, text) => hooks["chat.message"]({ sessionID: SID, agent: "build", model: { providerID: "p", modelID: "m" } }, { message: {}, parts: [{ type: "text", text }] });
const step = (hooks) => hooks["experimental.chat.messages.transform"]({}, { messages: [{ info: { id: "x", sessionID: SID, role: "user", time: { created: 4e15 } }, parts: [] }] });
let n = 0;
async function before(hooks, tool) {
  await step(hooks);
  try { await hooks["tool.execute.before"]({ tool, sessionID: SID, callID: `c${++n}` }, { args: {} }); return "ran"; } catch (e) { return e.message; }
}
async function idle(hooks, dir) {
  await hooks.event(ev("session.status", { sessionID: SID, status: { type: "busy" } }));
  await hooks.event(ev("message.updated", { info: { role: "assistant", sessionID: SID, time: { created: 1, completed: 2 }, finish: "stop" } }));
  await hooks.event(ev("session.status", { sessionID: SID, status: { type: "idle" } }));
  return stateOf(dir).pending;
}
const todoEvent = (hooks, ...st) => hooks.event(ev("todo.updated", { sessionID: SID, todos: todos(...st).map((t, i) => ({ id: `t${i}`, ...t, priority: "high" })) }));

for (const [impl, file] of Object.entries(IMPLS)) {
  test(`[${impl}] single: the guidance as the reply; todowrite first runs; work first is refused until it`, async () => {
    const a = await make(file);
    await say(a.hooks, REQUEST);
    assert.equal(await a.hooks.tool.start_single_task.execute({}, ctx), GUIDE);
    assert.equal(await before(a.hooks, "todowrite"), "ran");
    assert.equal(await before(a.hooks, "bash"), "ran");
    assert.deepEqual(events(a.dir).filter((e) => /^todo-/.test(e.event)).map((e) => [e.event, e.outcome, e.refused]), [["todo-first", "written", 0]]);
    const b = await make(file);
    await say(b.hooks, REQUEST);
    await b.hooks.tool.start_single_task.execute({}, ctx);
    assert.deepEqual([await before(b.hooks, "read"), await before(b.hooks, "todowrite"), await before(b.hooks, "read")], [TODO_REFUSED, "ran", "ran"]);
    const c = await make(file);
    await say(c.hooks, REQUEST);
    await c.hooks.tool.start_single_task.execute({}, ctx);
    const got = []; for (let i = 0; i < 4; i++) got.push(await before(c.hooks, "bash"));
    assert.deepEqual(got, [TODO_REFUSED, TODO_REFUSED, TODO_SKIP, "ran"]);
    assert.deepEqual(stateOf(c.dir).choices[0].todo_first.skipped, true);
    assert.ok(events(c.dir).some((e) => e.event === "todo-first" && e.outcome === "skipped"));
  });

  test(`[${impl}] the end check through the follow-up path; then the list completed: nothing more`, async () => {
    const { hooks, dir } = await make(file);
    await say(hooks, REQUEST);
    await hooks.tool.start_single_task.execute({}, ctx);
    await before(hooks, "todowrite");
    await todoEvent(hooks, "completed", "pending");
    const p = await idle(hooks, dir);
    assert.deepEqual([p.kind, p.text], ["todo-check", check(["step 2"])]);
    await say(hooks, p.text);
    await todoEvent(hooks, "completed", "completed");
    assert.equal(await idle(hooks, dir), null);
    assert.deepEqual(events(dir).filter((e) => e.event === "followup").map((e) => [e.kind, e.n]), [["todo-check", 1]]);
    assert.deepEqual(stateOf(dir).choices[0].end_checks.map((x) => x.open), [["step 2"]]);
  });

  test(`[${impl}] multi: none of it applies`, async () => {
    const { hooks, dir } = await make(file);
    await say(hooks, REQUEST);
    await hooks.tool.start_multi_task.execute({}, ctx);
    await hooks.tool.file_tasks.execute({ tasks: [{ title: "A", details: "a" }, { title: "B", details: "b" }] }, ctx);
    assert.equal(await before(hooks, "read"), "ran");
    assert.ok(!events(dir).some((e) => /^todo-/.test(e.event)));
  });
}
