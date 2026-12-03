// 0.4.3-1 (v4.3-1) in the state machine: choice_gate (Kyle 11-28: "Let's try your modified wording as 4.2.3"). Before any
// list, the one line is a forced start choice (wording A): start_multi_task enters
// 0.4.2-3's task-list flow (start_task_list's instructions, file first, handoffs + reports), start_single_task works the
// request as one task (0.4.2-3's no-list flow). Any other tool call before the choice is refused (one strike per step); the
// 3rd strike proceeds as one task ("no_choice"); a text-only stop before the choice gets ONE re-prompt. Failing-first:
// these cases fail on 0.4.2-3 (no choice gate).
import test from "node:test";
import assert from "node:assert/strict";
import * as core from "../src/core.js";

const ALL = { file_map: true, test_rule: true, requirements_check: true, implicit_tasks: true, compaction_anchor: true, step_lists: true,
  request_words: true, planner_notes: true, done_notes: true, notes_any_task: true, start_gate: true, lean_tools: true,
  interactive_answers: true, typed_first_message: true, task_wording: true, file_first: true, final_report: true };
const REQUEST = "Three things:\n1. config.txt must read `limit = 10`.\n2. cache entries must expire after 60 s.\n3. page.txt needs `title: Home`.";
const TASKS = [{ title: "A", details: "a" }, { title: "B", details: "b" }, { title: "C", details: "c" }];
// wording A, byte for byte
const GATE = "Before you start working, call one of these two tools: if the user's request is multiple discrete tasks that can be split up and worked on sequentially, call start_multi_task(); otherwise, if it is one task (even if it may have many sub-tasks as you work towards completion), call start_single_task().";
const TODO_GUIDE = "Start a todo list (todowrite) for this task: what the request asks for, in its own words, with the steps you plan beside it. Keep one item in progress at a time, and mark an item completed only once its change is made and checked. Update the list in the same message as your next tool call, not as a step of its own.\nBefore your final message, look at the list. If an item is still open, work on it.\nIn a long session, earlier context may be replaced by a summary. The todo list carries over, so keep it current.";
const LEAK = /benchmark|harness|grading|hidden test|graded|trial/i;
const fresh = (extra = { choice_gate: true }) => { const s = core.newState("ses_c", "focus", { ...ALL, ...extra }); core.seeRequest(s, REQUEST); return s; };

test("0.4.3-1: choice_gate sits on the state only when on; the one line is the forced choice (wording A, exactly)", () => {
  assert.equal(core.VERSION, "0.4.3-2");
  const off = fresh({});
  assert.equal("choice_gate" in off.features, false);
  assert.equal("choices" in off, false);
  assert.equal(core.systemBlock(off), core.PRE_LIST_BLOCK_TASKS, "off: 0.4.2-3's one line");
  const s = fresh();
  assert.equal(core.CHOICE_GATE, GATE);
  assert.equal(core.CHOICE_BLOCK, `<task_planning>\n${GATE}\n</task_planning>`);
  assert.equal(core.systemBlock(s), core.CHOICE_BLOCK);
  assert.deepEqual([...core.CHOICE_TOOLS], ["start_multi_task", "start_single_task"]);
  assert.deepEqual(s.choices, []);
  // the gate needs start_gate (it replaces it): without it, nothing changes
  const noGate = fresh({ choice_gate: true, start_gate: false });
  assert.equal(core.choicePending(noGate), false);
});

