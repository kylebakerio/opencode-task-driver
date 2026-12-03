// 0.4.0 (v4), the state machine: every session is a task list (the request is task 1 when nothing is filed; a new user
// message is a new task), a step list per task (opencode's todo list, mirrored from todo.updated), the compaction anchor
// scoped to the current task (checklist for the summarizer; after the summary the task's words, the step list and the
// todo-list line; "Continue with the task."), and the "repeat the request" wording for filing.
import test from "node:test";
import assert from "node:assert/strict";
import * as core from "../src/core.js";

const V4 = { file_map: true, test_rule: true, requirements_check: true, implicit_tasks: true, compaction_anchor: true, step_lists: true, request_words: true };
const REQUEST = "config.txt: the request limit is 5 but must be 10.\n1. the line must read `limit = 10`\n2. requests over 5 fail with \"429 Too Many Requests\" today";
const T = (n) => ({ title: `Problem ${n}`, details: `Details of problem ${n}: ERR-${n}.` });
const fresh = (features = V4) => core.newState("ses_v4", "focus", features);
const withRequest = (text = REQUEST, features = V4) => { const s = fresh(features); core.seeRequest(s, text); return s; };
const todos = (...st) => st.map((status, i) => ({ id: `t${i}`, content: `step ${i + 1}`, status, priority: "high" }));
const NO_PLUMBING = /plugin|opencode|task.driver|\bdriver\b|state file|follow-up|nudge|automat|benchmark/i;
const STOP_ASK = "Continue if you have next steps, or stop and ask for clarification if you are unsure how to proceed.";

test("0.4.0; the v4 features sit on the state only when on, so with them off the state is 0.3.2's", () => {
  assert.equal(core.VERSION, "0.4.3-2");   // 0.4.3-2's build (0.4.2's options and its own off); planner_notes and the v4.2 features are not in these feature sets (0.4.0's state)
  assert.deepEqual(fresh().features, V4);
  const old = core.newState("x", "focus", { file_map: true, test_rule: true, requirements_check: true });
  assert.deepEqual(Object.keys(old.features), ["file_map", "test_rule", "requirements_check"]);
  assert.deepEqual(Object.keys(core.newState("x", "focus", { implicit_tasks: true }).features),
    ["file_map", "test_rule", "requirements_check", "implicit_tasks", "compaction_anchor", "step_lists", "request_words"]);
  assert.equal(core.newState("x", "tasks", V4).features, undefined, "tasks mode: never");
});

test("the request is task 1 when nothing is filed: the user's words verbatim, no tool call", () => {
  const s = fresh();
  const e = core.seeRequest(s, REQUEST);
  assert.equal(e.event, "implicit-task"); assert.equal(e.id, 1);
  assert.equal(s.tasks.length, 1);
  const t = s.tasks[0];
  assert.equal(t.details, REQUEST); assert.equal(t.implicit, true); assert.equal(t.status, "open");
  assert.equal(t.title, "config.txt: the request limit is 5 but must be 10.");
  assert.equal(core.currentTask(s), t);
  // `opencode run "<text>"` stores the message quoted with inner quotes escaped: undone
  const q = fresh(); core.seeRequest(q, '"say \\"hi\\" twice"');
  assert.equal(q.tasks[0].details, 'say "hi" twice');
  // a long first line makes a clipped title; the text itself is kept up to 32,000 characters
  const l = fresh(); core.seeRequest(l, "x".repeat(300) + "\nmore");
  assert.equal(l.tasks[0].title, "x".repeat(77) + "...");
  assert.equal(l.tasks[0].details, "x".repeat(300) + "\nmore");
  // v4 off: nothing happens
  const off = core.newState("x", "focus", { file_map: true });
  assert.equal(core.seeRequest(off, REQUEST), null); assert.equal(off.tasks.length, 0);
});

