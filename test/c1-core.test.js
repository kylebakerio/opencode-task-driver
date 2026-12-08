// 0.4.4-c1's core: the closing request never reaches a request worked as one task, by any route and however it came to be closed (a
// state file an older build wrote can hold a closed one); the todo seam; the one-line replies. Failing-first: the first cases fail on
// 0.4.3-2 (OTD_CORE=<its src/core.js>).
import test from "node:test";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
const core = await import(process.env.OTD_CORE ? pathToFileURL(process.env.OTD_CORE).href : "../src/core.js");

const BASE = { file_map: true, test_rule: true, requirements_check: true, implicit_tasks: true, compaction_anchor: true, request_words: true, planner_notes: true, done_notes: true,
  notes_any_task: true, start_gate: true, lean_tools: true, interactive_answers: true, typed_first_message: true, task_wording: true, file_first: true, final_report: true, choice_gate: true, choice_one_task: true };
const C1 = { ...BASE, todo_off: true, hide_tools: true, single_inert: true, short_bash: true };
const V432 = { ...BASE, step_lists: true, single_todo_first: true, single_todo_end_check: true };
const fresh = (f = C1) => { const s = core.newState("s", "focus", f); core.seeRequest(s, "Fix the login loop."); return s; };
const CLOSED = /All tasks are closed|now closed/;

for (const how of ["done", "given_up", "unfinished"]) {
  test(`a one-task request already ${how}: no follow-up, no block, no clean slate says the tasks are closed (prompt path, start text)`, () => {
    for (const choice of ["single", "no_choice"]) {
      const s = fresh();
      if (choice === "single") core.startChoice(s, "single"); else for (const st of "123") core.choiceGate(s, "read", { step: st });
      s.tasks[0].status = how; s.tasks[0].closed_by = how === "unfinished" ? "driver" : "model";
      for (let i = 0; i < 3; i++) assert.equal(core.decide(s), null, choice);
      assert.equal(s.final_pass, null); assert.equal(s.prompts, 0);
      assert.doesNotMatch(String(core.systemBlock(s)), CLOSED);
      const b = core.markBoundary(s, 99, { at: 5, message: null, tool: true });
      assert.doesNotMatch(String(b && b.start_text), CLOSED);
    }
  });
}

test("tool path: finish_task and give_up_task on it are answered with one line and change nothing", () => {
  const s = fresh(); core.startChoice(s, "single");
  for (const t of ["finish_task", "give_up_task", "file_tasks", "add_task", "task_note", "list_tasks"]) assert.equal(core.inertReply(s, t, 1), core.INERT_TEXT, t);
  assert.equal(core.inertReply(null, "file_tasks"), core.INERT_TEXT, "no state (a sub-agent's session)");
});

test("a later one-task request after a filed list: never closed by a tool, no closing request for it, the open filed tasks still driven", () => {
  const s = fresh(); core.startChoice(s, "multi"); core.fileTasks(s, [{ title: "A", details: "a" }, { title: "B", details: "b" }]);
  core.seeRequest(s, "One more thing.");
  const last = s.tasks[s.tasks.length - 1]; assert.equal(last.implicit, true);
  assert.equal(core.inertReply(s, "finish_task", last.id), core.INERT_TEXT); assert.equal(core.inertReply(s, "finish_task", 1), null);
  assert.equal(core.decide(s).kind, "nudge", "task A is still open");
  for (const t of s.tasks) t.status = "done";
  assert.equal(core.decide(s), null);
  assert.equal(s.final_pass, null);
});

test("a filed list still gets its closing request, once (both routes)", () => {
  const s = fresh(); core.startChoice(s, "multi"); core.fileTasks(s, [{ title: "A", details: "a" }]);
  assert.match(core.finishTask(s, 1, undefined, core.DEFAULTS, "h", "r").output, CLOSED);
  assert.equal(core.decide(s), null);
  const t = fresh(); core.startChoice(t, "multi"); core.fileTasks(t, [{ title: "A", details: "a" }]); t.tasks[0].status = "unfinished";
  const d = core.decide(t); assert.equal(d.kind, "final"); assert.match(d.text, CLOSED);
});

test("the todo seam: off, nothing is kept or asked; on (todo_off absent), 0.4.3-2's texts and gates", () => {
  const s = fresh(); assert.equal(core.startChoice(s, "single").output, "Noted: work on the request as one task.");
  assert.equal(core.noteTodos(s, [{ content: "x", status: "pending" }]), false); assert.equal(core.decide(s), null);
  assert.equal(core.todoFirstGate(s, "read", { step: "1" }), null);
  const forced = fresh({ ...V432, ...C1 }); core.startChoice(forced, "single");          // todo_off wins over the old options
  assert.equal(core.todoFirstGate(forced, "read", { step: "1" }), null); assert.equal("todo_first" in forced.choices[0], false);
  const on = fresh({ ...V432, hide_tools: true, single_inert: true, short_bash: true });
  assert.equal(core.startChoice(on, "single").output, core.TODO_GUIDE);
  assert.equal(core.todoFirstGate(on, "read", { step: "1" }).block, core.TODO_FIRST_REFUSED);
});

test("shortBash: every line of it once, in opencode's values; null for what it does not know", () => {
  for (const t of ["", "Executes a given bash command", null]) assert.equal(core.shortBash(t), null);
});
