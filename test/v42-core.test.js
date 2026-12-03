// 0.4.2 (v4.2), the state machine. Six focus features, each on by default in the adapter and off = 0.4.1 exactly
// (test/v42-compat.test.js):
//   done_notes          a task_note result ends with the task's status (open: finish_task and its handoff are where the
//                       completion summary goes); wherever notes are shown they are progress notes under the task's status
//   notes_any_task      a note can go on any task, a later one too; it shows when that task starts
//   start_gate          before any task list: ONE short line (call start_task_list if the request holds more than one
//                       separate problem); the planning instructions are start_task_list's result, then the planning block
//                       until file_tasks; no step-list line for a single problem; after a summary no todo-list rebuild for
//                       an implicit task that keeps none
//   lean_tools          (the adapter: short tool descriptions until the list is started)
//   interactive_answers inert unless the session's interaction mode says otherwise: "interactive" (an answer before any
//                       list joins the request, a message mid-task is a note on the current task, no follow-up at idle);
//                       "plan-first" (interactive until the first filing, file change or answer, then autonomous)
//   typed_first_message (the adapter: the first-message capture ignores synthetic text parts)
import test from "node:test";
import assert from "node:assert/strict";
import * as core from "../src/core.js";

const V41 = { file_map: true, test_rule: true, requirements_check: true, implicit_tasks: true, compaction_anchor: true, step_lists: true, request_words: true, planner_notes: true };
const NEW = { done_notes: true, notes_any_task: true, start_gate: true, lean_tools: true, interactive_answers: true, typed_first_message: true };
const V42 = { ...V41, ...NEW };
const REQUEST = "config.txt: the request limit is 5 but must be 10.\n1. the line must read `limit = 10`\n2. requests over 5 fail with \"429 Too Many Requests\" today";
const T = (n) => ({ title: `Problem ${n}`, details: `Details of problem ${n}: ERR-${n}.` });
const fresh = (features = V42) => core.newState("ses_v42", "focus", features);
const withRequest = (text = REQUEST, features = V42, opts) => { const s = fresh(features); core.seeRequest(s, text, opts); return s; };
const filed = (features = V42, n = 3) => { const s = withRequest(REQUEST, features); const r = core.fileTasks(s, Array.from({ length: n }, (_, i) => T(i + 1)), { files: [] }); assert.ok(!r.output.startsWith("Error"), r.output); return s; };
const finish = (s, id) => core.finishTask(s, id, undefined, core.DEFAULTS, `handoff ${id}`);
const todos = (...st) => st.map((status, i) => ({ id: `t${i}`, content: `step ${i + 1}`, status, priority: "high" }));
const STOP_ASK = "Continue if you have next steps, or stop and ask for clarification if you are unsure how to proceed.";
const NO_PLUMBING = /plugin|opencode|task.driver|\bdriver\b|state file|follow-up|nudge|automat|benchmark|harness|grading|hidden test/i;
const OPEN_LINE = "This task is still open. When it is finished, call finish_task; its handoff is where the completion summary goes.";
const LABEL = "Progress notes (written while working; the status above is what counts):";
const PRE = "<task_planning>\nIf the user's request contains more than one separate problem (for example several bugs, or several changes that can each be made on their own), call start_task_list before you start working. Otherwise just do the work.\n</task_planning>";
const C = (id, role, created, parts, extra = {}) => ({ info: { id, sessionID: "ses_v42", role, time: { created }, ...extra }, parts });
const afterCompaction = (summary = "## Task checklist\n- [done] limit\n\n## Objective\n- fix it") => [
  C("msg_c", "user", 100, [{ id: "pc", type: "compaction", auto: true }]),
  C("msg_s", "assistant", 101, [{ id: "ps", type: "text", text: summary }], { summary: true, parentID: "msg_c" }),
  C("msg_k", "user", 102, [{ id: "pk", type: "text", text: STOP_ASK, synthetic: true, metadata: { compaction_continue: true } }]),
];