test("a new user message is a new task; continue texts and a re-sent request continue the current one", () => {
  const s = withRequest();
  const CONT = "Please continue the work on your own according to your own best judgement, I'll come back to check your work when you're done.";
  assert.deepEqual(core.seeRequest(s, CONT, { continueTexts: [CONT] }), { event: "continued", task: 1, why: "continue text" });
  assert.equal(core.seeRequest(s, ` ${STOP_ASK}\n`).event, "continued", "opencode's own continue text, sent as a message");
  assert.equal(core.seeRequest(s, `"${CONT}"`, { continueTexts: [CONT] }).event, "continued", "quoted by opencode run");
  const resend = core.seeRequest(s, "(The original task is repeated below; continue working on it.)\n\n" + REQUEST);
  assert.deepEqual(resend, { event: "continued", task: 1, why: "repeats the current task" });
  assert.equal(s.tasks.length, 1);
  const e = core.seeRequest(s, "Also add `title: Home` to page.txt.");
  assert.equal(e.event, "implicit-task"); assert.equal(e.id, 2);
  assert.deepEqual(s.tasks.map((t) => [t.id, t.status, t.closed_by, t.implicit]), [[1, "done", "next-request", true], [2, "open", null, true]]);
  assert.equal(core.currentTask(s).details, "Also add `title: Home` to page.txt.");
  // a short current text is only a repeat when the message is exactly it
  const short = withRequest("fix it");
  assert.equal(core.seeRequest(short, "fix it please, and the docs").event, "implicit-task");
  // empty, or the 40-task cap: nothing added
  assert.equal(core.seeRequest(s, "   "), null);
  const full = withRequest();
  for (let i = 0; i < 45; i++) core.seeRequest(full, `request ${i}`);
  assert.equal(full.tasks.length, 40);
});

test("a re-sent request longer than the 32,000 characters kept still continues the task", () => {
  const big = "line of the request\n".repeat(2000);           // 40,000 characters
  const s = withRequest(big);
  assert.ok(s.tasks[0].details.endsWith("\n[... the rest of the request is cut here]"));
  assert.equal(core.seeRequest(s, "(The original task is repeated below; continue working on it.)\n\n" + big).event, "continued");
  assert.equal(s.tasks.length, 1);
});

test("filed tasks: a new message is appended after them; the current filed task stays current", () => {
  const s = withRequest();
  core.fileTasks(s, [T(1), T(2)]);
  const e = core.seeRequest(s, "One more thing: update the README.");
  assert.equal(e.id, 3);
  assert.deepEqual(s.tasks.map((t) => [t.id, t.status, !!t.implicit]), [[1, "open", false], [2, "open", false], [3, "open", true]]);
  assert.equal(core.currentTask(s).id, 1);
});

