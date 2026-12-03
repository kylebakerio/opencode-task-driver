// 0.4.2.1 (v4.2.1; build 0.4.2-1) in the state machine: the file-first gate (start_task_list -> every tool but the filing
// ones refused with how to file; the FILE_FIRST_LIMIT-th refusal or failed filing cancels the list: the no-list state, no
// re-arm for that request; one strike per step), add_task before a filed list, a single task shown once, the task wording.
import test from "node:test";
import assert from "node:assert/strict";
import * as core from "../src/core.js";

const ALL = { file_map: true, test_rule: true, requirements_check: true, implicit_tasks: true, compaction_anchor: true, step_lists: true,
  request_words: true, planner_notes: true, done_notes: true, notes_any_task: true, start_gate: true, lean_tools: true,
  interactive_answers: true, typed_first_message: true };
const REQUEST = "Fix the login loop.\nAlso the dashboard 500s when the list is empty.";
const fresh = (extra = { task_wording: true, file_first: true }) => {
  const s = core.newState("ses_c", "focus", { ...ALL, ...extra });
  core.seeRequest(s, REQUEST);
  return s;
};

test("0.4.2.1: its two features sit on the state only when on, so with them off the state is 0.4.2's", () => {
  assert.equal(core.VERSION, "0.4.3-2");   // 0.4.2-3 (v4.2.2) adds final_report, off here (core features are opt-in)
  const off = core.newState("ses_c", "focus", ALL);
  assert.equal("file_first" in off, false);
  assert.equal("task_wording" in off.features, false);
  assert.equal("file_first" in off.features, false);
  const on = fresh();
  assert.deepEqual(on.file_first, { blocked: 0, round: 0, failed: 0, failed_round: 0, blocked_tools: [], step: null, failed_step: null, cancelled: null });
  assert.equal(on.features.task_wording, true); assert.equal(on.features.file_first, true);
});

const HOW = "Call file_tasks with `tasks`, a list with one entry for each separate task in the request. Each entry has a short `title` and `details` that carry every detail the request gives for that task (what is wrong or wanted, exact error messages and quoted text, expected behaviour, constraints, files and where to look). A request that is a single task is filed as one entry.";

test("the gate: nothing before start_task_list; then everything but file_tasks / add_task / list_tasks is refused, with how to file", () => {
  const s = fresh();
  assert.equal(core.fileFirstGate(s, "bash"), null, "not started");
  core.startTaskList(s);
  assert.deepEqual([...core.FILE_FIRST_ALLOWED], ["file_tasks", "add_task", "list_tasks"]);
  for (const t of core.FILE_FIRST_ALLOWED) assert.equal(core.fileFirstGate(s, t), null, t);
  for (let n = 1; n < core.FILE_FIRST_LIMIT; n++) assert.deepEqual(core.fileFirstGate(s, "read"), { block: core.FILE_FIRST_TEXT, event: { event: "blocked", tool: "read", n } });
  assert.equal(core.FILE_FIRST_LIMIT, 3);
  assert.equal(core.FILING_HOW, HOW);
  assert.equal(core.FILE_FIRST_TEXT, `Not run: the task list is started and its tasks are not filed yet, so no other tool runs until they are. ${HOW}`);
  const filed = fresh();
  core.startTaskList(filed);
  core.fileFirstGate(filed, "read");
  core.fileTasks(filed, [{ title: "A", details: "a" }, { title: "B", details: "b" }]);
  assert.equal(core.fileFirstGate(filed, "read"), null, "filed: nothing refused");
});