test("0.4.2; the six v4.2 features sit on the state only when on, so with them off the state is 0.4.1's", () => {
  assert.equal(core.VERSION, "0.4.3-2");   // 0.4.3-2's build; its two features are not in these feature sets (0.4.2's state)
  assert.deepEqual(fresh().features, V42);
  assert.deepEqual(fresh(V41).features, V41, "off: exactly 0.4.1's eight keys");
  assert.ok(!("started" in fresh(V41)) && !("plan_phase" in fresh(V41)));
  assert.equal(core.newState("x", "tasks", V42).features, undefined, "tasks mode: never");
  for (const k of Object.keys(NEW)) assert.deepEqual(core.newState("x", "focus", { ...V41, [k]: true }).features, { ...V41, [k]: true }, k);
});

// ---- 1. DONE notes ----------------------------------------------------------------------------------------------

test("done notes: a note on an open task ends with the fixed open line; on a closed task it says the task is closed", () => {
  const s = filed();
  const r = core.taskNote(s, 1, "Task 1 done. Root cause: parse() dropped the last row.");
  assert.equal(r.output, `Noted for task 1 (Problem 1). Progress notes for this task so far:\n- Task 1 done. Root cause: parse() dropped the last row.\n\n${OPEN_LINE}`);
  assert.equal(s.tasks[0].status, "open", "a note never closes a task");
  finish(s, 1);
  const c = core.taskNote(s, 1, "one more finding");
  assert.ok(c.output.endsWith("\n\nThis task is closed (done)."), c.output);
  assert.ok(!c.output.includes("finish_task"));
  core.giveUpTask(s, 2, "no access", core.DEFAULTS, "h");
  assert.ok(core.taskNote(s, 2, "x").output.endsWith("\n\nThis task is closed (given up)."));
  // the implicit task (a single problem) gets the same fixed line
  const one = withRequest();
  assert.ok(core.taskNote(one, 1, "found it").output.endsWith(`\n\n${OPEN_LINE}`));
  // off: 0.4.1's result exactly
  const old = filed(V41);
  assert.equal(core.taskNote(old, 1, "x").output, "Noted for task 1 (Problem 1). Notes for this task so far:\n- x");
});

test("done notes: the task context shows notes as progress notes under the task's status; notes do not change the view key", () => {
  const s = filed();
  const empty = core.systemBlock(s);
  assert.ok(empty.includes("The current task is task 1 of 3: Problem 1\n\nDetails of problem 1: ERR-1.\n\nStatus: open.\nProgress notes: none yet."), empty);
  const key = core.viewKey(s);
  core.taskNote(s, 1, "Task 1 done. Root cause: parse().");
  assert.equal(core.viewKey(s), key, "a note within a task keeps the view key (the prompt cache)");
  assert.equal(core.systemBlock(s), empty, "byte-identical until the key changes");
  s.compactions += 1;                                   // a compaction re-renders: the note now shows, labelled
  const after = core.systemBlock(s);
  assert.ok(after.includes(`Details of problem 1: ERR-1.\n\nStatus: open.\n${LABEL}\n- Task 1 done. Root cause: parse().`), after);
  assert.ok(!after.includes("Notes recorded for this task"));
  // off: 0.4.1's wording
  const old = filed(V41); core.taskNote(old, 1, "x"); old.compactions += 1;
  assert.ok(core.systemBlock(old).includes("Notes recorded for this task:\n- x"));
});

