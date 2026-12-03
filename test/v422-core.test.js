// 0.4.2-3 (v4.2.2) in the state machine: final_report. finish_task / give_up_task take a `report` beside the handoff -- the
// handoff is what the remaining tasks need (shown to every later task, as in 0.4.2-2), the report is what the user reads at
// the end (kept with the task, shown to NO later task: not in the task context, the summarizer's prompt, a follow-up or a
// tool result). Once every task is closed the task context shows every task's report, and the closing request asks for the
// final summary from them. Failing-first: these cases fail on 0.4.2-2 (no report anywhere).
import test from "node:test";
import assert from "node:assert/strict";
import * as core from "../src/core.js";

const ALL = { file_map: true, test_rule: true, requirements_check: true, implicit_tasks: true, compaction_anchor: true, step_lists: true,
  request_words: true, planner_notes: true, done_notes: true, notes_any_task: true, start_gate: true, lean_tools: true,
  interactive_answers: true, typed_first_message: true, task_wording: true, file_first: true };
const REQUEST = "Three things:\n1. config.txt must read `limit = 10`.\n2. cache entries must expire after 60 s.\n3. page.txt needs `title: Home`.";
const TASKS = [{ title: "Raise the limit", details: "config.txt must read `limit = 10`." },
  { title: "Expire the cache", details: "cache entries must expire after 60 s." },
  { title: "Add the title", details: "page.txt needs `title: Home`." }];
const HANDOFF = (n) => `HANDOFF-${n}: changed file-${n}.txt (fn${n}); gotcha ${n}.`;
const REPORT = (n) => `REPORT-${n}: verified case ${n}; to try it, open page ${n}; constraint ${n} kept.`;
const LEAK = /benchmark|harness|grading|hidden test|graded/i;
const at = (n) => ({ at: 1e12 + n, message: `msg_${n}`, files: [], tool: true });

// the plugin's order: the request arrives (task 1, implicit), the list is started and filed over it
function filed(extra = { final_report: true }) {
  const s = core.newState("ses_r", "focus", { ...ALL, ...extra });
  core.seeRequest(s, REQUEST);
  core.startTaskList(s);
  core.fileTasks(s, TASKS, { request: REQUEST, git: null, files: [] });
  return s;
}
// close task n the way the adapter does (the tool, then the boundary its call makes)
function finish(s, n, report = REPORT(n)) {
  const r = core.finishTask(s, n, undefined, core.DEFAULTS, HANDOFF(n), report);
  core.markBoundary(s, n, at(n));
  return r;
}
const noReport = (text, where) => { for (const n of [1, 2, 3]) assert.doesNotMatch(String(text), new RegExp(`REPORT-${n}`), `${where}: report ${n} leaked`); };

test("0.4.2-3: final_report sits on the state only when on; each task then carries report: null", () => {
  assert.equal(core.VERSION, "0.4.3-2");
  const off = filed({});
  assert.equal("final_report" in off.features, false);
  assert.equal(off.tasks.some((t) => "report" in t), false, "off: the task objects are 0.4.2-2's");
  const on = filed();
  assert.equal(on.features.final_report, true);
  assert.deepEqual(on.tasks.map((t) => t.report), [null, null, null]);
  assert.equal(core.LIMITS.report, 20000);
});

test("the split: finish_task keeps the handoff and the report apart; the event records both sizes", () => {
  const s = filed();
  const r = core.finishTask(s, 1, undefined, core.DEFAULTS, HANDOFF(1), REPORT(1));
  assert.equal(s.tasks[0].handoff, HANDOFF(1));
  assert.equal(s.tasks[0].report, REPORT(1));
  assert.deepEqual(r.event, { event: "finished", id: 1, handoff_chars: HANDOFF(1).length, report_chars: REPORT(1).length });
  noReport(r.output, "finish_task's result (the next task)");
  assert.match(r.output, /Next: task 2 of 3/);
  // give_up_task too
  core.markBoundary(s, 1, at(1));
  const g = core.giveUpTask(s, 2, "cannot reach the cache", core.DEFAULTS, HANDOFF(2), REPORT(2));
  assert.equal(s.tasks[1].report, REPORT(2));
  assert.deepEqual(g.event, { event: "gave-up", id: 2, handoff_chars: HANDOFF(2).length, report_chars: REPORT(2).length });
  noReport(g.output, "give_up_task's result");
  // an empty or missing report is accepted (opencode shows every argument as required; nothing blocks closing a task)
  const e = filed();
  assert.match(core.finishTask(e, 1, undefined, core.DEFAULTS, HANDOFF(1)).output, /^Task 1 marked done\./);
  assert.equal(e.tasks[0].report, null);
  assert.deepEqual(core.finishTask(e, 2, undefined, core.DEFAULTS, "", "  ").event, { event: "finished", id: 2, handoff_chars: 0, report_chars: 0 });
  // the safety cap
  const big = filed();
  core.finishTask(big, 1, undefined, core.DEFAULTS, "h", "x".repeat(30000));
  assert.equal(big.tasks[0].report.length, 20000 + " [...]".length);
});