test("start_multi_task: the task-list flow of 0.4.2-3 (start_task_list's result, file first, handoffs and reports)", () => {
  const s = fresh();
  const r = core.startChoice(s, "multi", { step: "p:1" });
  const ref = fresh({});
  const old = core.startTaskList(ref);
  assert.equal(r.output, old.output, "the same instructions as start_task_list");
  assert.deepEqual(r.event, { event: "choice", choice: "multi", tool: "start_multi_task", via: "tool", calls_before: 0, refused: 0, task: 1 });
  assert.deepEqual(r.also, [{ event: "started", via: "start_multi_task" }]);
  assert.equal(s.started.via, "start_multi_task");
  assert.equal(core.systemBlock(s), core.systemBlock(ref), "the started block, as 0.4.2-3's");
  assert.equal(core.choicePending(s), false);
  assert.equal(core.choiceGate(s, "read"), null, "after the choice the choice gate refuses nothing");
  assert.equal(core.fileFirstGate(s, "read", { step: "p:2" }).block, core.FILE_FIRST_TEXT, "file first applies as before");
  assert.equal(core.fileFirstGate(s, "start_multi_task", { step: "p:2" }).block, core.START_AGAIN_TEXT, "start_multi_task again: how to file, as start_task_list again");
  assert.equal(core.fileFirstGate(s, "start_single_task", { step: "p:2" }).block, core.FILE_FIRST_TEXT);
  core.fileTasks(s, TASKS, { request: REQUEST });
  assert.match(core.systemBlock(s), /^<task_context>/);
  assert.equal(core.startChoice(s, "single").output, core.MULTI_AGAIN);
  assert.deepEqual(s.choices.map((c) => [c.choice, c.tool, c.via]), [["multi", "start_multi_task", "tool"]]);
});

test("start_single_task: no task list, nothing refused, no block (the choice is made); the record says so", () => {
  const s = fresh();
  const r = core.startChoice(s, "single", { step: "p:1" });
  assert.equal(r.output, core.SINGLE_TEXT);
  assert.equal(core.SINGLE_TEXT, TODO_GUIDE, "the single reply is the todo guidance (Kyle 11-28: it moved here from the system prompt)");
  assert.equal(core.TODO_GUIDE, TODO_GUIDE);
  assert.deepEqual(r.event, { event: "choice", choice: "single", tool: "start_single_task", via: "tool", calls_before: 0, refused: 0, task: 1 });
  assert.equal(core.systemBlock(s), null, "the normal prompt from here");
  for (const t of ["read", "bash", "edit", "todowrite"]) { assert.equal(core.choiceGate(s, t), null); assert.equal(core.fileFirstGate(s, t), null); }
  assert.deepEqual([s.tasks.length, s.tasks[0].implicit, s.started], [1, true, null]);
  assert.equal(core.startChoice(s, "single").output, core.SINGLE_AGAIN);
  assert.equal(core.decide(s, core.DEFAULTS), null, "no follow-up for a request worked as one task");
  // changing its mind later: start_multi_task starts the list (as file_tasks would file one in 0.4.2-3's no-list flow)
  const ch = core.startChoice(s, "multi");
  assert.match(ch.output, /^Task list started\./);
  assert.deepEqual(ch.event, { event: "choice-changed", from: "single", to: "multi", task: 1 });
  assert.equal(s.choices[0].choice, "single", "the first choice is the record");
  assert.equal(s.choices[0].changed.to, "multi");
});