test("done notes: the compaction context, the nudge, list_tasks and a set-aside task label the notes too", () => {
  const s = filed();
  core.taskNote(s, 1, "Task 1 done. Root cause: parse().");
  const ctx = core.compactionContext(s);
  assert.ok(ctx.includes(`1. [current, open] Problem 1\n   Status: open.\n   ${LABEL}\n   - Task 1 done. Root cause: parse().`), ctx);
  assert.ok(!ctx.includes("- note:"));
  const lt = core.listTasks(s).output;
  assert.ok(lt.includes(`Status: open.\n${LABEL}\n- Task 1 done. Root cause: parse().`), lt);
  const nudge = core.decide(s).text;
  assert.ok(nudge.startsWith("Task 1 of 3 (Problem 1) is still open."));
  assert.ok(nudge.includes(`Details of problem 1: ERR-1.\n\nStatus: open.\n${LABEL}\n- Task 1 done. Root cause: parse().\n\n`), nudge);
  core.decide(s); core.decide(s);                       // nudges used up: task 1 set aside without a handoff
  assert.equal(s.tasks[0].status, "unfinished");
  const blk = core.systemBlock(s);
  assert.ok(blk.includes(`1. [set aside: unfinished] Problem 1\n   ${LABEL}\n   - Task 1 done. Root cause: parse().`), blk);
});

// ---- 2. notes on any task ---------------------------------------------------------------------------------------

test("notes on any task: a note on a later task is kept there and shows, labelled, when that task starts (not before)", () => {
  const s = filed();
  const r = core.taskNote(s, 3, "task 1 found that src/b.js f() also needs the new flag");
  assert.ok(r.output.startsWith("Noted for task 3 (Problem 3)."), r.output);
  assert.ok(r.output.endsWith(OPEN_LINE));
  const t1 = core.systemBlock(s);
  assert.ok(!t1.includes("src/b.js f()"), "not in task 1's context");
  const next = finish(s, 1).output;
  assert.ok(!next.includes("src/b.js f()"), "task 2 is next");
  const toThree = finish(s, 2).output;
  assert.ok(toThree.includes(`Next: task 3 of 3: Problem 3\n\nDetails of problem 3: ERR-3.\n\nStatus: open.\n${LABEL}\n- task 1 found that src/b.js f() also needs the new flag`), toThree);
  const t3 = core.systemBlock(s);
  assert.ok(t3.includes(`The current task is task 3 of 3: Problem 3\n\nDetails of problem 3: ERR-3.\n\nStatus: open.\n${LABEL}\n- task 1 found that src/b.js f() also needs the new flag`), t3);
});

test("notes on any task: the work rules say so; off keeps 0.4.1's 'for the current task' line", () => {
  const blk = core.systemBlock(filed());
  assert.ok(blk.includes("Use task_note to record findings and progress for a task, including something a later task will need (notes are kept with the task list), add_task if you find another separate problem, and list_tasks to see the whole list. A note does not finish a task: the completion summary goes in finish_task's handoff."), blk);
  assert.ok(core.systemBlock(filed(V41)).includes("Use task_note to record findings and progress for the current task (notes are kept with the task list), add_task"));
  const only = core.systemBlock(filed({ ...V41, notes_any_task: true }));
  assert.ok(only.includes("for a task, including something a later task will need (notes are kept with the task list), add_task if you find another separate problem, and list_tasks to see the whole list.\n"), only);
});

// ---- 3. a single problem: one line, then the planning instructions only when asked for ---------------------------

test("start gate: before any list the block is one short line; no step-list line, no planning instructions", () => {
  const s = withRequest();
  assert.equal(core.systemBlock(s), PRE);
  assert.equal(core.systemBlock(fresh()), PRE, "nothing seen yet: the same line");
  assert.ok(!core.systemBlock(s).includes("todo"));
  assert.equal(core.listStarted(s), false);
  // a later request after a filed list (a single problem again): no step-list line in its task context
  const f = filed(); for (const id of [1, 2, 3]) finish(f, id);
  core.seeRequest(f, "Now also log every refused request.");
  const later = core.systemBlock(f);
  assert.ok(later.includes("The current task is task 4 of 4") && !later.includes(core.STEPS_REQUEST), later);
  // off: 0.4.1's planning block with the step-list line
  assert.equal(core.systemBlock(withRequest(REQUEST, V41)), core.PLANNING_BLOCK_V4);
});