test("later tasks never see a report: task context, compaction prompt, checklist ask, follow-ups, tool results, list_tasks", () => {
  const s = filed();
  finish(s, 1);
  assert.equal(s.tasks[0].report, REPORT(1), "kept with the task (in the state, outside the conversation)");
  for (const cur of [2, 3]) {
    const block = core.systemBlock(s);
    assert.match(block, new RegExp(`The current task is task ${cur} of 3`));
    assert.ok(block.includes(`Handoff: ${HANDOFF(1)}`), `task ${cur} sees task 1's handoff`);   // (task 2 is set aside below: no handoff)
    noReport(block, `task ${cur}'s task context`);
    assert.doesNotMatch(block, /The reports the tasks wrote/);
    noReport(core.compactionContext(s), `task ${cur}'s compaction context`);
    noReport(core.summarizerPrompt(s), `task ${cur}'s summarizer prompt`);
    noReport(core.anchorAsk(s), `task ${cur}'s checklist ask`);
    noReport(core.listTasks(s).output, `list_tasks in task ${cur}`);
    noReport(core.taskNote(s, cur, "progress").output, `task_note in task ${cur}`);
    if (cur === 2) {
      const nudge = core.decide(s, core.DEFAULTS);                   // the model stopped with task 2 open
      assert.equal(nudge.kind, "nudge"); noReport(nudge.text, "the nudge");
      core.decide(s, core.DEFAULTS);
      const next = core.decide(s, core.DEFAULTS);                    // nudges used up: task 2 set aside, task 3 next
      assert.equal(next.kind, "next"); noReport(next.text, "the move-on follow-up");
      core.markBoundary(s, 2, { at: 1e12 + 20, message: null, files: [], tool: false });
      assert.equal(s.boundary.start_text, null);
    }
  }
});

test("all closed: the task context shows every task's handoff AND report; the closing request asks for the final summary from them", () => {
  const s = filed();
  finish(s, 1); finish(s, 2);
  const last = finish(s, 3);
  assert.match(last.output, /^Task 3 marked done\.\n\nAll tasks are closed \(3 done\)\./);
  assert.ok(last.output.endsWith(core.FINAL_SUMMARY), "the tool path: the closing request ends with the final-summary line");
  assert.equal(core.FINAL_SUMMARY, "Then end with your final summary for the user: build it from the tasks' reports in the task context, brought up to date with anything this last step found or changed.");
  assert.doesNotMatch(last.output, /Then stop\./);
  assert.equal(s.boundary.start_text, last.output.slice("Task 3 marked done.\n\n".length), "the final view opens with the same closing request");
  const block = core.systemBlock(s);
  assert.match(block, /The tasks, all now closed:/);
  for (const n of [1, 2, 3]) { assert.ok(block.includes(`Handoff: ${HANDOFF(n)}`)); assert.ok(block.includes(REPORT(n)), `report ${n} shown at the end`); }
  assert.equal(core.REPORT_HEAD, "The reports the tasks wrote for the final summary, one per task, in order:");
  const tail = block.slice(block.indexOf(core.REPORT_HEAD));
  assert.equal(tail, [core.REPORT_HEAD, `1. Raise the limit`, `   ${REPORT(1)}`, `2. Expire the cache`, `   ${REPORT(2)}`, `3. Add the title`, `   ${REPORT(3)}`, "</task_context>"].join("\n"));
  assert.ok(block.indexOf(core.REPORT_HEAD) > block.indexOf("Handoff: " + HANDOFF(3)), "after the task list");
  assert.deepEqual(core.reportSizes(s), { reports: 3, chars: [1, 2, 3].reduce((a, n) => a + REPORT(n).length, 0) });
  assert.doesNotMatch(block, LEAK);
  // a report spanning lines is indented under its task
  const m = filed(); finish(m, 1, "line one\nline two"); finish(m, 2); finish(m, 3);
  assert.match(core.systemBlock(m), /\n1\. Raise the limit\n {3}line one\n {3}line two\n2\. /);
});