test("the deadlock guard: the 3rd refusal cancels the list -- back to the no-list state, and the gate does not re-arm for the request", () => {
  const s = fresh();
  core.startTaskList(s);
  core.fileFirstGate(s, "bash"); core.fileFirstGate(s, "bash");
  const third = core.fileFirstGate(s, "bash");
  assert.deepEqual(third, { block: core.CANCEL_TEXT, event: { event: "blocked", tool: "bash", n: 3 }, cancel: { event: "list-cancelled", why: "refused", blocked: 3, failed: 0, task: 1 } });
  assert.equal(core.CANCEL_TEXT, "Not run: there is no task list for this request after all, so just do the work or answer the request. Make this call again to run it.", "the cancelling refusal says the list is gone (not 'call file_tasks')");
  assert.equal(s.started, null);
  assert.equal(core.listStarted(s), false);
  assert.equal(core.isListCancelled(s), true);
  assert.deepEqual([s.tasks.length, s.tasks[0].implicit, s.tasks[0].details], [1, true, REQUEST], "the request is still task 1, nothing filed");
  for (let i = 0; i < 5; i++) assert.equal(core.fileFirstGate(s, "bash"), null, "nothing refused any more");
  assert.equal(core.systemBlock(s), null, "the normal prompt: no block, not even the one line");
  assert.deepEqual(core.startTaskList(s), { output: core.NO_LIST_TEXT, event: { event: "start-declined", why: "cancelled" } });
  assert.equal(s.started, null);
  assert.equal(core.fileFirstGate(s, "bash"), null);
  assert.equal(core.NO_LIST_TEXT, "No task list for this request: just do the work or answer the request.");
  // a later request (a new message) is its own: the one line again, start_task_list starts, its own count of three
  core.seeRequest(s, "Now also add a footer to the page.");
  assert.equal(core.isListCancelled(s), false);
  assert.equal(core.systemBlock(s), core.PRE_LIST_BLOCK_TASKS);
  assert.match(core.startTaskList(s).output, /^Task list started\./);
  assert.deepEqual(core.fileFirstGate(s, "bash").event, { event: "blocked", tool: "bash", n: 1 });
  assert.equal(s.file_first.blocked, 4);
});

test("the model may still file after a cancellation (filing without start_task_list, as in 0.4.2)", () => {
  const s = fresh();
  core.startTaskList(s);
  for (let i = 0; i < 3; i++) core.fileFirstGate(s, "bash");
  const r = core.fileTasks(s, [{ title: "A", details: "a" }, { title: "B", details: "b" }]);
  assert.match(r.output, /^Filed 2 tasks:/);
  assert.equal(core.isListCancelled(s), false);
  assert.match(core.systemBlock(s), /^<task_context>/);
});

test("task wording: the one line and the start lines; the wording off is 0.4.2's", () => {
  const s = fresh();
  assert.equal(core.systemBlock(s), core.PRE_LIST_BLOCK_TASKS);
  const r = core.startTaskList(s);
  assert.equal(r.output, ["Task list started.", ...core.START_LINES_TASKS].join("\n"));
  assert.equal(core.START_LINES_TASKS[0], "Call file_tasks now, before any other tool, with one task for each separate task in the request.");
  assert.equal(core.START_LINES_TASKS[4], "If the request turns out to be a single task, file it as one task.");
  const old = fresh({});
  assert.equal(core.systemBlock(old), core.PRE_LIST_BLOCK);
  assert.match(core.startTaskList(old).output, /A task can also carry notes on what you saw in the code for it/);
  assert.equal(core.fileFirstGate(old, "bash"), null, "file_first off: nothing refused");
});