test("start gate: start_task_list returns the planning instructions; the planning block shows until file_tasks", () => {
  const s = withRequest();
  const r = core.startTaskList(s);
  assert.equal(r.event.event, "started");
  assert.ok(core.listStarted(s) && s.started && s.started.via === "start_task_list");
  const lines = [
    "Call file_tasks now, with one task per separate problem in the request.",
    "Write each task out completely and losslessly: put every detail from the request that matters for that problem into the task (symptoms, exact error messages and quoted text, expected behaviour, constraints, names of files, functions or features and where to look), so that the task can be done later from its own text without re-reading the request. Do not shorten or summarize details away; when unsure whether a detail matters, include it.",
    "A task can also carry notes on what you saw in the code for it: the files, functions and constraints that matter. Only what you saw in the code.",
    "Order the tasks so that a task comes after any task it depends on. If a task depends on a change made in another task (for example a button, a function or a field that the other task adds), say so in its details.",
    "After filing, work on the tasks one at a time, in order. Each task after the first starts in a fresh conversation that shows the request, the task list with what the earlier tasks handed off, the files changed so far, and the task itself.",
  ];
  assert.equal(r.output, ["Task list started.", ...lines].join("\n"));
  assert.equal(core.systemBlock(s), ["<task_planning>", ...lines, "</task_planning>"].join("\n"));
  assert.ok(!core.systemBlock(s).includes("todo"), "no step-list line before filing");
  assert.ok(core.startTaskList(s).output.startsWith("The task list is already started.\n"));
  core.fileTasks(s, [T(1), T(2)], { files: [] });
  assert.match(core.systemBlock(s), /^<task_context>/);
  assert.ok(core.systemBlock(s).includes(core.STEPS_TASK), "filed tasks keep their step-list line");
  assert.equal(core.startTaskList(s).output, "2 tasks are already filed; use add_task to add another one, or list_tasks to see them.");
  // without planner notes the notes line is not there
  const nn = withRequest(REQUEST, { ...V42, planner_notes: false });
  assert.ok(!core.startTaskList(nn).output.includes("notes"));
});

test("start gate: file_tasks or add_task without start_task_list still work (and count as starting the list)", () => {
  const s = withRequest();
  const r = core.fileTasks(s, [T(1), T(2)], { files: [] });
  assert.ok(r.output.startsWith("Filed 2 tasks:"), r.output);
  assert.equal(s.started.via, "file_tasks");
  const a = withRequest();
  core.addTask(a, T(2));
  assert.equal(a.started.via, "add_task");
  assert.ok(core.listStarted(a));
});

test("start gate: after a summary an implicit task with no step list gets the request back but no todo-list rebuild", () => {
  const s = withRequest();
  core.noteCompacting(s, 50);
  const r = core.anchorView(s, afterCompaction());
  assert.deepEqual(r.added, { reinsert: true, checklist: true, continue: true });
  assert.equal(r.msgs[0].parts[0].text, `My original request, repeated word for word from the start of this conversation:\n\n${REQUEST}\n\n`);
  assert.equal(r.msgs[1].parts.length, 1, "nothing added after the summary");
  assert.equal(r.msgs[2].parts[0].text, "Continue with the task.");
  // the checklist ask for the summarizer stays (the request-saving part)
  assert.ok(core.anchorAsk(s).includes(`<original-request>\n${REQUEST}\n</original-request>`));
  // a model that keeps a todo list on its own: it is asked to bring it in line, as in 0.4.1
  const k = withRequest();
  core.noteTodos(k, todos("completed", "pending"));
  core.noteCompacting(k, 50);
  const rk = core.anchorView(k, afterCompaction());
  assert.equal(rk.added.todo_ask, true);
  assert.ok(rk.msgs[1].parts.at(-1).text.startsWith("\n\nNext: use the todowrite tool"));
  // filed tasks: unchanged (step list + line)
  const f = filed(); core.noteCompacting(f, 50);
  assert.equal(core.anchorView(f, afterCompaction()).added.todo_ask, true);
  // off: 0.4.1 asks for the rebuild on an implicit task too
  const o = withRequest(REQUEST, V41); core.noteCompacting(o, 50);
  assert.equal(core.anchorView(o, afterCompaction()).added.todo_ask, true);
});