test("all closed by the idle path (the last task set aside, no report): the same block, the closing follow-up asks for the summary", () => {
  const s = filed();
  finish(s, 1); finish(s, 2);
  for (let i = 0; i < 2; i++) core.decide(s, core.DEFAULTS);           // two nudges on task 3
  const fin = core.decide(s, core.DEFAULTS);
  assert.equal(fin.kind, "final");
  assert.match(fin.text, /^Task 3 of 3 \(Add the title\) is set aside as unfinished\.\nAll tasks are closed \(2 done, 1 set aside unfinished\)\./);
  assert.ok(fin.text.endsWith(core.FINAL_SUMMARY));
  core.markBoundary(s, 3, { at: 1e12 + 30, message: null, files: [], tool: false });
  const block = core.systemBlock(s);
  for (const n of [1, 2]) assert.ok(block.includes(REPORT(n)));
  const tail = block.slice(block.indexOf(core.REPORT_HEAD));
  assert.equal(tail, [core.REPORT_HEAD, "1. Raise the limit", `   ${REPORT(1)}`, "2. Expire the cache", `   ${REPORT(2)}`, "</task_context>"].join("\n"), "a task with no report is left out");
  assert.doesNotMatch(block, /undefined|null/);
  assert.deepEqual(core.reportSizes(s), { reports: 2, chars: REPORT(1).length + REPORT(2).length });
  // no report at all: no section
  const none = filed(); finish(none, 1, ""); finish(none, 2, null);
  core.finishTask(none, 3, undefined, core.DEFAULTS, HANDOFF(3)); core.markBoundary(none, 3, at(3));   // no report argument at all
  assert.doesNotMatch(core.systemBlock(none), /The reports the tasks wrote/);
  assert.equal(core.reportSizes(none), null);
});

test("a request that arrives after the list closed is a new current task: the reports are hidden again", () => {
  const s = filed();
  finish(s, 1); finish(s, 2); finish(s, 3);
  assert.ok(core.systemBlock(s).includes(REPORT(1)));
  core.seeRequest(s, "Now also add a footer to the page.");
  const block = core.systemBlock(s);
  assert.match(block, /The current task is task 4 of 4/);
  noReport(block, "a later request's task context");
  assert.equal(core.reportSizes(s), null);
});

test("an implicit task (nothing filed) closed with a report: stored, the result as before (the call's own text is in the conversation)", () => {
  const s = core.newState("ses_i", "focus", { ...ALL, final_report: true });
  core.seeRequest(s, "Fix the login loop.");
  const r = core.finishTask(s, 1, undefined, core.DEFAULTS, "h", "REPORT-1");
  assert.equal(r.output, "Task 1 marked done.");
  assert.equal(s.tasks[0].report, "REPORT-1");
  assert.equal(core.systemBlock(s), core.PRE_LIST_BLOCK_TASKS, "no list: the one line, no report section");
});

test("the texts the model reads with final_report on: the work rules, the continue line, the note lines say handoff AND report", () => {
  const s = filed();
  const block = core.systemBlock(s);
  assert.equal(core.WORK_RULES_REPORT, "When a task is done, call finish_task with its id, a handoff (what the remaining tasks need to know from this one) and a report (what the user should read about this task at the end). The next task then starts in a fresh conversation that shows the handoffs; the reports are kept for the final summary. If a task cannot be done, call give_up_task with its id, the reason, a handoff and a report.");
  assert.ok(block.includes(core.WORK_RULES_REPORT));
  assert.doesNotMatch(block, /call finish_task with its id and a handoff: /, "not 0.4.2-2's work rules");
  const nudge = core.decide(s, core.DEFAULTS);
  assert.ok(nudge.text.endsWith(core.CONTINUE_REPORT));
  assert.equal(core.CONTINUE_REPORT, "Continue working on this task. When it is done, call finish_task with a handoff for the remaining tasks and a report for the final summary; if it cannot be done, call give_up_task with the reason, a handoff and a report.");
  const note = core.taskNote(s, 1, "found it").output;
  assert.ok(note.endsWith(core.NOTE_OPEN_REPORT));
  assert.equal(core.NOTE_OPEN_REPORT, "This task is still open. When it is finished, call finish_task; its handoff (for the remaining tasks) and its report (for the final summary) are where the completion summary goes.");
  assert.ok(core.systemBlock(s).includes("A note does not finish a task: the completion summary goes in finish_task's handoff and report."));
  for (const t of [core.WORK_RULES_REPORT, core.CONTINUE_REPORT, core.NOTE_OPEN_REPORT, core.REPORT_HEAD, core.FINAL_SUMMARY, block]) assert.doesNotMatch(t, LEAK);
});

test("final_report off: every text and event is 0.4.2-2's", () => {
  const s = filed({});
  const r = core.finishTask(s, 1, undefined, core.DEFAULTS, HANDOFF(1), REPORT(1));
  assert.deepEqual(r.event, { event: "finished", id: 1 });
  assert.equal("report" in s.tasks[0], false);
  core.markBoundary(s, 1, at(1));
  const block = core.systemBlock(s);
  assert.ok(block.includes("When a task is done, call finish_task with its id and a handoff: what the remaining tasks need to know from this one."));
  core.finishTask(s, 2, undefined, core.DEFAULTS, HANDOFF(2)); core.markBoundary(s, 2, at(2));
  const last = core.finishTask(s, 3, undefined, core.DEFAULTS, HANDOFF(3));
  assert.match(last.output, /Then stop\.$/);
  core.markBoundary(s, 3, at(3));
  noReport(core.systemBlock(s), "0.4.2-2's closing block");
  assert.doesNotMatch(core.systemBlock(s), /The reports the tasks wrote/);
  assert.equal(core.reportSizes(s), null);
});