// Probe C (coordinator 11-25 ~05:00): replacing the planning block's "Write each task out completely and losslessly ..." line
// with "For each task, give a short title and the request's own words about that problem." made the model compress task
// texts (0.82-1.13x, one list dropped a real detail) without reliably stopping its guesses; arm B -- the request's-own-words
// TOOL texts with the planning block UNCHANGED -- was the best tested. So v4's planning block is 0.3.2's, exactly, with only
// the step-list line added before its closing tag; request_words changes the tool texts only.
const PLANNING_032 = [
  "<task_planning>",
  "If the user's request contains more than one separate problem (for example several bugs, or several changes that can each be made on their own), call the file_tasks tool before you start working, with one task per problem.",
  "Write each task out completely and losslessly: put every detail from the request that matters for that problem into the task (symptoms, exact error messages and quoted text, expected behaviour, constraints, names of files, functions or features and where to look), so that the task can be done later from its own text without re-reading the request. Do not shorten or summarize details away; when unsure whether a detail matters, include it.",
  "Order the tasks so that a task comes after any task it depends on. If a task depends on a change made in another task (for example a button, a function or a field that the other task adds), say so in its details.",
  "After filing, work on the tasks one at a time, in order. Each task after the first starts in a fresh conversation that shows the request, the task list with what the earlier tasks handed off, the files changed so far, and the task itself.",
  "If the request is a single problem, do not call file_tasks; just do the work.",
  "</task_planning>",
];
test("the planning block: 0.3.2's exactly, plus the step-list line; byte-stable while only implicit tasks exist", () => {
  assert.equal(core.PLANNING_BLOCK_FOCUS, PLANNING_032.join("\n"), "0.3.2's block is unchanged");
  assert.equal(core.PLANNING_BLOCK_V4, [...PLANNING_032.slice(0, -1),
    "For work with several steps, keep a short step list in the todo list (todowrite) and update it as you go.",
    "</task_planning>"].join("\n"));
  assert.doesNotMatch(core.PLANNING_BLOCK_V4, /request's own words|features or questions/);
  assert.doesNotMatch(core.PLANNING_BLOCK_V4, NO_PLUMBING);
  assert.equal(core.systemBlock(fresh()), core.PLANNING_BLOCK_V4, "before the first message");
  const s = withRequest();
  assert.equal(core.systemBlock(s), core.PLANNING_BLOCK_V4);
  core.noteTodos(s, todos("pending")); s.compactions += 1;
  core.seeRequest(s, "a second request");
  assert.equal(core.systemBlock(s), core.PLANNING_BLOCK_V4, "implicit tasks only: always the planning block");
  // request_words does not touch the planning block; step_lists off is 0.3.x's block
  assert.equal(core.systemBlock(fresh({ ...V4, request_words: false })), core.PLANNING_BLOCK_V4);
  assert.equal(core.systemBlock(fresh({ ...V4, step_lists: false })), core.PLANNING_BLOCK_FOCUS);
  assert.equal(core.systemBlock(fresh({ ...V4, request_words: false, step_lists: false })), core.PLANNING_BLOCK_FOCUS);
});

test("filing takes over from the implicit task: the request is its text, its reads move to task 1, ids follow on", () => {
  const s = withRequest();
  core.noteFile(s, "read", "config.txt");
  core.noteTodos(s, todos("pending", "pending"));
  const r = core.fileTasks(s, [T(1), T(2)], { git: { top: "/w", base: "abc", start: [] }, files: [] });
  assert.match(r.output, /^Filed 2 tasks:\n1\. Problem 1\n2\. Problem 2\n/);
  assert.equal(s.request, REQUEST);
  assert.deepEqual(s.tasks.map((t) => [t.id, t.title, !!t.implicit, t.status]), [[1, "Problem 1", false, "open"], [2, "Problem 2", false, "open"]]);
  assert.deepEqual(s.tasks[0].reads, ["config.txt"]);
  assert.deepEqual(s.tasks[0].steps.map((x) => x.status), ["pending", "pending"], "the step list made so far is task 1's");
  assert.equal(s.tasks[1].steps, null);
  assert.deepEqual(s.git, { top: "/w", base: "abc", start: [] });
  assert.match(core.fileTasks(s, [T(9)]).output, /^Error: 2 tasks are already filed/);
  // a later request filed while earlier implicit tasks are closed: they keep their numbers
  const m = withRequest();
  core.seeRequest(m, "Three things now:\n1. A\n2. B\n3. C");
  core.fileTasks(m, [T(1), T(2), T(3)]);
  assert.deepEqual(m.tasks.map((t) => [t.id, !!t.implicit, t.status]), [[1, true, "done"], [2, false, "open"], [3, false, "open"], [4, false, "open"]]);
  assert.equal(m.request, "Three things now:\n1. A\n2. B\n3. C");
  assert.equal(core.currentTask(m).id, 2);
});

test("filing after the model closed the request itself (no filed list yet): the list follows it", () => {
  const s = withRequest();
  core.finishTask(s, 1, undefined, core.DEFAULTS, "h");
  const r = core.fileTasks(s, [T(1), T(2)], { files: [] });
  assert.match(r.output, /^Filed 2 tasks:\n2\. Problem 1\n3\. Problem 2\n/);
  assert.deepEqual(s.tasks.map((t) => [t.id, !!t.implicit, t.status]), [[1, true, "done"], [2, false, "open"], [3, false, "open"]]);
  assert.equal(s.request, REQUEST, "the request is still the one the list came from");
  assert.match(core.fileTasks(s, [T(9)]).output, /^Error: 3 tasks are already filed/, "a filed list: never filed again");
});

test("a request that starts and ends with a quote keeps its quotes when filing or add_task takes over", () => {
  const text = '"fix it" said "bob"';
  const f = fresh(); core.seeRequest(f, JSON.stringify(text).replace(/^"|"$/g, '"'));   // as opencode run stores it: wrapped, inner quotes escaped
  assert.equal(f.tasks[0].details, text);
  core.fileTasks(f, [T(1)]);
  assert.equal(f.request, text);
  const a = fresh(); core.seeRequest(a, text); core.addTask(a, T(2));
  assert.equal(a.request, a.tasks[0].details);
});

test("add_task while the request is the implicit task: it becomes a filed task, the new one follows it", () => {
  const s = withRequest();
  const r = core.addTask(s, T(2));
  assert.match(r.output, /^Added task 2 of 2: Problem 2\. The current task is still task 1/);
  assert.deepEqual(s.tasks.map((t) => [t.id, !!t.implicit, t.status]), [[1, false, "open"], [2, false, "open"]]);
  assert.equal(s.tasks[0].details, REQUEST); assert.equal(s.request, REQUEST);
  assert.match(core.systemBlock(s), /^<task_context>/);
});

test("the task context: a filed task asks for its own step list; the step-list line has its switch", () => {
  const s = withRequest();
  core.fileTasks(s, [T(1), T(2)], { files: [] });
  const b = core.systemBlock(s);
  assert.ok(b.includes("\nFor a task with several steps, start a short step list for it in the todo list (todowrite), replacing any earlier items, and update it as you go.\n</task_context>"), b.slice(-500));
  const off = withRequest(REQUEST, { ...V4, step_lists: false });
  core.fileTasks(off, [T(1), T(2)], { files: [] });
  assert.ok(!core.systemBlock(off).includes("step list"));
  assert.equal(core.systemBlock(off).replace(/\n<\/task_context>$/, ""), b.replace(/\nFor a task with several steps[^\n]*\n<\/task_context>$/, ""));
});

test("steps: todo.updated goes to the current task; the next filed task starts with none", () => {
  const s = withRequest();
  core.fileTasks(s, [T(1), T(2)], { files: [] });
  assert.equal(core.noteTodos(s, todos("in_progress", "pending")), true);
  assert.deepEqual(s.tasks[0].steps, [{ content: "step 1", status: "in_progress" }, { content: "step 2", status: "pending" }]);
  core.finishTask(s, 1, undefined, core.DEFAULTS, "handoff");
  core.markBoundary(s, 1, { at: 10, message: "m", files: [], tool: true });
  assert.equal(core.currentTask(s).steps, null, "a fresh list: the old items are task 1's");
  assert.deepEqual(s.tasks[0].steps.map((x) => x.status), ["in_progress", "pending"], "kept with the task that wrote them");
  core.noteTodos(s, todos("pending"));
  assert.deepEqual(s.tasks[1].steps, [{ content: "step 1", status: "pending" }]);
  assert.equal(core.noteTodos(fresh({ ...V4, step_lists: false }), todos("pending")), false);
});

test("finishing an implicit task: one follow-up listing the open steps, then nothing; never a nudge or a final pass", () => {
  const s = withRequest();
  assert.equal(core.decide(s), null, "no step list: nothing to follow up");
  core.noteTodos(s, todos("completed", "in_progress", "pending", "cancelled"));
  const a = core.decide(s);
  assert.deepEqual(a, { kind: "steps", task: 1, items: 2, text: "Your todo list still has open items:\n- [in_progress] step 2\n- [pending] step 3\n\nContinue working on them. If an item is already done or no longer needed, update the todo list to say so." });
  assert.equal(s.prompts, 1); assert.equal(s.tasks[0].step_followup, true);
  assert.equal(core.decide(s), null, "at most one per task");
  assert.equal(core.decide(s), null);
  assert.equal(s.tasks[0].status, "open"); assert.equal(s.tasks[0].nudges, 0); assert.equal(s.final_pass, null);
  // the next request has its own one
  core.seeRequest(s, "next request");
  core.noteTodos(s, todos("pending"));
  assert.equal(core.decide(s).task, 2);
  // all steps done: nothing
  const d = withRequest(); core.noteTodos(d, todos("completed", "cancelled"));
  assert.equal(core.decide(d), null);
  // the follow-up cap counts it
  const c = withRequest(); core.noteTodos(c, todos("pending")); c.prompts = 24;
  assert.equal(core.decide(c), null); assert.match(c.stopped, /cap reached/);
  // steps off: an implicit task is never followed up
  const o = withRequest(REQUEST, { ...V4, step_lists: false });
  o.tasks[0].steps = todos("pending");
  assert.equal(core.decide(o), null);
});

test("filed tasks keep their close / next flow (nudges, set aside, the closing request)", () => {
  const s = withRequest();
  core.fileTasks(s, [T(1)], { files: [] });
  core.noteTodos(s, todos("pending"));
  assert.equal(core.decide(s).kind, "nudge");
  assert.equal(core.decide(s).kind, "nudge");
  assert.equal(core.decide(s).kind, "final");
});

test("the model closing an implicit task itself: no closing request, no clean slate", () => {
  const s = withRequest();
  const r = core.finishTask(s, 1, undefined, core.DEFAULTS, "done");
  assert.equal(r.output, "Task 1 marked done.");
  assert.equal(s.final_pass, null);
  assert.equal(core.markBoundary(s, 1, { at: 5, message: "m", tool: true }), null);
});

test("the checklist ask for an implicit first task is the compaction anchor's own text, with the step list", () => {
  const s = withRequest();
  core.noteTodos(s, todos("completed", "pending"));
  assert.equal(core.anchorAsk(s), [
    "Additional requirement for this summary, which takes precedence over the template above: start the summary with a section \"## Task checklist\", placed before \"## Objective\"; every other section follows as the template says.",
    "- One line for every distinct task, issue or requirement in the original request below, in the request's order, using the request's own numbering when it has one. A request that asks for a single thing gets a one-line checklist.",
    "- Begin each line with its status: [done], [in progress] or [not started]. Never leave an item out: an item with no recorded work is [not started], whether or not the conversation or an earlier summary mentions it.",
    "- For a [done] item, add one short piece of evidence on the same line (the change made, or the check that passed).",
    "- The session's todo list is below. Use it as evidence of progress; the checklist still follows the original request.",
    "",
    "<original-request>",
    REQUEST,
    "</original-request>",
    "",
    "<todo-list>",
    "- [completed] step 1",
    "- [pending] step 2",
    "</todo-list>",
  ].join("\n"));
  const n = withRequest();
  assert.ok(!core.anchorAsk(n).includes("todo"), "no step list: no todo lines");
  assert.ok(core.anchorAsk(n, "## Goal").includes('placed before "## Goal"'));
  assert.equal(core.anchorAsk(withRequest(REQUEST, { ...V4, compaction_anchor: false })), null);
  assert.equal(core.anchorAsk(fresh()), null, "no task yet");
});

test("the checklist ask for a later request and for a filed task is scoped to it", () => {
  const s = withRequest();
  core.seeRequest(s, "Now also log every refused request.");
  const later = core.anchorAsk(s);
  assert.ok(later.includes("in the latest request below, in the request's order"));
  assert.ok(later.endsWith("<latest-request>\nNow also log every refused request.\n</latest-request>"));
  assert.ok(!later.includes(REQUEST), "the earlier request is not the current task");
  const f = withRequest();
  core.fileTasks(f, [T(1), T(2)], { files: [] });
  core.finishTask(f, 1, undefined, core.DEFAULTS, "h");
  core.markBoundary(f, 1, { at: 10, message: "m", files: [], tool: true });
  const ask = core.anchorAsk(f);
  assert.ok(ask.includes("- One line for every distinct task, issue or requirement in the current task below, in the task's order, using the task's own numbering when it has one. A task that asks for a single thing gets a one-line checklist."));
  assert.ok(ask.endsWith("<current-task>\nTask 2 of 2: Problem 2\n\nDetails of problem 2: ERR-2.\n</current-task>"));
  assert.ok(!ask.includes("ERR-1"), "task 1's text is not in it");
  core.noteTodos(f, todos("pending"));
  assert.ok(core.anchorAsk(f).includes("- The todo list for this task is below. Use it as evidence of progress; the checklist still follows the current task."));
});

test("the compaction context: the task list only once tasks are filed (implicit tasks have none)", () => {
  const s = withRequest();
  assert.equal(core.compactionContext(s), null);
  core.fileTasks(s, [T(1), T(2)], { files: [] });
  assert.match(core.compactionContext(s), /^This session keeps a task list outside the conversation/);
});

// opencode's view after a compaction, as filterCompacted gives it: [compaction request, summary, continue, tail]
const C = (id, role, created, parts, extra = {}) => ({ info: { id, sessionID: "ses_v4", role, time: { created }, ...extra }, parts });
const afterCompaction = (summary = "## Task checklist\n- [done] limit\n\n## Objective\n- fix it", tail = []) => [
  C("msg_c", "user", 100, [{ id: "pc", type: "compaction", auto: true }]),
  C("msg_s", "assistant", 101, [{ id: "ps", type: "text", text: summary }], { summary: true, parentID: "msg_c" }),
  C("msg_k", "user", 102, [{ id: "pk", type: "text", text: STOP_ASK, synthetic: true, metadata: { compaction_continue: true } }]),
  ...tail,
];

test("after a summary (implicit task 1): the request word for word, the step list, the todo-list line, 'Continue with the task.'", () => {
  const s = withRequest();
  core.noteTodos(s, todos("completed", "pending"));
  core.noteCompacting(s, 50);
  core.noteTodos(s, todos("completed", "completed"));          // later changes: the list shown is the one the summary saw
  const msgs = afterCompaction();
  const r = core.anchorView(s, msgs);
  assert.deepEqual(r.added, { reinsert: true, todos: 2, checklist: true, todo_ask: true, continue: true });
  const [u, a, k] = r.msgs;
  assert.equal(u.parts[0].text, `My original request, repeated word for word from the start of this conversation:\n\n${REQUEST}\n\n`);
  assert.equal(u.parts[0].synthetic, true); assert.equal(u.parts[1].type, "compaction");
  assert.deepEqual(a.parts.slice(1).map((p) => p.text), [
    "\n\nTodo list when this summary was written:\n- [completed] step 1\n- [pending] step 2",
    "\n\nNext: use the todowrite tool to make the todo list match the task checklist above, one item per line, each with its current status (completed, in_progress or pending). Then continue with the items that are not completed, keep the todo list up to date as you go, and check it before you finish.",
  ]);
  assert.equal(k.parts[0].text, "Continue with the task.");
  assert.equal(msgs[1].parts.length, 1, "opencode's own objects are not changed in place");
  // no checklist in the summary: the line asks to cover the request instead; no step list: no list
  const n = withRequest(); core.noteCompacting(n, 50);
  const r2 = core.anchorView(n, afterCompaction("## Objective\n- fix it"));
  assert.equal(r2.msgs[1].parts.length, 2);
  assert.ok(r2.msgs[1].parts[1].text.includes("make the todo list cover every task in the original request, each with"));
});

test("after a summary: a later request is repeated as the latest; a filed task gets the step list and line only", () => {
  const s = withRequest();
  core.seeRequest(s, "Now also log every refused request.");
  core.noteCompacting(s, 50);
  const r = core.anchorView(s, afterCompaction());
  assert.equal(r.msgs[0].parts[0].text, "My latest request, repeated word for word:\n\nNow also log every refused request.\n\n");
  const f = withRequest();
  core.fileTasks(f, [T(1), T(2)], { files: [] });
  core.noteTodos(f, todos("in_progress"));
  core.noteCompacting(f, 50);
  const rf = core.anchorView(f, afterCompaction());
  assert.equal(rf.added.reinsert, false, "the task context in the system prompt carries the task's text");
  assert.equal(rf.msgs[0].parts.length, 1);
  assert.equal(rf.msgs[1].parts[1].text, "\n\nTodo list when this summary was written:\n- [in_progress] step 1");
  assert.ok(rf.msgs[1].parts[2].text.startsWith("\n\nNext: use the todowrite tool to make the todo list match the task checklist above"));
});

test("after a summary: nothing for a task that was not current when it was written; a replayed request is not repeated", () => {
  const s = withRequest();
  core.noteCompacting(s, 50);
  core.seeRequest(s, "a new request");
  const r = core.anchorView(s, afterCompaction());
  assert.equal(r.added.reinsert, undefined); assert.equal(r.msgs[0].parts.length, 1); assert.equal(r.msgs[1].parts.length, 1);
  assert.equal(r.msgs[2].parts[0].text, "Continue with the task.", "the continue line is replaced whatever the task");
  const p = withRequest(); core.noteCompacting(p, 50);
  const replay = core.anchorView(p, afterCompaction(undefined, [C("msg_r", "user", 103, [{ id: "pr", type: "text", text: REQUEST }])]));
  assert.equal(replay.added.reinsert, false); assert.equal(replay.added.replayed, true);
  assert.equal(core.anchorView(withRequest(REQUEST, { ...V4, compaction_anchor: false }), afterCompaction()), null);
  assert.equal(core.anchorView(withRequest(), [C("m1", "user", 1, [{ id: "p", type: "text", text: "hi" }])]), null, "nothing to change");
});

test("everything v4 shows the model reads as a normal user's words", () => {
  const s = withRequest();
  core.noteTodos(s, todos("pending"));
  core.noteCompacting(s, 50);
  const shown = [core.PLANNING_BLOCK_V4, core.decide(s).text, core.anchorView(s, afterCompaction()).msgs.flatMap((m) => m.parts.map((p) => p.text || "")).join("\n")];
  for (const t of shown) assert.doesNotMatch(t.replace(REQUEST, ""), NO_PLUMBING);
});