// ---- 4. the interaction mode ------------------------------------------------------------------------------------

test("interaction: autonomous (or no mode) is 0.4.1: an answer before filing is a new task, a mid-task message is appended as one", () => {
  for (const mode of [undefined, "autonomous", "something else"]) {
    const s = withRequest(REQUEST, V42, { interaction: mode });
    const e = core.seeRequest(s, "Use 10, not 12.", { interaction: mode });
    assert.equal(e.event, "implicit-task");
    assert.deepEqual(s.tasks.map((t) => [t.id, t.status, t.closed_by]), [[1, "done", "next-request"], [2, "open", null]]);
    assert.ok(!("plan_phase" in s));
    assert.equal(core.quietIdle(s, mode), false);
  }
});

test("interactive: an answer before any list joins the request; task 1 stays open with its original anchor", () => {
  const s = withRequest(REQUEST, V42, { interaction: "interactive" });
  const e = core.seeRequest(s, "Use 10, not 12.", { interaction: "interactive" });
  assert.deepEqual(e, { event: "answer-added", task: 1, chars: "Use 10, not 12.".length });
  assert.equal(s.tasks.length, 1);
  assert.equal(s.tasks[0].status, "open");
  assert.equal(s.tasks[0].details, `${REQUEST}\n\nAdded later:\nUse 10, not 12.`);
  core.noteCompacting(s, 50);
  assert.equal(s.anchor.kind, "original");
  assert.ok(core.anchorView(s, afterCompaction()).msgs[0].parts[0].text.startsWith(`My original request, repeated word for word from the start of this conversation:\n\n${REQUEST}\n\nAdded later:\nUse 10, not 12.`));
  // a re-sent original request still continues the task; continue texts too
  assert.equal(core.seeRequest(s, REQUEST, { interaction: "interactive" }).event, "continued");
  assert.equal(core.seeRequest(s, STOP_ASK, { interaction: "interactive" }).event, "continued");
  // filing then takes the request with the answer
  core.startTaskList(s);
  core.fileTasks(s, [T(1), T(2)], { files: [] });
  assert.equal(s.request, `${REQUEST}\n\nAdded later:\nUse 10, not 12.`);
  // the model had closed the request itself: the answer reopens it
  const d = withRequest(REQUEST, V42);
  core.finishTask(d, 1, undefined, core.DEFAULTS, "h");
  assert.equal(core.seeRequest(d, "That is not fixed yet.", { interaction: "interactive" }).event, "answer-added");
  assert.deepEqual(d.tasks.map((t) => [t.status, t.closed_by]), [["open", null]]);
});

test("interactive: a message mid-task is a progress note on the current task, not a new task", () => {
  const s = filed();
  const e = core.seeRequest(s, "Yes, keep the old format for imports.", { interaction: "interactive" });
  assert.deepEqual(e, { event: "user-note", task: 1, chars: "Yes, keep the old format for imports.".length });
  assert.equal(s.tasks.length, 3);
  assert.deepEqual(s.tasks[0].notes, [{ text: "From the user: Yes, keep the old format for imports.", by: "user" }]);
  // all tasks closed: a new message is a new request (0.4.1)
  for (const id of [1, 2, 3]) finish(s, id);
  assert.equal(core.seeRequest(s, "Now also log refused requests.", { interaction: "interactive" }).event, "implicit-task");
});

test("interactive: no follow-up at idle (no nudge, no set-aside, no step follow-up); autonomous unchanged", () => {
  const s = filed();
  assert.equal(core.quietIdle(s, "interactive"), true);
  assert.equal(core.quietIdle(s, "autonomous"), false);
  const one = withRequest(); core.noteTodos(one, todos("pending"));
  assert.equal(core.quietIdle(one, "interactive"), true);
  const off = filed({ ...V42, interactive_answers: false });
  assert.equal(core.quietIdle(off, "interactive"), false, "the feature off: the mode is ignored");
  assert.equal(core.seeRequest(withRequest(REQUEST, { ...V42, interactive_answers: false }), "x y z", { interaction: "interactive" }).event, "implicit-task");
});

