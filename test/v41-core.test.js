// 0.4.1 (v4.1), the state machine: a filed task may carry the model's own notes from a first look at the code, kept
// apart from the task's text (the request's own words). They are shown in the task context of THAT task only, under a
// heading that says they are not verified, and nowhere else: not in the other tasks' lines, the tool results, the
// follow-ups, the summarizer's prompt or the checklist ask. With the option off (planner_notes) the state is 0.4.0's.
import test from "node:test";
import assert from "node:assert/strict";
import * as core from "../src/core.js";

const V4 = { file_map: true, test_rule: true, requirements_check: true, implicit_tasks: true, compaction_anchor: true, step_lists: true, request_words: true };
const V41 = { ...V4, planner_notes: true };
const HEAD = "Notes from a first look at the code (not verified; check before relying on them):";
const NOTE2 = "src/pass.js: grantPass() runs in the browser; the server never checks it.\ncompleteBooking() in src/book.js is shared with task 3.";
const TASKS = [
  { title: "Problem 1", details: "Details 1: ERR-1." },
  { title: "Problem 2", details: "Details 2: ERR-2.", notes: NOTE2 },
  { title: "Problem 3", details: "Details 3: ERR-3." },
];
const fresh = (features = V41) => core.newState("ses_v41", "focus", features);
const filed = (tasks = TASKS, features = V41) => { const s = fresh(features); const r = core.fileTasks(s, tasks, { request: "fix these three problems" }); assert.ok(!r.output.startsWith("Error"), r.output); return s; };
const count = (s, sub) => s.split(sub).length - 1;
const finish = (s, id) => core.finishTask(s, id, undefined, core.DEFAULTS, `handoff ${id}`);

test("0.4.1; planner_notes sits on the state only when on, so with it off the state is 0.4.0's", () => {
  assert.equal(core.VERSION, "0.4.3-2");   // 0.4.3-2's build (0.4.2's options and its own off); the v4.2 features are not in these feature sets (0.4.1's state)
  assert.deepEqual(fresh().features, V41);
  assert.deepEqual(fresh(V4).features, V4, "off: exactly 0.4.0's seven keys");
  assert.equal(core.newState("x", "tasks", V41).features, undefined, "tasks mode: never");
});

test("the notes are stored with their task, apart from its text; absent when not given, empty or a bare 'none'", () => {
  const s = filed();
  assert.deepEqual(s.tasks.map((t) => t.details), ["Details 1: ERR-1.", "Details 2: ERR-2.", "Details 3: ERR-3."]);
  assert.equal(s.tasks[1].planner_notes, NOTE2);
  assert.ok(!("planner_notes" in s.tasks[0]) && !("planner_notes" in s.tasks[2]), "no key on a task without notes");
  assert.deepEqual(s.tasks[1].notes, [], "the task_note list is its own");
  const odd = filed([
    { title: "a", details: "x", notes: "   " }, { title: "b", details: "y", notes: "None." }, { title: "c", details: "z", notes: ["  a.js: f() ", "", "b.js: g()"] },
    { title: "d", details: "w", notes: null }, { title: "e", details: "v", notes: "n/a" }, { title: "f", details: "u", notes: "  keep me  " },
  ]);
  assert.deepEqual(odd.tasks.map((t) => t.planner_notes), [undefined, undefined, "- a.js: f()\n- b.js: g()", undefined, undefined, "keep me"]);
  // the schema asks for a string; another shape is kept as written, not dropped
  const obj = filed([{ title: "a", details: "x", notes: { "a.js": "f() is shared" } }, { title: "b", details: "y", notes: 42 }, { title: "c", details: "z", notes: false }]);
  assert.deepEqual(obj.tasks.map((t) => t.planner_notes), ['{"a.js":"f() is shared"}', "42", undefined]);
  // a JSON string for the list (local models do that) keeps them too
  const js = filed(JSON.stringify(TASKS));
  assert.equal(js.tasks[1].planner_notes, NOTE2);
  // option off: dropped like any other unknown field (0.4.0)
  const off = filed(TASKS, V4);
  assert.ok(off.tasks.every((t) => !("planner_notes" in t)));
  assert.deepEqual(off.tasks, filed(TASKS.map(({ notes, ...t }) => t), V4).tasks);
});