test("refusals: any other call before the choice is refused, one strike per step; the 3rd strike proceeds as one task", () => {
  const s = fresh();
  assert.equal(core.CHOICE_REFUSED, "Not run: before anything else, call start_single_task() or start_multi_task(): nothing else first.");
  const a = core.choiceGate(s, "read", { step: "p:1" });
  assert.deepEqual(a, { block: core.CHOICE_REFUSED, event: { event: "choice-refused", tool: "read", n: 1 } });
  assert.deepEqual(core.choiceGate(s, "glob", { step: "p:1" }), { block: core.CHOICE_REFUSED, event: { event: "choice-refused", tool: "glob", n: 1, same_step: true } });
  for (const t of ["file_tasks", "add_task", "list_tasks", "todowrite", "start_task_list"]) assert.equal(core.choiceGate(s, t, { step: "p:2" }).block, core.CHOICE_REFUSED, t);
  assert.equal(core.choiceGate(s, "start_multi_task", { step: "p:3" }), null, "the start tools run");
  assert.equal(core.choiceGate(s, "start_single_task", { step: "p:3" }), null);
  assert.equal(core.choiceGate(s, "invalid", { step: "p:3", args: { tool: "start_single_task", error: "x" } }), null, "a malformed start call: its own error, no strike");
  assert.equal(core.choiceGate(s, "invalid", { step: "p:4", args: { tool: "bash", error: "x" } }).event.tool, "invalid:bash");
  const c = s.choices[0];
  assert.deepEqual([c.refused, c.refused_calls, c.calls_before, c.choice], [3, 8, 8, 'no_choice'], "p:1, p:2, p:4: the 3rd strike decided");
  const fresh2 = fresh();
  core.choiceGate(fresh2, "bash", { step: "q:1" }); core.choiceGate(fresh2, "bash", { step: "q:2" });
  const third = core.choiceGate(fresh2, "bash", { step: "q:3" });
  assert.equal(core.NO_CHOICE_TEXT, "Not run: no choice is needed any more, so work on the request as one task. Make this call again to run it.");
  assert.deepEqual(third, { block: core.NO_CHOICE_TEXT, event: { event: "choice-refused", tool: "bash", n: 3 },
    decided: { event: "choice", choice: "no_choice", tool: null, via: "refusals", calls_before: 3, refused: 3, task: 1 } });
  assert.equal(core.choiceGate(fresh2, "bash", { step: "q:4" }), null, "the 4th call runs");
  assert.equal(core.systemBlock(fresh2), null, "proceeds as one task: the normal prompt");
  assert.equal(core.startChoice(fresh2, "single").output, core.SINGLE_AGAIN);
  // a choice after refusals records how many calls came before it
  const late = fresh();
  core.choiceGate(late, "read", { step: "r:1" }); core.choiceGate(late, "grep", { step: "r:1" });
  assert.deepEqual(core.startChoice(late, "single").event, { event: "choice", choice: "single", tool: "start_single_task", via: "tool", calls_before: 2, refused: 1, task: 1 });
  assert.deepEqual(late.choices[0].refused_tools, ["read", "grep"]);
  for (const t of [core.CHOICE_REFUSED, core.NO_CHOICE_TEXT, core.CHOICE_FIRST, core.SINGLE_TEXT, core.SINGLE_AGAIN, core.MULTI_AGAIN, core.CHOICE_BLOCK]) assert.doesNotMatch(t, LEAK);
});

test("a text-only stop before the choice gets ONE re-prompt (the follow-up path); a second stop: none, recorded as no_choice", () => {
  const s = fresh();
  const p = core.decide(s, core.DEFAULTS);
  assert.equal(core.CHOICE_FIRST, "Before anything else, call start_single_task() or start_multi_task(): nothing else first.");
  assert.deepEqual(p, { kind: "choice", task: 1, text: core.CHOICE_FIRST });
  assert.equal(s.prompts, 1); assert.equal(s.choices[0].reprompted, true);
  assert.equal(core.decide(s, core.DEFAULTS), null, "once only");
  assert.deepEqual([s.choices[0].choice, s.choices[0].via], ["no_choice", "reprompt"]);
  assert.equal(core.systemBlock(s), null);
  // chosen after the re-prompt: a normal choice
  const t = fresh();
  core.decide(t, core.DEFAULTS);
  assert.equal(core.startChoice(t, "multi").event.choice, "multi");
  assert.equal(t.choices[0].reprompted, true);
  // the cap still binds
  const capped = fresh(); capped.prompts = core.DEFAULTS.maxPrompts;
  assert.equal(core.decide(capped, core.DEFAULTS), null);
});

test("a new request is its own choice; continue texts are not", () => {
  const s = fresh();
  core.startChoice(s, "single");
  core.seeRequest(s, "Please continue.", { continueTexts: ["Please continue."] });
  assert.equal(core.choicePending(s), false, "a continue text: the same request");
  core.seeRequest(s, "Now also add a footer to the page.");
  assert.equal(core.choicePending(s), true);
  assert.equal(core.systemBlock(s), core.CHOICE_BLOCK);
  core.startChoice(s, "multi");
  assert.deepEqual(s.choices.map((c) => [c.task, c.choice]), [[1, "single"], [2, "multi"]]);
});

test("choice_gate off: every text and decision is 0.4.2-3's", () => {
  const s = fresh({});
  assert.equal(core.choiceGate(s, "read"), null);
  assert.equal(core.decide(s, core.DEFAULTS), null);
  assert.equal(core.systemBlock(s), core.PRE_LIST_BLOCK_TASKS);
  core.startTaskList(s);
  assert.equal(core.fileFirstGate(s, "start_task_list").block, core.START_AGAIN_TEXT);
});