test("plan-first: while the mode reads plan-first, a typed message joins the request and an idle is quiet; then autonomous", () => {
  // the mode's owner publishes "plan-first" while its window is open, "autonomous" after
  const s = withRequest(REQUEST, V42, { interaction: "plan-first" });
  assert.equal(core.planPhase(s), "planning", "the window this plugin saw open is recorded");
  assert.equal(core.quietIdle(s, "plan-first"), true, "the question round: no follow-up");
  // this plugin sees the answer first (the mode still reads plan-first): it joins the request, the window is recorded closed
  const e = core.seeRequest(s, "Use 10.", { interaction: "plan-first" });
  assert.equal(e.event, "answer-added"); assert.equal(e.plan_phase_ended, "answer");
  assert.equal(s.plan_phase.ended.why, "answer");
  assert.equal(core.quietIdle(s, "autonomous"), false, "the owner switched: autonomous from here");
  assert.equal(core.seeRequest(s, "And 20 for admins.", { interaction: "autonomous" }).event, "implicit-task", "0.4.1's handling");
  // the owner switches the mode on the answer before this plugin sees it: the answer still joins the request
  const k = withRequest(REQUEST, V42, { interaction: "plan-first" });
  const ek = core.seeRequest(k, "Use 10.", { interaction: "autonomous" });
  assert.equal(ek.event, "answer-added"); assert.equal(ek.plan_phase_ended, "answer");
  assert.equal(k.tasks.length, 1);
  assert.equal(core.seeRequest(k, "And 20 for admins.", { interaction: "autonomous" }).event, "implicit-task");
  // the owner closed the window at a tool call: the next sync records it, and a later message is autonomous
  const c = withRequest(REQUEST, V42, { interaction: "plan-first" });
  assert.equal(core.syncPlanPhase(c, "plan-first", 3), null, "still open");
  assert.deepEqual(core.syncPlanPhase(c, "autonomous", 4), { why: "window-closed", at: 4 });
  assert.equal(core.seeRequest(c, "Also X.", { interaction: "autonomous" }).event, "implicit-task");
  // this plugin's own ends (filing, a file change) are recorded; while the mode still reads plan-first the mode decides
  const f = withRequest(REQUEST, V42, { interaction: "plan-first" });
  core.fileTasks(f, [T(1), T(2)], { files: [] });
  assert.deepEqual(core.endPlanPhase(f, "filed", 7), { why: "filed", at: 7 });
  assert.equal(core.endPlanPhase(f, "changed", 8), null, "ends once");
  assert.equal(core.quietIdle(f, "plan-first"), true, "the mode still reads plan-first: quiet");
  assert.equal(core.quietIdle(f, "autonomous"), false);
  assert.equal(core.seeRequest(f, "a mid-task message", { interaction: "autonomous" }).event, "implicit-task");
  // never seen in plan-first: no window at all
  assert.equal(core.planPhase(withRequest()), null);
  assert.equal(core.endPlanPhase(withRequest(), "filed", 1), null);
  assert.equal(core.notePlanFirst(withRequest(REQUEST, { ...V42, interactive_answers: false }), "plan-first"), false);
});

test("everything v4.2 adds that the model reads is plain workflow language", () => {
  const s = withRequest();
  const f = filed(); core.taskNote(f, 2, "x"); f.compactions += 1;
  const shown = [core.systemBlock(s), core.startTaskList(withRequest()).output, core.taskNote(filed(), 1, "n").output, core.systemBlock(f), core.compactionContext(f)];
  for (const t of shown) assert.doesNotMatch(t, NO_PLUMBING, t);
});