test("start_task_list again: refused with guidance on calling file_tasks (Kyle 11-27); it counts, and the cancelling one says there is no list", () => {
  const s = fresh();
  core.startTaskList(s);
  const again = core.fileFirstGate(s, "start_task_list");
  assert.deepEqual(again, { block: core.START_AGAIN_TEXT, event: { event: "blocked", tool: "start_task_list", n: 1 } });
  assert.equal(core.START_AGAIN_TEXT, `The task list is already started; the next step is to file its tasks. ${HOW}`);
  for (const t of [core.START_AGAIN_TEXT, core.FILE_FIRST_TEXT]) {
    assert.match(t, /Call file_tasks with `tasks`/); assert.match(t, /one entry for each separate task in the request/);
    assert.match(t, /every detail the request gives/); assert.match(t, /single task is filed as one entry/);
    assert.doesNotMatch(t, /\.\.\.|[{}\[\]"]|shape|example/i, "described in words: no example call, no placeholder to copy (0.4.2-2)");
    assert.doesNotMatch(t, /problem/i);
  }
  core.fileFirstGate(s, "start_task_list");
  assert.deepEqual(core.fileFirstGate(s, "start_task_list").block, core.NO_LIST_TEXT);
  assert.equal(s.started, null);
});

test("one strike per step: calls a response makes in parallel are all refused but count once", () => {
  const s = fresh();
  core.startTaskList(s);
  const step1 = ["glob", "read", "read", "read"].map((t) => core.fileFirstGate(s, t, { step: "p:1" }));
  assert.ok(step1.every((v) => v && v.block === core.FILE_FIRST_TEXT && !v.cancel), "all four refused, no cancel");
  assert.deepEqual(step1.map((v) => [v.event.n, !!v.event.same_step]), [[1, false], [1, true], [1, true], [1, true]]);
  assert.deepEqual([s.file_first.blocked, s.file_first.round], [4, 1]);
  assert.ok(!core.fileFirstGate(s, "grep", { step: "p:2" }).cancel);
  const third = core.fileFirstGate(s, "grep", { step: "p:3" });
  assert.equal(third.block, core.CANCEL_TEXT); assert.ok(third.cancel);
  assert.equal(core.fileFirstGate(s, "read", { step: "p:3" }), null, "the rest of the cancelling step runs");
  // a new start (a later request) starts its own count
  core.seeRequest(s, "Now also add a footer.");
  core.startTaskList(s);
  assert.deepEqual([s.file_first.round, s.file_first.step], [0, null]);
  assert.equal(core.fileFirstGate(s, "read", { step: "p:3" }).event.n, 1, "the same step key after a new start still counts");
});

test("a malformed file_tasks / add_task (opencode's invalid stand-in) runs and counts as a failed filing; the 3rd cancels", () => {
  const s = fresh();
  core.startTaskList(s);
  const bad = (step) => core.fileFirstGate(s, "invalid", { step, args: { tool: "file_tasks", error: "JSON Parse error: Unterminated string" } });
  const one = bad("p:1");
  assert.deepEqual(one, { failed: { event: { event: "filing-failed", tool: "file_tasks", why: "malformed", n: 1 }, note: `${core.MALFORMED_JSON}\n\n${HOW}` } });
  assert.equal(core.MALFORMED_JSON, "The tasks are not filed: file_tasks could not read this call's arguments because they are not valid JSON.");
  assert.equal(core.FILING_RETRY, `The tasks are not filed yet. ${HOW}`);
  assert.equal(bad("p:1").failed.event.same_step, true, "twice in one step: one strike");
  const two = core.fileFirstGate(s, "invalid", { step: "p:2", args: { tool: "add_task", error: "Invalid input: expected string, received undefined" } }).failed;
  assert.deepEqual(two.event, { event: "filing-failed", tool: "add_task", why: "malformed", n: 2 });
  assert.equal(two.note, `${core.MALFORMED_FIELDS}\n\n${HOW}`, "not a JSON error: a field missing or of the wrong type");
  assert.equal(core.MALFORMED_FIELDS, "The tasks are not filed: file_tasks could not read this call's arguments because a field is missing or has the wrong type.");
  const three = bad("p:3");
  assert.deepEqual(three.failed, { event: { event: "filing-failed", tool: "file_tasks", why: "malformed", n: 3 }, note: `${core.MALFORMED_JSON} ${core.CANCEL_NOTE}`,
    cancel: { event: "list-cancelled", why: "failed", blocked: 0, failed: 3, task: 1 } });
  assert.equal(core.CANCEL_NOTE, "There is no task list for this request after all: just do the work or answer the request.");
  assert.equal(s.started, null); assert.equal(core.isListCancelled(s), true);
  assert.equal(core.fileFirstGate(s, "invalid", { step: "p:4", args: { tool: "file_tasks", error: "x" } }), null, "after the cancel: nothing counted");
  assert.equal(core.systemBlock(s), null);
});

test("failed filings and refusals are counted apart: two refusals and two failed filings do not cancel", () => {
  const s = fresh();
  core.startTaskList(s);
  core.fileFirstGate(s, "read", { step: "a" }); core.fileFirstGate(s, "bash", { step: "b" });
  assert.ok(!core.fileFirstFailed(s, "file_tasks", "error", { step: "c" }).cancel);
  assert.ok(!core.fileFirstGate(s, "invalid", { step: "d", args: { tool: "file_tasks", error: "x" } }).failed.cancel);
  assert.ok(s.started, "still started");
  assert.deepEqual([s.file_first.round, s.file_first.failed_round], [2, 2]);
  assert.equal(core.fileFirstFailed(s, "file_tasks", "error", { step: "e" }).cancel.why, "failed");
  assert.equal(core.fileFirstFailed(s, "file_tasks", "error", { step: "f" }), null, "cancelled: not counted");
  const off = fresh({ task_wording: true });
  core.startTaskList(off);
  assert.equal(core.fileFirstFailed(off, "file_tasks"), null, "file_first off: nothing counted");
});

test("a malformed call of any other tool is refused as that tool would be (and counts as a refusal)", () => {
  const s = fresh();
  core.startTaskList(s);
  assert.deepEqual(core.fileFirstGate(s, "invalid", { step: "a", args: { tool: "bash", error: "x" } }), { block: core.FILE_FIRST_TEXT, event: { event: "blocked", tool: "invalid:bash", n: 1 } });
  assert.equal(core.fileFirstGate(s, "invalid", { step: "b", args: {} }).event.tool, "invalid:?");
  assert.deepEqual(s.file_first.blocked_tools, ["invalid:bash", "invalid:?"]);
});

test("add_task while the list is started and nothing is filed: the added task takes over from the request (it is task 1)", () => {
  const s = fresh();
  core.startTaskList(s);
  const r = core.addTask(s, { title: "Login loop", details: "Fix the login loop." });
  assert.equal(r.output, "Added task 1 of 1: Login loop. It is now the current task. If the request has other separate tasks, add each of them with add_task before you start on this one.");
  assert.deepEqual(r.event, { event: "added", id: 1, title: "Login loop", first: true });
  assert.deepEqual(s.tasks.map((t) => [t.id, t.title, !!t.implicit]), [[1, "Login loop", false]], "the request is not a task of its own");
  assert.equal(s.request, REQUEST, "the request is the background");
  assert.equal(core.fileFirstGate(s, "bash"), null, "filed: the gate is open");
  assert.match(core.addTask(s, { title: "Dashboard 500", details: "The dashboard 500s when the list is empty." }).output, /^Added task 2 of 2: Dashboard 500\. The current task is still task 1/);
  assert.deepEqual(s.tasks.map((t) => t.title), ["Login loop", "Dashboard 500"]);
  assert.match(core.addTask(fresh(), { title: "" }).output, /^Error: task has no title/, "a bad add_task is still an error");
  // not started (a separate task found while working): 0.4.2's -- the request becomes task 1, the new one task 2
  const w = fresh();
  core.addTask(w, { title: "Footer", details: "Add a footer." });
  assert.deepEqual(w.tasks.map((t) => [t.id, !!t.implicit]), [[1, false], [2, false]]); assert.equal(w.tasks[1].title, "Footer");
  assert.equal(w.tasks[0].details, REQUEST);
});

test("a request filed as a single task is shown once: the request verbatim, a pointer under the task's title, its notes kept", () => {
  const s = fresh();
  core.startTaskList(s);
  core.fileTasks(s, [{ title: "Login loop", details: "Fix the login loop.", notes: "auth.js redirect()" }]);
  const b = core.systemBlock(s);
  assert.equal(b.split(REQUEST).length, 2, "the request once");
  assert.equal(b.split("Fix the login loop.").length, 2, "the model's copy (a part of the request) is not shown again");
  assert.ok(b.includes(`${core.REQUEST_ONE}\n\n<request>\n${REQUEST}\n</request>`), b);
  assert.ok(b.includes(`The current task is task 1 of 1: Login loop\n\n${core.REQUEST_IS_TASK}\n\n${core.PLANNER_NOTES_HEAD}\nauth.js redirect()`), b);
  assert.doesNotMatch(b, /the parts of it outside the current task are separate tasks/);
  // the summarizer's checklist follows the request's own words
  assert.ok(core.anchorAsk(s).includes(`<current-task>\nTask 1 of 1: Login loop\n\n${REQUEST}\n</current-task>`));
  // closed: the request still shown (the closing request check re-reads it), once
  core.finishTask(s, 1, undefined, core.DEFAULTS, "done");
  assert.equal(core.systemBlock(s).split(REQUEST).length, 2);
  // two tasks: the usual task context (each task's own text)
  const two = fresh();
  core.startTaskList(two);
  core.fileTasks(two, [{ title: "A", details: "Fix the login loop." }, { title: "B", details: "The dashboard 500s." }]);
  assert.match(core.systemBlock(two), /The current task is task 1 of 2: A\n\nFix the login loop\./);
  assert.match(core.systemBlock(two), /the parts of it outside the current task are separate tasks/);
  // task_wording off: 0.4.2's (the request and the task's own text)
  const old = fresh({ file_first: true });
  core.startTaskList(old);
  core.fileTasks(old, [{ title: "Login loop", details: "Fix the login loop." }]);
  assert.match(core.systemBlock(old), /The current task is task 1 of 1: Login loop\n\nFix the login loop\./);
});

test("a task whose text is the request (add_task over a request being worked) shows the pointer, not a second copy", () => {
  const s = fresh();
  core.addTask(s, { title: "Footer", details: "Add a footer." });   // not started: the request becomes task 1
  const b = core.systemBlock(s);
  assert.equal(b.split(REQUEST).length, 2, "the request once");
  assert.match(b, new RegExp(`The current task is task 1 of 2: .*\n\n${core.REQUEST_IS_TASK.replace(/[.]/g, "\\.")}`));
});

test("a new request while the last one's list is started but unfiled: the gate is the new request's own (not the old start)", () => {
  const s = fresh();
  core.startTaskList(s);
  core.fileFirstGate(s, "read");
  assert.deepEqual(core.seeRequest(s, "Now also add a footer to the page."), { event: "implicit-task", id: 2, chars: 34, unstarted: true });
  assert.equal(s.started, null);
  assert.equal(core.fileFirstGate(s, "read"), null, "nothing refused for the new request");
  assert.equal(core.systemBlock(s), core.PRE_LIST_BLOCK_TASKS, "the one line again");
  assert.match(core.startTaskList(s).output, /^Task list started\./);
  assert.equal(core.fileFirstGate(s, "read").event.n, 1, "its own count");
  // a continue text, a re-sent request or an answer (interactive) is the same request: still started
  const c = fresh();
  core.startTaskList(c);
  assert.equal(core.seeRequest(c, REQUEST).event, "continued");
  assert.equal(core.seeRequest(c, "Please go on.", { continueTexts: ["Please go on."] }).event, "continued");
  assert.equal(core.seeRequest(c, "Use the v2 API.", { interaction: "interactive" }).event, "answer-added");
  assert.ok(c.started, "still started");
  // file_first off: 0.4.2's (the start stays)
  const old = fresh({ task_wording: true });
  core.startTaskList(old);
  assert.equal(core.seeRequest(old, "Now also add a footer to the page.").unstarted, undefined);
  assert.ok(old.started);
});

test("no special placeholder rule (0.4.2-2): a title or details that is empty or only whitespace is an error that says which and why", () => {
  const s = fresh();
  core.startTaskList(s);
  assert.match(core.fileTasks(s, [{ title: "...", details: "..." }]).output, /^Filed 1 task:/, "dots are text like any other (no list of placeholders to keep)");
  const e = fresh();
  core.startTaskList(e);
  assert.equal(core.fileTasks(e, [{ title: "Login loop", details: "Fix it." }, { title: "Dashboard", details: "   " }]).output,
    'Error: task 2 ("Dashboard") has no details: write out everything from the request that matters for it');
  assert.equal(core.fileTasks(e, [{ title: " \n ", details: "x" }]).output, "Error: task 1 has no title");
  assert.equal(core.addTask(e, { title: "A", details: "" }).output, 'Error: task ("A") has no details: write out everything from the request that matters for it');
  assert.ok(e.tasks.every((t) => t.implicit), "nothing filed");
});