test("filing over the implicit task (the request is task 1): each filed task keeps its own notes", () => {
  const s = fresh();
  core.seeRequest(s, "1. fix a\n2. fix b\n3. fix c");
  core.taskNote(s, 1, "read a.js first");
  core.fileTasks(s, TASKS, {});
  assert.deepEqual(s.tasks.map((t) => [t.id, t.planner_notes]), [[1, undefined], [2, NOTE2], [3, undefined]]);
  assert.deepEqual(s.tasks[0].notes, [{ text: "read a.js first" }], "what was noted before filing stays task 1's");
});

test("the task context shows the notes, labelled, for the task they belong to, and only there", () => {
  const s = filed();
  const t1 = core.renderFocusBlock(s);
  assert.equal(count(t1, HEAD), 0, "task 1 has none: no heading");
  assert.ok(!t1.includes("grantPass"), "task 2's notes are not shown while task 1 is current");
  finish(s, 1);
  const t2 = core.renderFocusBlock(s);
  assert.equal(count(t2, HEAD), 1);
  assert.ok(t2.includes(`The current task is task 2 of 3: Problem 2\n\nDetails 2: ERR-2.\n\n${HEAD}\n${NOTE2}\n\nNotes recorded for this task: none yet.`), t2);
  assert.equal(count(t2, "grantPass"), 1, "once, in the current task; the task list line is the title only");
  // with notes recorded too: the first-look notes come right after the task's text, the recorded notes after them
  core.taskNote(s, 2, "the server-side check is in api/pass.js");
  s.view = null;
  const t2n = core.renderFocusBlock(s);
  assert.ok(t2n.includes(`Details 2: ERR-2.\n\n${HEAD}\n${NOTE2}\n\nNotes recorded for this task:\n- the server-side check is in api/pass.js`), t2n);
  finish(s, 2);
  const t3 = core.renderFocusBlock(s);
  assert.equal(count(t3, HEAD), 0); assert.ok(!t3.includes("grantPass"), "a closed task's notes are not carried on");
  finish(s, 3);
  const closed = core.renderFocusBlock(s);
  assert.ok(!closed.includes(HEAD) && !closed.includes("grantPass"));
});

test("after a compaction the task context still shows them (re-rendered); the summarizer and the checklist never do", () => {
  const s = filed();
  finish(s, 1);
  const before = core.systemBlock(s);
  s.compactions += 1;
  const after = core.systemBlock(s);
  assert.notEqual(s.view.key.split(":")[1], "0");
  assert.equal(after, before);
  assert.equal(count(after, HEAD), 1);
  for (const t of [core.compactionContext(s), core.summarizerPrompt(s), core.anchorAsk(s), core.anchorAsk(s, "## Goal")]) {
    assert.ok(t && !t.includes("grantPass") && !t.includes(HEAD), t);
  }
  assert.ok(core.anchorAsk(s).includes("<current-task>\nTask 2 of 3: Problem 2\n\nDetails 2: ERR-2.\n</current-task>"), "the checklist follows the task's own words");
});

test("every other text is 0.4.0's: tool results, follow-ups, list_tasks, the compaction texts carry no notes", () => {
  // the same session with and without notes on task 2 (option on): every text the model sees outside the task context
  const run = (tasks) => {
    const s = fresh(), out = [];
    out.push(core.fileTasks(s, tasks, { request: "fix these three problems" }).output);
    out.push(core.listTasks(s).output);
    out.push(finish(s, 1).output);
    out.push(core.listTasks(s).output);
    out.push(core.compactionContext(s), core.summarizerPrompt(s), core.anchorAsk(s));
    out.push(core.decideTasks(s).text, core.decideTasks(s).text, core.decideTasks(s).text);   // nudge, nudge, next
    out.push(core.giveUpTask(s, 3, "cannot", core.DEFAULTS, "h").output);
    return out;
  };
  const withNotes = run(TASKS), without = run(TASKS.map(({ notes, ...t }) => t));
  assert.deepEqual(withNotes, without);
  assert.ok(!withNotes.join("\n").includes("grantPass"));
});

test("add_task takes no notes (0.4.0's add_task)", () => {
  const s = filed();
  core.addTask(s, { title: "Problem 4", details: "Details 4.", notes: "x.js: y()" });
  assert.ok(!("planner_notes" in s.tasks[3]));
});

test("the heading reads as a normal user's words", () => {
  const s = filed();
  finish(s, 1);
  const shown = core.renderFocusBlock(s);
  const at = shown.indexOf(HEAD);
  assert.doesNotMatch(shown.slice(at, at + HEAD.length), /plugin|opencode|driver|planner|benchmark|harness/i);
});
