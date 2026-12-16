// opencode-task-driver 0.4.6 -- built from src/core.js + src/plugin.js (source sha256 02bf6e14fbaf2dc1). Do not edit; run `npm run build`.
// opencode-task-driver: the opencode adapter. Wires src/core.js into opencode's plugin hooks.
// See README.md for the design. Tested against opencode 1.18.34.
//
// Hooks used:
//   tool                                   file_tasks, add_task, task_note, finish_task, give_up_task, list_tasks
//                                          (focus and tasks modes; focus's finish_task / give_up_task take a handoff)
//   event                                  session.status / session.idle (follow-ups), session.error and assistant
//                                          errors (no follow-up after a failure or an abort), session.created
//                                          (sub-agent sessions are left alone), session.compacted, todo.updated
//                                          (enforce: the list it follows; focus v4: the current task's step list)
//   chat.message                           a follow-up arrived (delivered) or the user said something else (focus v4:
//                                          the request becomes task 1, a later message a new task)
//   experimental.chat.messages.transform   marks "the next system prompt is a main-agent request"; focus mode: the
//                                          clean slate (the model's view, and the summarizer's, starts at the task);
//                                          focus v4: the compaction anchor on the model's view after a summary
//   experimental.chat.system.transform     the planning instructions / the task block (focus: the task context,
//                                          appended to opencode's system prompt: one system message, not two)
//   experimental.session.compacting        the task list goes into the summarizer's prompt (focus v4: and the checklist
//                                          ask for the current task)
//   tool.definition                        focus v4.2 (leanTools): short task-tool descriptions until the model starts a
//                                          task list (opencode 1.18.34 calls it on every step, for every tool, with only
//                                          the tool's id: the session is the one main session this process has seen)
//   tool.execute.before                    focus v4.2.1 (fileFirst): between start_task_list and a filed list, every other
//                                          tool call is refused (the hook throws; the model reads the text, how to call
//                                          file_tasks, as the call's error); the 3rd refusal, or the 3rd failed filing (a
//                                          malformed or rejected file_tasks / add_task), cancels the started list (back to
//                                          the no-list state); one strike per step (parallel calls in a response share one)
//   tool.execute.after                     focus: the file map; v4.2: the end of a plan-first window (a file change);
//                                          v4.2.1: how to file, after the error of a malformed filing call
//   (v4.2.2, finalReport: finish_task / give_up_task take a report beside the handoff; no hook of its own)
//   (v4.3-1, choiceGate: start_multi_task / start_single_task in place of start_task_list; before the choice every other
//    tool call is refused through tool.execute.before, the 3rd strike proceeds as one task; one re-prompt at a stop)
//   dispose                                last state write
//
// v4.2 reads the session's interaction mode from globalThis[Symbol.for("opencode.interaction-mode")] (a Map: session id
// -> "interactive" | "plan-first" | "autonomous"; no Map, no entry or another value: autonomous). The plugin that
// publishes it owns plan-first's window ("plan-first" while open, "autonomous" after); this one only records it.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
const core = (() => {
// opencode-task-driver: the state machine. Pure functions over a plain JSON state object (no I/O, no opencode APIs),
// so every decision the plugin makes can be unit-tested. src/plugin.js is the opencode adapter around it.
//
// Every string in this file that starts with a capital letter and ends up in a tool result, the system prompt or a
// follow-up prompt is visible to the model. Keep it plain workflow language.

const VERSION = "0.4.6";

const PLAIN_TOOL_DESC_NOTE = "Tool calls: every tool schema includes a required `plain_english_description` string field — always fill it with one short, plain-English phrase describing what the call does and why (shown to the user).";

const DEFAULTS = Object.freeze({
  maxNudgesPerTask: 2,   // follow-up prompts for one task before it is set aside as unfinished
  maxPrompts: 24,        // hard cap on follow-up prompts the plugin sends in one session (all kinds together)
  finalPass: true,       // one closing request for a full test run once every task is closed
});

const LIMITS = Object.freeze({
  tasks: 40,             // tasks per session
  title: 200,            // characters
  details: 20000,
  note: 4000,
  notesPerTask: 50,
  summary: 4000,         // finish_task's summary, give_up_task's reason
  handoff: 20000,        // focus mode: finish_task's / give_up_task's handoff (no length rule for the model; a safety cap)
  report: 20000,         // focus + final report (0.4.2-3): finish_task's / give_up_task's report (a safety cap)
  request: 32000,        // focus mode: the original request as repeated in the task context
  files: 100,            // focus mode: changed files listed
  mapFiles: 60,          // focus + file map (0.3.1): files listed under "Files the earlier tasks looked at"
  filesPerTask: 300,     // focus + file map: reads / changes kept per task
  plannerNotes: 8000,    // focus + planner notes (0.4.1): a filed task's notes from a first look at the code (a safety cap)
});

// ---------------------------------------------------------------------------------------------------------------
// state

// features (focus mode, 0.3.1): {file_map, test_rule}; kept on the state only when one is on, so with both off the state
// (and everything shown) is 0.3.0's
function newState(session, mode = "focus", features = undefined) {
  const s = {
    v: 1,
    session,
    mode,                 // "focus" | "tasks" | "enforce"
    tasks: [],            // {id, title, details, status, notes[], summary, reason, nudges, closed_by} (+ handoff in focus)
    prompts: 0,           // follow-up prompts decided so far (each counts once, delivered or not)
    final_pass: null,     // null | "tool" (asked in a finish/give-up result) | "prompt" (asked as a follow-up prompt)
    pending: null,        // the follow-up prompt decided at the last idle and not yet seen as a user message
    delivered: 0,         // follow-up prompts that arrived as user messages
    superseded: 0,        // pending prompts replaced by a different user message
    compactions: 0,
    view: null,           // {key, text}: the task block as last rendered (kept byte-stable within a task)
    todos: [],            // enforce mode: the model's own todo list, mirrored from todo.updated events
    todo_nudges: {},      // enforce mode: todo key -> follow-ups sent while it was open
    stopped: null,        // why the plugin stopped sending follow-ups (cap reached), if it did
  };
  if (mode === "focus") Object.assign(s, {   // focus mode only (the other modes' state files stay as they were)
    request: null,        // the session's first user message, verbatim (clipped at LIMITS.request), shown as background
    git: null,            // {base, start[]}: the commit and the changed files when the work began (null: not a git repo)
    files: null,          // [{s, p}]: the changed files as of the current task's start (null: unknown)
    boundary: null,       // {n, task, at, message, start_text}: where the current task's conversation begins
    compacted_at: null,   // time of the last compaction (to tell whether opencode's previous summary predates the boundary)
  });
  setFeatures(s, features);
  if (featureOn(s, "start_gate")) s.started = null;   // v4.2: null | {at, via}: when the model started a task list (start_task_list, or filing without it)
  if (featureOn(s, "file_first")) s.file_first = newFileFirst();   // v4.2.1: the calls refused between start_task_list and filing
  if (featureOn(s, "choice_gate")) s.choices = [];                 // v4.3-1: the start choice of each request (choiceOf)
  return s;
}

// focus mode: set (or clear) the 0.3.1 features and the 0.4.0 (v4) ones on a state, as the plugin's options say. The v4
// keys are kept only when one of them is on, so with all four off the state (and everything shown) is 0.3.2's. 0.4.1's
// planner_notes is kept only when on, so with it off the state is 0.4.0's; the same for each of 0.4.2's (V42_KEYS), so
// with them off the state is 0.4.1's.
const V42_KEYS = ["done_notes", "notes_any_task", "start_gate", "lean_tools", "interactive_answers", "typed_first_message"];
// 0.4.2.1 (v4.2.1): kept only when on, so with both off the state (and everything shown) is 0.4.2's
const V421_KEYS = ["task_wording", "file_first"];
// 0.4.2-3 (v4.2.2): kept only when on, so with it off the state (and everything shown) is 0.4.2-2's
const V422_KEYS = ["final_report"];
// 0.4.3-1 (v4.3-1): kept only when on, so with it off the state (and everything shown) is 0.4.2-3's
const V431_KEYS = ["choice_gate", "single_todo_first", "single_todo_end_check"];
// 0.4.3-2 (v4.3-2): kept only when on, so with it off the state (and everything shown) is 0.4.3-1's
const V432_KEYS = ["choice_one_task"];
// 0.4.4-c1: kept only when on, so at 0.4.3-2's values the state (and everything shown) is 0.4.3-2's. todo_off: the todo option is off
const C1_KEYS = ["todo_off", "hide_tools", "single_inert", "short_bash"];
// 0.4.4-c2: kept only when on, so with it off the state (and everything shown) is 0.4.4-c1's
const C2_KEYS = ["two_step_close"];
// 0.4.4-cb: kept only when on, so with the three off the state (and everything shown) is 0.4.4-c2's
const CB_KEYS = ["plan_line", "short_close", "single_check"];
// 0.4.4-cb3: kept only when on, so with it off the state (and everything shown) is 0.4.4-cb2's
const CB3_KEYS = ["todo_before_write", "bash_write_gate"];   // 0.4.4-cb3.1: bash_write_gate
// 0.4.4-cb4: kept only when on, so with it off the state (and everything shown) is 0.4.4-cb3.1's
const CB4_KEYS = ["investigate_first"];
// 0.4.4b: kept only when on, so with it off the state (and everything shown) is 0.4.4's
const V44B_KEYS = ["edge_check"];
// 0.4.4c: kept only when on, so with both off the state (and everything shown) is 0.4.4b's
const V44C_KEYS = ["improve_check", "continue_last"];
// 0.4.5: kept only when on, so with them off the state (and everything shown) is 0.4.4d's
const V45_KEYS = ["direct_path", "divider_split", "resume_frame", "collected_close"];
// 0.4.4d: kept only when on, so with it off the state (and everything shown) is 0.4.4c's
const V44D_KEYS = ["multi_turn_reset"];
function setFeatures(state, features) {
  const on = (k) => !!(features && features[k]);
  const f = { file_map: on("file_map"), test_rule: on("test_rule"), requirements_check: on("requirements_check") };
  const v4 = { implicit_tasks: on("implicit_tasks"), compaction_anchor: on("compaction_anchor"), step_lists: on("step_lists"), request_words: on("request_words") };
  if (Object.values(v4).some(Boolean) || on("planner_notes") || V42_KEYS.some(on) || V421_KEYS.some(on) || V422_KEYS.some(on) || V431_KEYS.some(on) || V432_KEYS.some(on) || C1_KEYS.some(on) || C2_KEYS.some(on) || CB_KEYS.some(on) || CB3_KEYS.some(on) || CB4_KEYS.some(on) || V44B_KEYS.some(on) || V44C_KEYS.some(on) || V44D_KEYS.some(on) || V45_KEYS.some(on)) Object.assign(f, v4);
  if (on("planner_notes")) f.planner_notes = true;
  for (const k of V42_KEYS) if (on(k)) f[k] = true;
  for (const k of V421_KEYS) if (on(k)) f[k] = true;
  for (const k of V422_KEYS) if (on(k)) f[k] = true;
  for (const k of V431_KEYS) if (on(k)) f[k] = true;
  for (const k of V432_KEYS) if (on(k)) f[k] = true;
  for (const k of C1_KEYS) if (on(k)) f[k] = true;
  for (const k of C2_KEYS) if (on(k)) f[k] = true;
  for (const k of CB_KEYS) if (on(k)) f[k] = true;
  for (const k of CB3_KEYS) if (on(k)) f[k] = true;
  for (const k of CB4_KEYS) if (on(k)) f[k] = true;
  for (const k of V44B_KEYS) if (on(k)) f[k] = true;
  for (const k of V44C_KEYS) if (on(k)) f[k] = true;
  for (const k of V44D_KEYS) if (on(k)) f[k] = true;
  for (const k of V45_KEYS) if (on(k)) f[k] = true;
  if (state.mode === "focus" && Object.values(f).some(Boolean)) state.features = f;
  else delete state.features;
  return state;
}
const featureOn = (state, k) => state.mode === "focus" && !!(state.features && state.features[k]);
const fileMapOn = (state) => featureOn(state, "file_map");
const testRuleOn = (state) => featureOn(state, "test_rule");
const requirementsCheckOn = (state) => featureOn(state, "requirements_check");
// v4 (0.4.0): implicit_tasks -- every session is a task list (the request is task 1 when nothing is filed, a new user
// message a new task); compaction_anchor -- the compaction handling, scoped to the current task; step_lists -- a step list
// per task in opencode's todo list; request_words -- the filing TOOL texts ask for the request's own words (the adapter's
// tool definitions; the planning block stays 0.3.2's)
const implicitOn = (state) => featureOn(state, "implicit_tasks");
const anchorOn = (state) => featureOn(state, "compaction_anchor");
// 0.4.4-c1: THE TODO SEAM. Every text and hook about opencode's todo list asks todoOn first (stepsOn, todoFirstOn, todoEndOn, the
// single reply, the post-summary ask; the adapter hides todowrite). Off by default (the adapter's `todo` option); docs/todo-mode.md
// says what a later todo mode should be. On: 0.4.3-2's todo behaviour.
const todoOn = (state) => !featureOn(state, "todo_off");
// 0.4.4-c1 (single_inert): the six task-list tools do nothing outside a task list, and a one-task request never gets the closing request
const inertOn = (state) => choiceOn(state) && featureOn(state, "single_inert");
const stepsOn = (state) => featureOn(state, "step_lists") && todoOn(state);
const multiTurnResetOn = (state) => featureOn(state, "multi_turn_reset");

// 0.4.4d: once all filed tasks of a batch are closed, a new turn (or a fresh file_tasks call) clears the finished
// batch so choices, gates, task numbering, closing passes and caps start fresh; open batches keep add_task appending.
function resetFinishedBatch(state) {
  const archived = state.tasks.length;
  const prevB = state.boundary;
  const bn = Math.max(state.boundary_seq || 0, prevB ? prevB.n : 0);
  if (bn > 0) state.boundary_seq = bn;
  state.batch = (state.batch || 0) + 1;
  state.total_prompts = (state.total_prompts || 0) + (state.prompts || 0);
  state.tasks = [];
  state.request = null;
  state.view = null;
  // Preserve the boundary cutoff across batch resets so prior turns stay hidden from model/compaction context
  state.boundary = prevB
    ? { n: prevB.n, task: 0, at: prevB.at, message: prevB.message || null, start_text: null, ...(prevB.hollow_at ? { hollow_at: prevB.hollow_at } : {}), after_reset: true }
    : null;
  state.final_pass = null;
  if ("closing" in state) delete state.closing;
  state.started = null;
  state.stopped = null;
  state.prompts = 0;
  if (fileFirstOn(state)) Object.assign(fileFirstOf(state), { round: 0, failed_round: 0, step: null, failed_step: null, cancelled: null });
  if (closingOn(state)) state.edge = { wrote: false, sent: false };
  return archived;
}

const hasFiled = (state) => state.tasks.some((t) => !t.implicit);
// v4.1 (0.4.1): planner_notes -- a filed task may carry the model's notes from a first look at the code (file_tasks'
// optional `notes`), kept apart from its text and shown, labelled as not verified, in that task's context only
const plannerNotesOn = (state) => featureOn(state, "planner_notes");
// v4.2 (0.4.2): done_notes -- a task_note result ends with the task's status (open: finish_task's handoff is where the
// completion summary goes) and notes are shown as progress notes under the task's status; notes_any_task -- a note can go
// on any task (a later one too: it shows when that task starts); start_gate -- before a task list, one short line (call
// start_task_list for more than one separate problem), the planning instructions only once it is called; no step-list line
// or todo-list rebuild for a single problem; lean_tools -- the adapter's short tool descriptions until the list is started;
// interactive_answers -- the session's interaction mode (the adapter reads it from a shared key) decides what a typed
// message and an idle do; typed_first_message -- the adapter's first-message capture leaves out synthetic text
const doneNotesOn = (state) => featureOn(state, "done_notes");
const notesAnyOn = (state) => featureOn(state, "notes_any_task");
const startGateOn = (state) => featureOn(state, "start_gate");
const interactiveOn = (state) => featureOn(state, "interactive_answers");
// v4.2.1 (0.4.2.1): task_wording -- the request's items are tasks, not only problems (bugs, features to build, questions
// to research): the one line before a list, start_task_list's instructions (no planner-notes line; the same task's details
// stay together; a single task is filed as one) and the work rules / tool texts say "task"; file_first -- once
// start_task_list is called, every other tool call is refused until file_tasks / add_task files the list; the
// FILE_FIRST_LIMIT-th refusal cancels the started list (deadlock guard, Kyle 11-27: "after 3 refusals it should just
// cancel the multi task flow and return it to normal prompt flow"): the session is back in the no-list state, nothing is
// refused or filed, and the start gate does not re-arm for that request (no one line, start_task_list declines).
// Build 0.4.2-1 (the fixes made before the rest of the v4.2.1 trial): every refusal says how to call file_tasks
// (start_task_list again too: Kyle 11-27), the cancelling one that the list is gone; one strike per step (parallel calls);
// failed filings (malformed or rejected file_tasks / add_task) have their own bound of FILE_FIRST_LIMIT, and each reply says
// plainly why it failed and how to file (0.4.2-2: the how in words, no example call to copy); add_task before a
// filed list files the list's first task (over the request); a request filed as a single task is shown once
const wordingOn = (state) => featureOn(state, "task_wording");
const fileFirstOn = (state) => featureOn(state, "file_first");
// v4.2.2 (0.4.2-3): final_report -- finish_task / give_up_task take a `report` beside the handoff (Kyle 11-28: the handoff's
// last sections -- what was verified, how to test it, how the constraints were kept -- are for the final report, and the later
// tasks barely use them). The handoff stays what the remaining tasks need and is shown to every later task, as before; the
// report is what the user reads at the end: kept with the task, shown to no later task (not in the task context, the
// summarizer's prompt, a follow-up or a tool result), and once every task is closed the task context shows every task's
// report after the task list, and the closing request asks for the final summary from them
const reportOn = (state) => featureOn(state, "final_report");
// v4.3-1 (0.4.3-1; Kyle names it 4.3-1, build 0.4.3-1): choice_gate -- before any list the one line is a forced start choice
// between two tools (Kyle 11-28: "Let's try your modified wording as 4.2.3", then "let's do 0.4.3-1"; the wording is the v4.3 start-choice trial's wording A, verbatim), replacing
// start_task_list: start_multi_task enters the task-list flow exactly as start_task_list does (its instructions, file first,
// handoffs and reports); start_single_task works the request as one task, the no-list flow (no block from then on). Every
// other tool call before the choice is refused (one strike per step); the CHOICE_LIMIT-th strike proceeds as one task
// ("no_choice"); a stop before the choice gets ONE re-prompt (the idle follow-up), and a second stop is "no_choice" too. Each
// request has its own choice (a continue text is the same request). Needs start_gate (it replaces that gate's one line).
const choiceOn = (state) => featureOn(state, "choice_gate") && featureOn(state, "start_gate");
// v4.3-1, the single path (Kyle 11-28: "force it as a step, before letting it work, and then force it to check its Todo list at
// the end"; the todo guidance v1-3 dropped is start_single_task's reply, TODO_GUIDE). single_todo_first -- after
// start_single_task every call but todowrite (and the two start tools) is refused until the model's first todowrite, one strike
// per step; the CHOICE_LIMIT-th strike lets it go on ("todo_skipped"). single_todo_end_check -- a stop on a one-task request
// (single or no_choice) while its todo list has items not completed gets a follow-up naming them, at most TODO_CHECKS per
// session (it replaces the v4 step-list follow-up there). The multi path has neither: its tasks have their own flow.
const todoFirstOn = (state) => choiceOn(state) && featureOn(state, "single_todo_first") && todoOn(state);
const todoEndOn = (state) => choiceOn(state) && featureOn(state, "single_todo_end_check") && stepsOn(state);
// v4.2: the model has started a task list (start_task_list, file_tasks or add_task), or filed one
function listStarted(state) { return !!(state && (state.started || hasFiled(state))); }

const STATUS_LABEL = { open: "open", done: "done", given_up: "given up", unfinished: "set aside: unfinished" };

// THE MODES. "tasks" drives a task list the model files: the planning block, the list outside the conversation, one
// task at a time, follow-ups, the closing full test run (0.2.0's default, kept byte-identical: test/compat.test.js).
// "focus" (the default since 0.3.0) is "tasks" plus a clean slate per task: once a task closes, the model's view of
// the conversation starts afresh at the next task, framed by a task context (the request as background, the task list
// with each closed task's summary and handoff, the files changed so far, the current task last); finish_task and
// give_up_task take a handoff for the remaining tasks. "enforce" follows the model's own todo list instead.
function drivesTasks(mode) { return mode === "tasks" || mode === "focus"; }
function focuses(state) { return state.mode === "focus"; }

function currentTask(state) {
  return state.tasks.find((t) => t.status === "open") || null;
}

function openCount(state) {
  return state.tasks.filter((t) => t.status === "open").length;
}

function taskById(state, id) {
  const n = toId(id);
  return n == null ? null : state.tasks.find((t) => t.id === n) || null;
}

function toId(id) {
  if (typeof id === "number" && Number.isInteger(id)) return id;
  if (typeof id === "string" && /^\s*#?\d+\s*$/.test(id)) return parseInt(id.replace("#", ""), 10);
  return null;
}

function clip(s, n) {
  s = String(s == null ? "" : s).trim();
  return s.length > n ? s.slice(0, n) + " [...]" : s;
}

// ---------------------------------------------------------------------------------------------------------------
// input normalization (tool arguments arrive unvalidated: local models send strings for arrays and numbers)

// A task is {title, details}; any other field the model sends is dropped.
function normalizeTask(raw, where = "task") {
  const shape = "title and details";
  if (typeof raw === "string") {
    try { raw = JSON.parse(raw); } catch { return { error: `${where} must be an object with ${shape}` }; }
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { error: `${where} must be an object with ${shape}` };
  const title = clip(raw.title, LIMITS.title);
  const details = clip(raw.details ?? raw.description, LIMITS.details);
  if (!title) return { error: `${where} has no title` };
  if (!details) return { error: `${where} ("${title}") has no details: write out everything from the request that matters for it` };
  return { task: { title, details } };
}

// v4.1: file_tasks' optional `notes` -> the text kept with the task, or null (not given, empty, or a bare "none" / "n/a").
// A list becomes one line per entry; any other shape (an object, a number) is kept as written.
function normalizePlannerNotes(raw) {
  const asText = (x) => (typeof x === "string" ? x : x == null || typeof x === "boolean" ? "" : typeof x === "object" ? JSON.stringify(x) : String(x));
  let v = raw;
  if (Array.isArray(v)) v = v.map((x) => asText(x).trim()).filter(Boolean).map((x) => `- ${x}`).join("\n");
  else v = asText(v);
  if (typeof v !== "string") return null;
  const s = v.trim();
  if (!s || /^(none|n\/?a|null|-+)\.?$/i.test(s)) return null;
  return clip(s, LIMITS.plannerNotes);
}

// `notes` (v4.1): keep each entry's notes as planner_notes (only when there are some)
function normalizeTasks(raw, { notes = false } = {}) {
  const shape = "{title, details}";
  if (typeof raw === "string") {
    try { raw = JSON.parse(raw); } catch { return { error: `tasks must be a list of ${shape} objects` }; }
  }
  if (raw && !Array.isArray(raw) && typeof raw === "object" && Array.isArray(raw.tasks)) raw = raw.tasks;
  if (!Array.isArray(raw) || raw.length === 0) return { error: `tasks must be a non-empty list of ${shape} objects` };
  if (raw.length > LIMITS.tasks) return { error: `at most ${LIMITS.tasks} tasks can be filed` };
  const out = [];
  for (let i = 0; i < raw.length; i++) {
    const r = normalizeTask(raw[i], `task ${i + 1}`);
    if (r.error) return { error: r.error };
    if (notes) {
      let e = raw[i];
      if (typeof e === "string") { try { e = JSON.parse(e); } catch { e = null; } }
      const n = e && typeof e === "object" ? normalizePlannerNotes(e.notes) : null;
      if (n) r.task.planner_notes = n;
    }
    out.push(r.task);
  }
  return { tasks: out };
}

// ---------------------------------------------------------------------------------------------------------------
// rendering

// v4.1: the heading over a task's notes from a first look at the code, in its task context
const PLANNER_NOTES_HEAD = "Notes from a first look at the code (not verified; check before relying on them):";

// "<head> <id> of <N>: <title>" + the task's full text (details, notes); firstLook (v4.1, the task context only): the
// notes filed with the task, labelled, right after its text
// v4.2 (done_notes): notes are the model's progress notes, shown under the task's status, which is what counts
const NOTES_LABEL = "Progress notes (written while working; the status above is what counts):";
const NOTE_OPEN = "This task is still open. When it is finished, call finish_task; its handoff is where the completion summary goes.";
const NOTE_OPEN_REPORT = "This task is still open. When it is finished, call finish_task; its handoff (for the remaining tasks) and its report (for the final summary) are where the completion summary goes.";   // v4.2.2
const NOTES_NONE = "Progress notes: none yet.";
const statusLine = (t) => `Status: ${STATUS_LABEL[t.status] || t.status}.`;

function taskText(state, t, head = "Task", { notes = true, firstLook = false, body } = {}) {
  const lines = [`${head} ${t.id} of ${state.tasks.length}: ${t.title}`, "", body === undefined ? t.details : body];
  if (firstLook && t.planner_notes) lines.push("", PLANNER_NOTES_HEAD, t.planner_notes);
  if (notes && t.notes.length) {
    if (doneNotesOn(state)) lines.push("", statusLine(t), NOTES_LABEL);
    else lines.push("", "Notes recorded for this task:");
    for (const n of t.notes) lines.push(`- ${n.text}`);
  }
  return lines.join("\n");
}

function listLines(state, { mark = true } = {}) {
  const cur = currentTask(state);
  return state.tasks.map((t) => {
    const label = mark && cur && t.id === cur.id ? "current" : STATUS_LABEL[t.status] || t.status;
    return `${t.id}. [${label}] ${t.title}`;
  });
}

const WORK_RULES = "When a task is done, call finish_task with its id; the next task will then be given to you. If a task cannot be done, call give_up_task with its id and the reason.";
const CONTINUE = "Continue working on this task. When it is done, call finish_task; if it cannot be done, call give_up_task with the reason.";
const TOOLS_HELP = "Use task_note to record findings and progress for a task (notes are kept even if the conversation is summarized), add_task if you find another separate problem, and list_tasks to see the whole list.";
const WORK_RULES_FOCUS = "When a task is done, call finish_task with its id and a handoff: what the remaining tasks need to know from this one. The next task then starts in a fresh conversation. If a task cannot be done, call give_up_task with its id, the reason and a handoff.";
const CONTINUE_FOCUS = "Continue working on this task. When it is done, call finish_task with a handoff for the remaining tasks; if it cannot be done, call give_up_task with the reason and a handoff.";
const TEST_RULE = "While working on a task, run only the tests for that task; the full test suite (and any build or lint step) runs once, at the end, after the last task.";
const TOOLS_HELP_FOCUS = "Use task_note to record findings and progress for the current task (notes are kept with the task list), add_task if you find another separate problem, and list_tasks to see the whole list.";
// v4.2.2 (final_report): the handoff for the remaining tasks AND the report for the final summary
const WORK_RULES_REPORT = "When a task is done, call finish_task with its id, a handoff (what the remaining tasks need to know from this one) and a report (what the user should read about this task at the end). The next task then starts in a fresh conversation that shows the handoffs; the reports are kept for the final summary. If a task cannot be done, call give_up_task with its id, the reason, a handoff and a report.";
const CONTINUE_REPORT = "Continue working on this task. When it is done, call finish_task with a handoff for the remaining tasks and a report for the final summary; if it cannot be done, call give_up_task with the reason, a handoff and a report.";
const workRulesFocus = (state) => (reportOn(state) ? WORK_RULES_REPORT : WORK_RULES_FOCUS);
const continueFocus = (state) => (reportOn(state) ? CONTINUE_REPORT : CONTINUE_FOCUS);
const workRules = (state) => (focuses(state) ? workRulesFocus(state) : WORK_RULES);
// v4.2: notes_any_task -- a note may go on a later task; done_notes -- a note does not finish a task
const TOOLS_HELP_ANY = "Use task_note to record findings and progress for a task, including something a later task will need (notes are kept with the task list), add_task if you find another separate problem, and list_tasks to see the whole list.";
const NOTE_NOT_DONE = "A note does not finish a task: the completion summary goes in finish_task's handoff.";
const NOTE_NOT_DONE_REPORT = "A note does not finish a task: the completion summary goes in finish_task's handoff and report.";   // v4.2.2
const toolsHelpFocus = (state) => taskWords(state, notesAnyOn(state) ? TOOLS_HELP_ANY : TOOLS_HELP_FOCUS) + (doneNotesOn(state) ? ` ${reportOn(state) ? NOTE_NOT_DONE_REPORT : NOTE_NOT_DONE}` : "");
// v4.2.1 (task_wording): "another separate problem" -> "another separate task"
const taskWords = (state, s) => (wordingOn(state) ? s.replace("another separate problem", "another separate task") : s);

const PLANNING_BLOCK = [
  "<task_planning>",
  "If the user's request contains more than one separate problem (for example several bugs, or several changes that can each be made on their own), call the file_tasks tool before you start working, with one task per problem.",
  "Write each task out completely and losslessly: put every detail from the request that matters for that problem into the task (symptoms, exact error messages and quoted text, expected behaviour, constraints, names of files, functions or features and where to look), so that the task can be done later from its own text without re-reading the request. Do not shorten or summarize details away; when unsure whether a detail matters, include it.",
  "After filing, work on the tasks one at a time, in order.",
  "If the request is a single problem, do not call file_tasks; just do the work.",
  "</task_planning>",
].join("\n");

// v4 (step_lists): a short step list per task, in opencode's own todo list (only its todowrite tool can write it)
const STEPS_REQUEST = "For work with several steps, keep a short step list in the todo list (todowrite) and update it as you go.";
const STEPS_TASK = "For a task with several steps, start a short step list for it in the todo list (todowrite), replacing any earlier items, and update it as you go.";

const PLANNING_BLOCK_FOCUS = [
  "<task_planning>",
  "If the user's request contains more than one separate problem (for example several bugs, or several changes that can each be made on their own), call the file_tasks tool before you start working, with one task per problem.",
  "Write each task out completely and losslessly: put every detail from the request that matters for that problem into the task (symptoms, exact error messages and quoted text, expected behaviour, constraints, names of files, functions or features and where to look), so that the task can be done later from its own text without re-reading the request. Do not shorten or summarize details away; when unsure whether a detail matters, include it.",
  "Order the tasks so that a task comes after any task it depends on. If a task depends on a change made in another task (for example a button, a function or a field that the other task adds), say so in its details.",
  "After filing, work on the tasks one at a time, in order. Each task after the first starts in a fresh conversation that shows the request, the task list with what the earlier tasks handed off, the files changed so far, and the task itself.",
  "If the request is a single problem, do not call file_tasks; just do the work.",
  "</task_planning>",
].join("\n");

// v4: 0.3.2's planning block exactly, with the step-list line before its closing tag. request_words changes the TOOL texts
// only: Probe C (11-25) replaced the block's "Write each task out completely and losslessly ..." line with "For each task,
// give a short title and the request's own words about that problem." and the model compressed its task texts (one list
// lost a real detail); arm B -- the request's-own-words tool texts with this block unchanged -- was the best tested.
const PLANNING_BLOCK_V4 = PLANNING_BLOCK_FOCUS.replace(/\n<\/task_planning>$/, `\n${STEPS_REQUEST}\n</task_planning>`);

// focus: the planning block, with the step-list line when step lists are on
function planningBlock(state) {
  return stepsOn(state) ? PLANNING_BLOCK_V4 : PLANNING_BLOCK_FOCUS;
}

// v4.2 (start_gate): before a task list the block is this one line; start_task_list's result carries the planning
// instructions (0.4.1's lines, verbatim, plus planner notes' sentence), and the planning block shows them until file_tasks
const PRE_LIST_BLOCK = [
  "<task_planning>",
  "If the user's request contains more than one separate problem (for example several bugs, or several changes that can each be made on their own), call start_task_list before you start working. Otherwise just do the work.",
  "</task_planning>",
].join("\n");
const FOCUS_LINES = PLANNING_BLOCK_FOCUS.split("\n");   // [2] losslessly, [3] order and dependencies, [4] fresh conversations
const START_NOTES = "A task can also carry notes on what you saw in the code for it: the files, functions and constraints that matter. Only what you saw in the code.";
// v4.2.1 (task_wording): the request's items are tasks (bugs to fix, features to build, questions to research)
const PRE_LIST_BLOCK_TASKS = [
  "<task_planning>",
  "If the request contains several separate tasks that can each be done on its own (for example several bugs to fix, features to build or questions to research), call start_task_list before you start on them. Otherwise just do the work or answer the request.",
  "</task_planning>",
].join("\n");
const START_LINES_TASKS = Object.freeze([
  "Call file_tasks now, before any other tool, with one task for each separate task in the request.",
  "Write each task out completely and losslessly: put every detail from the request that matters for that task into the task (what is wrong or wanted, exact error messages and quoted text, expected behaviour, constraints, names of files, functions or features and where to look), so that the task can be done later from its own text without re-reading the request. Do not shorten or summarize details away; when unsure whether a detail matters, include it.",
  "Things the request says about the same task belong in that one task's details; file separate tasks only for tasks the request presents as separate.",
  FOCUS_LINES[3],
  "If the request turns out to be a single task, file it as one task.",
  FOCUS_LINES[4],
]);
function startLines(state) {
  if (wordingOn(state)) return [...START_LINES_TASKS];   // v4.2.1: no planner-notes line (it invited exploring before filing)
  return ["Call file_tasks now, with one task per separate problem in the request.", FOCUS_LINES[2], ...(plannerNotesOn(state) ? [START_NOTES] : []), FOCUS_LINES[3], FOCUS_LINES[4]];
}
const startedBlock = (state) => ["<task_planning>", ...startLines(state), "</task_planning>"].join("\n");
const preListBlock = (state) => (wordingOn(state) ? PRE_LIST_BLOCK_TASKS : PRE_LIST_BLOCK);

// v4.2.1 (file_first): between start_task_list and a filed list, every tool call but these is refused (the adapter's
// tool.execute.before hook throws the text): a call of another tool gets FILE_FIRST_TEXT, start_task_list again gets
// START_AGAIN_TEXT -- both say how to call file_tasks (Kyle 11-27: "If it calls start task list again, the response should
// be guidance to the model on using file tasks correctly"). Two bounds end the started list (cancelList) so a model that
// never files is never stuck: the FILE_FIRST_LIMIT-th refusal, and the FILE_FIRST_LIMIT-th failed filing (a file_tasks /
// add_task call that ran and returned an error, or opencode's `invalid` stand-in for a malformed one: the model sees that
// call's own error, followed by FILING_RETRY). The two are counted apart: a refusal is a call that is not filing; a failed
// filing is an attempt to file. A malformed call of any other tool (`invalid` naming it) is refused as that tool would be.
// Each bound counts at most one strike per step (`step`: the model request the call came from; calls a response makes in
// parallel share it), so one response of several calls is one refusal. The cancelling call gets CANCEL_TEXT (refused) or
// CANCEL_NOTE (after its own error): from then on the session is in the no-list state.
const FILING_TOOLS = Object.freeze(["file_tasks", "add_task"]);
const START_TOOLS = Object.freeze(["start_task_list", "start_multi_task"]);   // v4.3-1: start_multi_task is start_task_list
const FILE_FIRST_ALLOWED = Object.freeze([...FILING_TOOLS, "list_tasks"]);
const FILE_FIRST_LIMIT = 3;
// in words only (0.4.2-2, Kyle 11-27): no example call, so there is no placeholder text to copy
const FILING_HOW = "Call file_tasks with `tasks`, a list with one entry for each separate task in the request. Each entry has a short `title` and `details` that carry every detail the request gives for that task (what is wrong or wanted, exact error messages and quoted text, expected behaviour, constraints, files and where to look). A request that is a single task is filed as one entry.";
const FILE_FIRST_TEXT = `Not run: the task list is started and its tasks are not filed yet, so no other tool runs until they are. ${FILING_HOW}`;
const START_AGAIN_TEXT = `The task list is already started; the next step is to file its tasks. ${FILING_HOW}`;
const FILING_RETRY = `The tasks are not filed yet. ${FILING_HOW}`;
// 0.4.2-2: a malformed filing call (opencode's `invalid` stand-in) also gets why, in plain words, before what follows
const MALFORMED_JSON = "The tasks are not filed: file_tasks could not read this call's arguments because they are not valid JSON.";
const MALFORMED_FIELDS = "The tasks are not filed: file_tasks could not read this call's arguments because a field is missing or has the wrong type.";
const malformedWhy = (error) => (/JSON pars|JSON Parse|Unexpected token|Unterminated|valid JSON/i.test(String(error || "")) ? MALFORMED_JSON : MALFORMED_FIELDS);
const CANCEL_TEXT = "Not run: there is no task list for this request after all, so just do the work or answer the request. Make this call again to run it.";
const CANCEL_NOTE = "There is no task list for this request after all: just do the work or answer the request.";
// start_task_list's result once the list was cancelled for this request (the start gate does not re-arm)
const NO_LIST_TEXT = "No task list for this request: just do the work or answer the request.";
// blocked / failed: refused calls / failed filings in the session; round / failed_round: strikes (steps) of each since the
// list was last started; step / failed_step: the step of the last strike; cancelled: the last cancellation
function newFileFirst() { return { blocked: 0, round: 0, failed: 0, failed_round: 0, blocked_tools: [], step: null, failed_step: null, cancelled: null }; }
function fileFirstOf(state) {
  if (!state.file_first || typeof state.file_first !== "object") state.file_first = newFileFirst();
  return state.file_first;
}
// the request a cancellation was for is still the one being worked: the last task, still the request itself (implicit)
// and not closed by a newer message (no implicit tasks: nothing filed yet)
function listCancelled(state) {
  const c = state.file_first && state.file_first.cancelled;
  if (!fileFirstOn(state) || !c || hasFiled(state)) return false;
  const last = state.tasks[state.tasks.length - 1];
  return last ? !!last.implicit && last.id === c.task : c.task == null;
}
function isListCancelled(state) { return listCancelled(state); }
const gated = (state) => fileFirstOn(state) && !!state.started && !hasFiled(state);
// one strike per step: true when this call's step has none yet (no step given: every call is one)
function strike(ff, roundKey, stepKey, step) {
  if (step !== undefined && step !== null && ff[stepKey] === step) return false;
  ff[roundKey] = (ff[roundKey] || 0) + 1;
  if (step !== undefined && step !== null) ff[stepKey] = step;
  return true;
}
// -> null (the call runs) | {block: text, event, cancel?} (refuse it) | {failed: {event, note, cancel?}} (a malformed
// filing call: it runs -- opencode's own error -- and counts; `note` is added after that error)
function fileFirstGate(state, tool, { step, args } = {}) {
  if (!gated(state)) return null;
  const name = String(tool);
  let label = name;
  if (name === "invalid") {
    const meant = args && typeof args === "object" && typeof args.tool === "string" ? args.tool : "";
    if (FILING_TOOLS.includes(meant)) {
      const f = failFiling(state, meant, "malformed", step);
      const why = malformedWhy(args.error);
      return { failed: { ...f, note: f.cancel ? `${why} ${CANCEL_NOTE}` : `${why}\n\n${FILING_HOW}` } };
    }
    label = `invalid:${meant || "?"}`;
  } else if (FILE_FIRST_ALLOWED.includes(name)) return null;
  const ff = fileFirstOf(state);
  ff.blocked = (ff.blocked || 0) + 1;
  if (!Array.isArray(ff.blocked_tools)) ff.blocked_tools = [];
  if (ff.blocked_tools.length < 20) ff.blocked_tools.push(label);
  const counted = strike(ff, "round", "step", step);
  const event = { event: "blocked", tool: label, n: ff.round, ...(counted ? {} : { same_step: true }) };
  if (counted && ff.round >= FILE_FIRST_LIMIT) return { block: START_TOOLS.includes(name) ? NO_LIST_TEXT : CANCEL_TEXT, event, cancel: cancelList(state, "refused") };
  return { block: START_TOOLS.includes(name) ? START_AGAIN_TEXT : FILE_FIRST_TEXT, event };
}
function failFiling(state, tool, why, step) {
  const ff = fileFirstOf(state);
  ff.failed = (ff.failed || 0) + 1;
  const counted = strike(ff, "failed_round", "failed_step", step);
  const event = { event: "filing-failed", tool, why, n: ff.failed_round, ...(counted ? {} : { same_step: true }) };
  const cancel = counted && ff.failed_round >= FILE_FIRST_LIMIT ? cancelList(state, "failed") : null;
  return { event, note: cancel ? CANCEL_NOTE : FILING_RETRY, ...(cancel ? { cancel } : {}) };
}
// a file_tasks / add_task call that ran and returned an error while the list is started and nothing is filed: a failed
// filing (`why` "error"). -> {event, note, cancel?} or null (not in that state)
function fileFirstFailed(state, tool, why = "error", { step } = {}) {
  if (!gated(state)) return null;
  return failFiling(state, String(tool), why, step);
}
// the deadlock guard: back to the no-list state (no start, nothing filed, nothing refused); the request stays as it was
// (the implicit task 1, worked in the normal flow). -> the event
function cancelList(state, why, at = Date.now()) {
  const ff = fileFirstOf(state);
  const last = state.tasks[state.tasks.length - 1];
  ff.cancelled = { at, task: last ? last.id : null, why, blocked: ff.round || 0, failed: ff.failed_round || 0, via: state.started && state.started.via };
  state.started = null;
  return { event: "list-cancelled", why, blocked: ff.round || 0, failed: ff.failed_round || 0, task: ff.cancelled.task };
}

// The key decides when the task block may change: a new current task, a task added, a status change, or a
// compaction. Notes added within a task do NOT change it (they are echoed in the task_note result instead), so the
// system prompt stays byte-identical across the steps of one task and a model server's prompt cache keeps its prefix.
function viewKey(state) {
  const cur = currentTask(state);
  const key = [cur ? cur.id : 0, state.compactions, state.tasks.map((t) => t.status[0]).join("")];
  if (focuses(state)) key.push(state.boundary ? state.boundary.n : 0);
  return key.join(":");
}

function renderTaskBlock(state) {
  if (!state.tasks.length) return null;
  const cur = currentTask(state);
  const out = ["<task_list>"];
  if (cur) {
    out.push("This session's work is split into a task list that is kept outside the conversation. Work on one task at a time; the current task is shown in full below.", "");
    out.push(taskText(state, cur, "Current task:"));
    if (!cur.notes.length) out.push("", "Notes recorded for this task: none yet.");
    out.push("", "All tasks:", ...listLines(state), "", WORK_RULES, TOOLS_HELP);
  } else {
    out.push(`All ${state.tasks.length} tasks in this session's task list are closed:`, ...listLines(state, { mark: false }));
  }
  out.push("</task_list>");
  return out.join("\n");
}

// The block for this request. tasks mode: the planning instructions until tasks are filed, then the task block,
// re-rendered only when viewKey changes. enforce mode: nothing. Mutates state.view (the caller saves it).
function systemBlock(state) {
  if (!drivesTasks(state.mode)) return null;
  if (startGateOn(state) && !hasFiled(state)) {   // v4.2 (v4.2.1: its wording; a cancelled list adds nothing: the normal prompt)
    if (listStarted(state)) return startedBlock(state);
    if (choiceOn(state)) return choicePending(state) ? choiceBlock(state) : null;   // v4.3-1: the choice; once made, the normal prompt
    return listCancelled(state) ? null : preListBlock(state);
  }
  if (!state.tasks.length) return focuses(state) ? planningBlock(state) : PLANNING_BLOCK;
  if (implicitOn(state) && !hasFiled(state)) return planningBlock(state);   // v4: the request is the (implicit) task: no list to show
  const key = viewKey(state);
  if (!state.view || state.view.key !== key) state.view = { key, text: focuses(state) ? renderFocusBlock(state) : renderTaskBlock(state) };
  return state.view.text;
}

function compactionContext(state) {
  if (!drivesTasks(state.mode) || !state.tasks.length) return null;
  if (implicitOn(state) && !hasFiled(state)) return null;          // v4: no task list yet (the anchor's checklist covers the request)
  if (focuses(state)) return focusCompactionContext(state);
  const cur = currentTask(state);
  const lines = [
    "This session keeps a task list outside the conversation; it is shown to the assistant again after this summary, so the summary does not need to repeat the task texts. Keep in the summary, for each task, its number, title and status, what was found and changed for it, and what is left to do for the open ones. The task list as it stands:",
  ];
  for (const t of state.tasks) {
    let s = `${t.id}. [${cur && t.id === cur.id ? "current, open" : STATUS_LABEL[t.status]}] ${t.title}`;
    if (t.status === "done" && t.summary) s += ` (summary: ${clip(t.summary, 300)})`;
    if (t.status === "given_up" && t.reason) s += ` (reason: ${clip(t.reason, 300)})`;
    lines.push(s);
    for (const n of t.notes) lines.push(`   - note: ${clip(n.text, 500)}`);
  }
  return lines.join("\n");
}

// v4.2.2 (final_report): the closing request's last line, in place of "Then stop."
const FINAL_SUMMARY = "Then end with your final summary for the user: build it from the tasks' reports in the task context, brought up to date with anything this last step found or changed.";
// 0.4.4-cb (short_close; Kyle 12-01): the closing request of a filed list is this one message (both routes)
const SHORT_CLOSE = "Run the project's tests once and fix what your changes broke. Then give your final summary, built from the tasks' reports.";
const COLLECTED_SUMMARY_HEAD = "## Summary";
const COLLECTED_IMPROVE_HEAD = "## Suggested improvements";
const SHORT_CLOSE_COLLECTED_NOWRITE = 'Give your final response for the user with two Markdown sections headed "## Summary" (built from the tasks\' reports) and "## Suggested improvements" ("None." if none).';
const shortCloseOn = (state) => featureOn(state, "short_close") && requirementsCheckOn(state) && reportOn(state);
function finalPassText(state) {
  if (shortCloseOn(state)) {
    if (collectedCloseOn(state) && !(state.edge && state.edge.wrote)) return `${closing1(state).split("\n")[0]}\n${SHORT_CLOSE_COLLECTED_NOWRITE}`;
    return `${closing1(state).split("\n")[0]}\n${SHORT_CLOSE}`;
  }
  const text = finalPassBase(state);
  return reportOn(state) ? text.replace(/ Then stop\.$/, ` ${FINAL_SUMMARY}`) : text;
}
function finalPassBase(state) {
  const c = (s) => state.tasks.filter((t) => t.status === s).length;
  const parts = [`${c("done")} done`];
  if (c("given_up")) parts.push(`${c("given_up")} given up`);
  if (c("unfinished")) parts.push(`${c("unfinished")} set aside unfinished`);
  if (requirementsCheckOn(state)) {   // focus + requirements check (0.3.1): the one closing pass also checks the request
    return [
      `All tasks are closed (${parts.join(", ")}).`,
      `As a last step, re-read the original request${state.request ? " (it is in the task context)" : ""} and check each requirement and example it states against the changes made, especially the conditions that tell cases apart (for example a case that should still behave as it does now). Fix any gap you find. Then run the project's full test suite (and any build or lint step, or the closest equivalent) once, to make sure the changes work together and did not break each other. If something is broken, fix it. Then stop.`,
    ].join("\n");
  }
  return [
    `All tasks are closed (${parts.join(", ")}).`,
    "As a last step, run the project's full test suite (or the closest equivalent: the build and the checks the project uses) once, to make sure the changes work together and did not break each other. If something is broken, fix it. Then stop.",
  ].join("\n");
}

// ---------------------------------------------------------------------------------------------------------------
// tools (tasks mode). Each returns {output, event}; output is the tool result the model reads.

function err(msg) { return { output: `Error: ${msg}`, event: { event: "tool-error", error: msg } }; }

// 0.4.4-c2 (two_step_close; Kyle 11-30): the closing request is two turns. Step 1 (check the request against the changes) as the last
// task closes, or as a follow-up when the last open task is set aside; step 2 (the tests, then the summary) is a follow-up of its
// own, decided once, at the first normal stop after step 1 reached the model. opts.followups false (a session whose idle gets no
// follow-up: the user is there): the one message. state.closing {step, via, at, delivered, shown, at2}: in the state file, so a
// compaction or another process between the steps changes nothing; a step that is not delivered is never decided again.
const CLOSING_2 = "Run the project's full test suite (and any build or lint step, or the closest equivalent) once, and fix anything the changes broke. Then give your final summary for the user: build it from the tasks' reports in the task context, brought up to date with anything found or changed since.";
const twoStepOn = (state, opts) => featureOn(state, "two_step_close") && requirementsCheckOn(state) && reportOn(state) && !(opts && opts.followups === false);
function closing1(state) {
  const c = (s) => state.tasks.filter((t) => t.status === s).length;
  const parts = [`${c("done")} done`, ...(c("given_up") ? [`${c("given_up")} given up`] : []), ...(c("unfinished") ? [`${c("unfinished")} set aside unfinished`] : [])];
  return `All tasks are closed (${parts.join(", ")}).\nWhich requirement or example of the original request is not covered yet? Re-read the request${state.request ? " (it is in the task context)" : ""}, check each one against the changes, and fix any gap you find. If there is none, answer "none".`;
}
const CAPPED = Object.freeze(["length", "content-filter", "error"]);   // how a reply ended other than by the model stopping
function closing2(state, opts) {
  const c = state.closing;
  if (!c || c.step !== 1 || !c.delivered || currentTask(state) || closesOneTask(state)) return null;
  if (CAPPED.includes(opts.finish)) { c.wait = opts.finish; return null; }
  if (capReached(state, opts)) return null;
  state.prompts += 1; c.step = 2; c.at2 = Date.now();
  return { kind: "closing-2", text: CLOSING_2, after_ms: c.at2 - c.at };
}
// the closing-step-1 event of the tool call that just closed the last task (once)
function closingOpened(state) {
  const c = state.closing;
  if (!c || !c.fresh) return [];
  delete c.fresh;
  return [{ event: "closing-step-1", via: "tool", chars: closing1(state).length }];
}

function nextAfterClose(state, opts) {
  const cur = currentTask(state);
  if (cur) return `${taskText(state, cur, "Next: task")}\n\nWork on this task now. ${workRules(state)}`;
  if (closesOneTask(state)) return "Continue with the request.";
  if (state.final_pass == null && { ...DEFAULTS, ...opts }.finalPass) {
    state.final_pass = "tool";
    if (twoStepOn(state, opts)) { state.closing = { step: 1, via: "tool", at: Date.now(), delivered: true, shown: false, at2: null, fresh: true }; return closing1(state); }
    return finalPassText(state);
  }
  return "All tasks are closed.";
}

function newTask(state, id, t, implicit = false) {
  const task = { id, ...t, status: "open", notes: [], summary: null, reason: null, nudges: 0, closed_by: null };
  if (focuses(state)) task.handoff = null;
  if (reportOn(state)) task.report = null;               // v4.2.2: what the user reads at the end (shown once every task is closed)
  if (fileMapOn(state)) { task.reads = []; task.changed = []; }
  if (implicit) task.implicit = true;                    // v4: the user's message itself, not filed by the model
  if (stepsOn(state)) { task.steps = null; task.step_followup = false; }   // v4: this task's todo list (null: none seen yet)
  return task;
}

// focus mode: `at` = {request, git, files} from the adapter (the session's first message, the git snapshot from when
// the work began, the changed files now); ignored in the other modes.
function fileTasks(state, rawTasks, at = {}) {
  const cur0 = currentTask(state);
  const resetClosed = multiTurnResetOn(state) && state.tasks.length > 0 && hasFiled(state) && !cur0;
  if (resetClosed) resetFinishedBatch(state);
  const curAfterReset = currentTask(state);
  const over = implicitOn(state) && curAfterReset && curAfterReset.implicit ? curAfterReset : null;   // v4: the filed list takes over from the request
  // v4: the model closed the request itself before filing (no filed list yet): the list follows it, for that request
  const after = implicitOn(state) && !curAfterReset && state.tasks.length && !hasFiled(state) ? state.tasks[state.tasks.length - 1] : null;
  if (state.tasks.length && !over && !after) return err(`${state.tasks.length} tasks are already filed; use add_task to add another one, or list_tasks to see them`);
  const r = normalizeTasks(rawTasks, { notes: plannerNotesOn(state) });
  if (r.error) return err(r.error);
  let made;
  if (over) {
    if (state.tasks.length - 1 + r.tasks.length > LIMITS.tasks) return err(`at most ${LIMITS.tasks} tasks can be filed`);
    made = r.tasks.map((t, i) => newTask(state, over.id + i, t));
    // what was found and done before filing is the first task's: its notes, the files it read and changed, its step list
    made[0].notes = over.notes;
    if (over.reads) made[0].reads = over.reads;
    if (over.changed) made[0].changed = over.changed;
    if (stepsOn(state)) made[0].steps = over.steps || null;
    state.tasks.splice(state.tasks.indexOf(over), 1, ...made);
    state.tasks.forEach((t, i) => { t.id = i + 1; });
  } else if (after) {
    if (state.tasks.length + r.tasks.length > LIMITS.tasks) return err(`at most ${LIMITS.tasks} tasks can be filed`);
    made = r.tasks.map((t, i) => newTask(state, state.tasks.length + 1 + i, t));
    state.tasks.push(...made);
  } else {
    state.tasks = r.tasks.map((t, i) => newTask(state, i + 1, t));
    made = state.tasks;
  }
  if (focuses(state)) {
    if (over || after) state.request = (over || after).details;   // the request the list was filed from (kept as it arrived: already unquoted and clipped)
    else if (at.request != null && (state.request == null || resetClosed)) state.request = clipRequest(at.request);
    if (at.git !== undefined && state.git == null) state.git = at.git;
    if (at.files !== undefined) state.files = at.files;
  }
  let startedNow = false;
  if (startGateOn(state) && !state.started) { state.started = { at: Date.now(), via: "file_tasks" }; startedNow = true; }   // v4.2: filed without start_task_list
  const cur = currentTask(state);
  const out = [
    `Filed ${made.length} task${made.length === 1 ? "" : "s"}:`,
    ...made.map((t) => `${t.id}. ${t.title}`),
    "",
    taskText(state, cur, "Start with task"),
    "",
    `Work on the tasks one at a time. ${workRules(state)}`,
  ];
  return { output: out.join("\n"), event: { event: "filed", n: made.length, titles: made.map((t) => t.title), ...(startedNow ? { started: "file_tasks" } : {}) } };
}

function addTask(state, raw, at = {}) {
  if (state.tasks.length >= LIMITS.tasks) return err(`at most ${LIMITS.tasks} tasks can be filed`);
  const r = normalizeTask(raw, "task");
  if (r.error) return err(r.error);
  const cur0 = currentTask(state);
  // v4.2.1 (file_first): the list was started and nothing is filed yet: add_task files the list's first task -- it takes
  // over from the request, as file_tasks does -- so the request does not also become a task of its own (0.4.2 made the
  // whole request task 1 and the added one task 2, and the model then worked every task inside task 1)
  if (gated(state) && implicitOn(state) && cur0 && cur0.implicit) {
    const f = fileTasks(state, [r.task], at);
    if (String(f.output).startsWith("Error")) return f;
    const t = currentTask(state);
    return { output: `Added task ${t.id} of ${state.tasks.length}: ${t.title}. It is now the current task. If the request has other separate tasks, add each of them with add_task before you start on this one.`,
      event: { event: "added", id: t.id, title: t.title, first: true } };
  }
  if (implicitOn(state) && cur0 && cur0.implicit) {   // v4: the model starts a task list: the request becomes its first task
    delete cur0.implicit;
    state.request = cur0.details;
    if (at.git !== undefined && state.git == null) state.git = at.git;
    if (at.files !== undefined) state.files = at.files;
  }
  const t = newTask(state, state.tasks.length + 1, r.task);
  state.tasks.push(t);
  let startedNow = false;
  if (startGateOn(state) && !state.started) { state.started = { at: Date.now(), via: "add_task" }; startedNow = true; }   // v4.2
  const cur = currentTask(state);
  const tail = cur && cur.id !== t.id ? ` The current task is still task ${cur.id} (${cur.title}).` : (cur ? ` It is now the current task.` : "");
  return { output: `Added task ${t.id} of ${state.tasks.length}: ${t.title}.${tail}`, event: { event: "added", id: t.id, title: t.title, ...(startedNow ? { started: "add_task" } : {}) } };
}

function taskNote(state, id, text) {
  if (!state.tasks.length) return err("no tasks are filed in this session");
  const t = taskById(state, id);
  if (!t) return err(`there is no task ${JSON.stringify(id)}; tasks are numbered 1 to ${state.tasks.length}`);
  const s = clip(text, LIMITS.note);
  if (!s) return err("the note is empty");
  if (t.notes.length >= LIMITS.notesPerTask) t.notes.shift();
  t.notes.push({ text: s });
  if (doneNotesOn(state)) {   // v4.2: the result ends with the task's status, so a note never reads as closing it
    const tail = t.status === "open" ? (reportOn(state) ? NOTE_OPEN_REPORT : NOTE_OPEN) : `This task is closed (${STATUS_LABEL[t.status] || t.status}).`;
    return {
      output: [`Noted for task ${t.id} (${t.title}). Progress notes for this task so far:`, ...t.notes.map((n) => `- ${n.text}`), "", tail].join("\n"),
      event: { event: "noted", id: t.id, chars: s.length, status: t.status },
    };
  }
  return {
    output: [`Noted for task ${t.id} (${t.title}). Notes for this task so far:`, ...t.notes.map((n) => `- ${n.text}`)].join("\n"),
    event: { event: "noted", id: t.id, chars: s.length },
  };
}

// v4.2 (start_gate): the model says the request holds more than one separate problem. -> the planning instructions
function startTaskList(state, at = Date.now(), via = "start_task_list") {
  if (hasFiled(state)) return { output: `${state.tasks.length} tasks are already filed; use add_task to add another one, or list_tasks to see them.`, event: { event: "start-again", filed: true } };
  if (listCancelled(state)) return { output: NO_LIST_TEXT, event: { event: "start-declined", why: "cancelled" } };   // v4.2.1: no re-arm
  const again = listStarted(state);
  if (!again) state.started = { at, via };
  if (!again && fileFirstOn(state)) Object.assign(fileFirstOf(state), { round: 0, failed_round: 0, step: null, failed_step: null });   // v4.2.1: a new start (a later request): its own counts
  return { output: [again ? "The task list is already started." : "Task list started.", ...startLines(state)].join("\n"), event: { event: again ? "start-again" : "started", via } };
}

// 0.4.4-c1 (short_bash): opencode's bash described in 900 to 1,000 characters, with the values opencode 1.18.34 wrote into its own text
// (shell, OS, timeout, output limits, scratch directory). Checked on the real binary: a background command without both streams sent
// to a file holds the call until it ends; with them the call returns at once and the process lives on. null: a text this does not
// know (another opencode, another shell family): the caller leaves the description as it is.
function shortBash(text) {
  const t = String(text || "");
  const os = t.match(/^Be aware: OS: ([^,\n]+), Shell: ([^\n]+)$/m), time = t.match(/will time out after (\d+)ms\./);
  const out = t.match(/If the output exceeds (\d+) lines or (\d+) bytes, it will be truncated and the full output will be written to a file\./);
  const tmp = t.match(/^Use `([^`\n]+)` for temporary work outside the workspace\./m);
  if (!/^Executes a given bash command /.test(t) || !/^All commands run in the current working directory by default\. Use the `workdir` parameter/m.test(t) || !os || !time || !out || !tmp) return null;
  return [
    `Runs a command in ${os[2].trim()} on ${os[1].trim()}, in the project's working directory. To run it in another directory, set \`workdir\` (no \`cd\`).`,
    `A command is stopped after ${time[1]} ms; for one that needs longer, set \`timeout\` (in milliseconds).`,
    `Run a server, a watcher or a long job in the background with all its output in a file, for example \`npm run dev > ${tmp[1]}/dev.log 2>&1 &\`, and read the file to see how it is doing. In the foreground, or in the background without that redirect, the call waits for it until the timeout.`,
    `Output over ${out[1]} lines or ${out[2]} bytes is cut, and all of it is saved to a file you can read or grep, so there is no need to cut it with head or tail.`,
    `${tmp[1]} is for temporary files outside the workspace: it exists and needs no permission.`,
    "Commands that do not depend on each other can be separate calls in one message.",
    "For files, prefer the file tools: read, edit, write, glob and grep.",
  ].join("\n");
}
// hide_tools: the heading over the task tools' full texts in start_multi_task's reply (4.3-4's)
const TASK_TOOLS_HEAD = "The task tools:";

// v4.3-1 (choice_gate): the forced start choice. The wording is the v4.3 start-choice trial's wording A, verbatim.
const CHOICE_GATE = "Before you start working, call one of these two tools: if the user's request is multiple discrete tasks that can be " +
  "split up and worked on sequentially, call start_multi_task(); otherwise, if it is one task (even if it may have many sub-tasks " +
  "as you work towards completion), call start_single_task().";
const CHOICE_BLOCK = `<task_planning>\n${CHOICE_GATE}\n</task_planning>`;
// v4.3-2 (0.4.3-2, Kyle 11-28: "4.3-2 for all future runs please"): choice_one_task -- the gate in the trial's wording B, the gate
// line and this sentence joined by one space as that build joins them (Ornith on RustingStrata false-split a single bug under 4.3-1)
const CHOICE_ONE_TASK = "Several symptoms of one bug, the steps of one change, and investigating then fixing one problem are each one task.";
const CHOICE_BLOCK_B = `<task_planning>\n${CHOICE_GATE} ${CHOICE_ONE_TASK}\n</task_planning>`;
// 0.4.5 (direct_path; Kyle 12-16): three choices by how much planning the request needs. Direct = no todo list and no task
// list (answering, looking up, tools allowed, no file change); one task = a todo list; task list = several separate pieces.
const CHOICE_GATE_45 = "Before you start working, decide which of these three fits the request, and make that call first:\n" +
  "- Direct: no todo list is needed. You answer or look something up, with no change to any file. Call start_direct().\n" +
  "- One task: you need a todo list with steps to work through, but it is one piece of work. Call start_single_task().\n" +
  "- Task list: the request is several separate pieces of work that can each be done on their own. Call start_multi_task().\n" +
  "If you're not sure, choose one task.";
const CHOICE_BLOCK_45 = `<task_planning>\n${CHOICE_GATE_45} ${CHOICE_ONE_TASK}\n</task_planning>`;
const choiceBlock = (state) => (directOn(state) ? CHOICE_BLOCK_45 : featureOn(state, "choice_one_task") ? CHOICE_BLOCK_B : CHOICE_BLOCK);
const CHOICE_TOOLS = Object.freeze(["start_multi_task", "start_single_task"]);
const START_DIRECT = "start_direct";
const CHOICE_TOOLS_45 = Object.freeze([...CHOICE_TOOLS, START_DIRECT]);
const CHOICE_LIMIT = 3;
const CHOICE_FIRST = "Before anything else, call start_single_task() or start_multi_task(): nothing else first.";   // the re-prompt
const CHOICE_REFUSED = "Not run: before anything else, call start_single_task() or start_multi_task(): nothing else first.";
const CHOICE_FIRST_45 = "Before anything else, call start_direct(), start_single_task() or start_multi_task(): nothing else first.";
const CHOICE_REFUSED_45 = "Not run: before anything else, call start_direct(), start_single_task() or start_multi_task(): nothing else first.";
const DIRECT_TEXT = "Noted: this request needs no todo list or task list. Answer it or look it up directly. Make no file changes; if it turns out to need changes, call start_single_task() first.";
const DIRECT_AGAIN = "Already noted: this request needs no todo list or task list.";
const DIRECT_REFUSED = "Not run: this is a direct answer, with no file changes. Call start_single_task() to make changes.";
const NO_CHOICE_TEXT = "Not run: no choice is needed any more, so work on the request as one task. Make this call again to run it.";
// start_single_task's reply: the todo guidance the v1-3 system prompt no longer carries (Kyle 11-28; one constant to edit)
const TODO_GUIDE = [
  "Start a todo list (todowrite) for this task: what the request asks for, in its own words, with the steps you plan beside it. Keep one item in progress at a time, and mark an item completed only once its change is made and checked. Update the list in the same message as your next tool call, not as a step of its own.",
  "Before your final message, look at the list. If an item is still open, work on it.",
  "In a long session, earlier context may be replaced by a summary. The todo list carries over, so keep it current.",
].join("\n");
const SINGLE_TEXT = TODO_GUIDE;
const SINGLE_ACK = "Noted: work on the request as one task.";          // 0.4.4-c1 (todo off): start_single_task's whole reply
// 0.4.4-cb (plan_line; Kyle 12-01, he may reword it): start_single_task's whole reply instead (todo off)
const SINGLE_PLAN = "Noted: work on the request as one task.";
const planLineOn = (state) => choiceOn(state) && featureOn(state, "plan_line");
// 0.4.4-cb (single_check, off by default): one last check after the final message of a request worked as one task
const SINGLE_CHECK = "One last check: compare each requirement of the request with your changes. Fix only a gap you find and make no other changes, then give your final message.";
const INERT_TEXT = "Not run: this request is worked as one task.";       // 0.4.4-c1 (single_inert): a task-list tool outside a task list
const NEXT_TEXT = "Not run: this tool is available from your next message on.";   // ... called in the response that started the list
// the one-line answer to a task-list tool that has nothing to act on, or null (the tool runs): no list started or filed for the
// session (a one-task request, a cancelled list, a sub-agent's session: no state), or finish / give up on a request that is itself one task
function inertReply(state, tool, id) {
  if (!state) return INERT_TEXT;
  if (!inertOn(state)) return null;
  if (!listStarted(state)) return INERT_TEXT;
  if (tool === "finish_task" || tool === "give_up_task") { const t = taskById(state, id); if (t && t.implicit) return INERT_TEXT; }
  return null;
}
// the closing request is for a filed list: never for a request worked as one task, however that came to be closed
const closesOneTask = (state) => inertOn(state) && (!hasFiled(state) || !!(state.tasks[state.tasks.length - 1] || {}).implicit);
// single_todo_first: a call before the first todowrite; the CHOICE_LIMIT-th strike lets the task go on without the list
const TODO_FIRST_REFUSED = "Not run: before anything else, write your todo list for this task with todowrite.";
const TODO_SKIP_TEXT = "Not run: go on with the task without the todo list. Make this call again to run it.";
const TODO_FIRST_ALLOWED = Object.freeze(["todowrite", "start_multi_task", "start_single_task"]);
// single_todo_end_check: the follow-up at a stop with open todo items, at most TODO_CHECKS per session
const TODO_CHECKS = 2;
const todoCheckText = (items) => `Before you finish: these items on your todo list are still open: ${items.join("; ")}. Finish them, or, if they are done or no longer needed, update the list.`;
const SINGLE_AGAIN = "Already noted: work on the request as one task.";
const MULTI_AGAIN = "Already noted: this request is worked as a task list.";
// the request a choice is for: the last task (the request itself, implicit, until a list is filed over it)
const requestId = (state) => { const last = state.tasks[state.tasks.length - 1]; return last ? last.id : null; };
// the current request's choice record (created on its first refusal, choice or re-prompt); earlier requests' stay in the list
function choiceOf(state, create = false) {
  if (!Array.isArray(state.choices)) state.choices = [];
  const batch = state.batch || 0;
  const id = requestId(state);
  const c = state.choices[state.choices.length - 1];
  if (c && c.task === id && (c.batch || 0) === batch) return c;
  if (!create) return null;
  const n = { task: id, ...(batch ? { batch } : {}), choice: null, tool: null, via: null, calls_before: 0, refused: 0, refused_calls: 0, refused_tools: [], reprompted: false,
              step: null, strike_step: null, at: null };
  state.choices.push(n);
  return n;
}
function choiceRecord(state) { return choiceOn(state) ? choiceOf(state) : null; }
// 0.4.5 (direct_path, on with the 0.4.5 keys): the request was answered as direct and no list is filed or started for it
const directOn = (state) => featureOn(state, "direct_path");
const directPending = (state) => {
  if (!directOn(state) || hasFiled(state) || state.started) return false;
  const c = choiceOf(state);
  return !!(c && c.choice === "direct");
};
// the current request still needs its choice: no list filed or started for it, nothing chosen yet
function choicePending(state) {
  if (!choiceOn(state) || hasFiled(state) || state.started) return false;
  const c = choiceOf(state);
  return !(c && c.choice);
}
const decided = (c) => ({ event: "choice", choice: c.choice, tool: c.tool, via: c.via, calls_before: c.calls_before, refused: c.refused, task: c.task });
// before the choice every call but the two start tools is refused (the adapter's tool.execute.before throws the text). One
// strike per step, as the file-first gate; the CHOICE_LIMIT-th strike proceeds as one task (its call refused with
// NO_CHOICE_TEXT, the next one runs). opencode's `invalid` stand-in for a malformed start call runs (its own error), no strike.
// -> null (the call runs) | {block, event, decided?}
function choiceGate(state, tool, { step, args } = {}) {
  if (!choicePending(state)) return null;
  const name = String(tool);
  const tools = directOn(state) ? CHOICE_TOOLS_45 : CHOICE_TOOLS;
  if (tools.includes(name)) return null;
  let label = name;
  if (name === "invalid") {
    const meant = args && typeof args === "object" && typeof args.tool === "string" ? args.tool : "";
    if (tools.includes(meant)) return null;
    label = `invalid:${meant || "?"}`;
  }
  const c = choiceOf(state, true);
  c.refused_calls += 1; c.calls_before += 1;
  if (c.refused_tools.length < 20) c.refused_tools.push(label);
  const counted = strike(c, "refused", "strike_step", step);
  const event = { event: "choice-refused", tool: label, n: c.refused, ...(counted ? {} : { same_step: true }) };
  if (counted && c.refused >= CHOICE_LIMIT) {
    Object.assign(c, { choice: "no_choice", tool: null, via: "refusals", step: step ?? null, at: Date.now() });
    return { block: NO_CHOICE_TEXT, event, decided: decided(c) };
  }
  return { block: directOn(state) ? CHOICE_REFUSED_45 : CHOICE_REFUSED, event };
}
// 0.4.5 (direct_path): start_direct. Before any choice it is the choice; after it, a file-changing call is refused (directGate)
// until start_single_task / start_multi_task changes the choice. -> {output, event}
function startDirect(state, { step, at = Date.now() } = {}) {
  if (choicePending(state)) {
    const c = choiceOf(state, true);
    Object.assign(c, { choice: "direct", tool: START_DIRECT, via: "tool", step: step ?? null, at });
    return { output: DIRECT_TEXT, event: decided(c) };
  }
  const c = choiceOf(state);
  if (c && c.choice === "direct") return { output: DIRECT_AGAIN, event: { event: "choice-again", tool: START_DIRECT, first: "direct" } };
  return { output: hasFiled(state) || state.started ? MULTI_AGAIN : SINGLE_AGAIN, event: { event: "choice-again", tool: START_DIRECT, first: c ? c.choice : null } };
}
// 0.4.5 (direct_path): in a direct request a file-changing call (changesFiles: a file tool, or a bash command that writes) is refused.
// -> null | {block, event}
function directGate(state, tool, { args } = {}) {
  if (!directOn(state)) return null;
  const c = choiceOf(state);
  if (!c || c.choice !== "direct") return null;
  if (!changesFiles(String(tool), args)) return null;
  c.refused_writes = (c.refused_writes || 0) + 1;
  return { block: DIRECT_REFUSED, event: { event: "direct-refused", tool: String(tool), n: c.refused_writes } };
}
// 0.4.5 (divider_split; Kyle 12-16): a message with the divider `~!@` in it is a task list the user has already made. Each
// non-empty part is a task, in order (the text before the first divider is task 1). With no open list the parts are filed
// as the list (the choice is multi, so no gate asks again); with an open list each part is added with add_task, so the new
// work waits until the end.
const DIVIDER = "~!@";
const dividerOn = (state) => featureOn(state, "divider_split");
function dividerSegments(text) {
  const s = String(text || "");
  if (!s.includes(DIVIDER)) return null;
  const parts = s.split(DIVIDER).map((x) => x.trim()).filter(Boolean);
  return parts.length ? parts : null;
}
const taskFromText = (text) => ({ title: (text.split("\n")[0].trim() || "Task").slice(0, 120), details: text });
function divideMessage(state, parts, at = {}) {
  if (!dividerOn(state) || !parts || !parts.length) return null;
  if (hasFiled(state) && currentTask(state)) {
    const outs = parts.map((p) => addTask(state, taskFromText(p), at));
    const failed = outs.filter((o) => String(o.output).startsWith("Error")).length;
    return { event: "divided", mode: "add", n: parts.length, failed };
  }
  const r = fileTasks(state, parts.map(taskFromText), at);
  if (String(r.output).startsWith("Error")) return { event: "divided", mode: "failed", n: parts.length, reason: String(r.output).slice(0, 200) };
  const c = choiceOf(state, true);
  Object.assign(c, { choice: "multi", tool: "divider", via: "divider", step: at.step ?? null, at: at.at ?? Date.now() });
  return { event: "divided", mode: "file", n: parts.length };
}
// 0.4.5 (resume_frame; Kyle 12-16): while a task list is open, the user's next message goes to the model with the whole list, the
// current task and what a new message can mean (add_task to defer new work, task_note to keep what matters, otherwise continue).
// markUserMessage is called on every user message; frameFor gives the text the view adds to that message on each step.
const resumeOn = (state) => featureOn(state, "resume_frame");
function markUserMessage(state, { divider = false, msg = null } = {}) {
  if (!resumeOn(state)) return false;
  const open = !divider && hasFiled(state) && !!currentTask(state);
  if (!open) { delete state.frame; return false; }
  state.frame = { msg: msg || null };
  return true;
}
/** A task list is filed and still has an open task (the state a divider message adds to, and a framed message is sent into). */
function listOpen(state) { return !!state && hasFiled(state) && !!currentTask(state); }
function frameFor(state) {
  if (!resumeOn(state) || !state.frame || !hasFiled(state)) return null;
  const cur = currentTask(state);
  if (!cur) return null;
  return [
    "You are in the middle of this task list:",
    ...listLines(state),
    `You are working on task ${cur.id}: ${cur.title}.`,
    "You have just been given a new message while in the middle of this work. If it is a new piece of work to put off until the end, call add_task(task). If it is not a new task, take it into account and carry on, recording anything worth keeping with task_note. If it is only an instruction to continue, then continue.",
  ].join("\n");
}
// start_multi_task ("multi") / start_single_task ("single"). Multi = start_task_list exactly (its result and the started
// state); single = the no-list flow. After a choice: single again says so; multi after single / no_choice starts the list
// (the model changed its mind, as file_tasks would file one in 0.4.2-3's no-list flow; the first choice stays the record).
function startChoice(state, which, { step, at = Date.now() } = {}) {
  const tool = which === "multi" ? "start_multi_task" : "start_single_task";
  if (choicePending(state) || directPending(state)) {   // 0.4.5: a direct request changed to a task (its choice is replaced)
    const c = choiceOf(state, true);
    Object.assign(c, { choice: which, tool, via: "tool", step: step ?? null, at });
    if (which !== "multi") {
      if (todoFirstOn(state)) c.todo_first = { written: false, skipped: false, refused: 0, refused_calls: 0, refused_tools: [], strike_step: null };
      if (todoOn(state) && !writeGateOn(state)) return { output: SINGLE_TEXT, event: decided(c) };
      const ack = planLineOn(state) ? SINGLE_PLAN : SINGLE_ACK;   // 0.4.4-cb3: B2's reply; 0.4.4-cb4: the protocol after it
      return { output: investigateOn(state) ? `${ack} ${INVESTIGATE_SINGLE}` : ack, event: decided(c) };
    }
    const r = startTaskList(state, at, "start_multi_task");
    return { output: r.output, event: decided(c), also: [r.event] };
  }
  const c = choiceOf(state);
  if (which === "multi") {
    if (c && (c.choice === "single" || c.choice === "no_choice") && !hasFiled(state) && !state.started && !listCancelled(state)) {
      c.changed = { to: "multi", at, step: step ?? null };
      const r = startTaskList(state, at, "start_multi_task");
      return { output: r.output, event: { event: "choice-changed", from: c.choice, to: "multi", task: c.task }, also: [r.event] };
    }
    return startTaskList(state, at, "start_multi_task");   // filed: already filed; cancelled: no list (started: refused before it runs)
  }
  return { output: hasFiled(state) || state.started ? MULTI_AGAIN : SINGLE_AGAIN, event: { event: "choice-again", tool, first: c ? c.choice : null } };
}
// single_todo_first: after start_single_task, every call but todowrite (and the start tools) is refused until the first
// todowrite; one strike per step; the CHOICE_LIMIT-th strike lets it go on (todo_skipped). -> null | {block, event, done?}
function todoFirstGate(state, tool, { step, args } = {}) {
  if (!todoFirstOn(state) || hasFiled(state) || state.started) return null;
  const c = choiceOf(state);
  const t = c && c.choice === "single" ? c.todo_first : null;
  if (!t || t.written || t.skipped) return null;
  const name = String(tool);
  let label = name;
  if (name === "invalid") {
    const meant = args && typeof args === "object" && typeof args.tool === "string" ? args.tool : "";
    if (TODO_FIRST_ALLOWED.includes(meant)) return null;          // a malformed todowrite: its own error, no strike
    label = `invalid:${meant || "?"}`;
  } else if (name === "todowrite") {
    t.written = true;
    return { pass: true, event: { event: "todo-first", outcome: "written", refused: t.refused, calls_before: t.refused_calls } };
  } else if (TODO_FIRST_ALLOWED.includes(name)) return null;
  t.refused_calls += 1;
  if (t.refused_tools.length < 20) t.refused_tools.push(label);
  const counted = strike(t, "refused", "strike_step", step);
  const event = { event: "todo-refused", tool: label, n: t.refused, ...(counted ? {} : { same_step: true }) };
  if (counted && t.refused >= CHOICE_LIMIT) {
    t.skipped = true;
    return { block: TODO_SKIP_TEXT, event, done: { event: "todo-first", outcome: "skipped", refused: t.refused, calls_before: t.refused_calls } };
  }
  return { block: TODO_FIRST_REFUSED, event };
}
// single_todo_end_check: a stop on a one-task request whose todo list has open items -> the follow-up naming them
const openStep = (x) => !!x && (x.status === "pending" || x.status === "in_progress");
function todoEndFollowup(state, cur, opts) {
  if (!todoEndOn(state)) return null;
  const c = choiceOf(state);
  if (!c || (c.choice !== "single" && c.choice !== "no_choice")) return null;
  const open = (cur.steps || []).filter(openStep).map((x) => String(x.content || "").trim()).filter(Boolean);
  if (!open.length) return { none: true };
  const sent = (state.choices || []).reduce((a, x) => a + ((x && x.end_checks) || []).length, 0);
  if (sent >= TODO_CHECKS || capReached(state, opts)) return { none: true };
  if (!Array.isArray(c.end_checks)) c.end_checks = [];
  c.end_checks.push({ open: open.slice(0, 50), at: Date.now() });
  state.prompts += 1;
  return { kind: "todo-check", task: cur.id, n: open.length, text: todoCheckText(open) };
}
// 0.4.4-cb3 (todo_before_write; Kyle 12-03: "lets try making it required before writes for both singles and composites"): in the
// current task -- a request worked as one task, or the current task of a task list -- a file-changing call (WRITE_TOOLS) is refused
// until a todowrite with an open item (pending / in_progress) was made for this task; an earlier task's list does not count (each task
// has its own write_gate). Reading, searching, commands, todowrite and the driver's tools are never refused here. One strike per step;
// the CHOICE_LIMIT-th strike lets its call run ("skipped", 4.3-2's todo_skipped). Not before the choice or between start_multi_task and
// filing (those gates' turn), not with no current task (every task closed). The todowrite call itself (noteTodoWrite, from the
// adapter's tool.execute.before) and the todo.updated event (noteTodos) both mark the list, so a list and a change in one response pass.
// 0.4.4-cb3.1 (bash_write_gate; ai-5b 12-03: Inkling changes files through bash -- 83 of 96 Inkling runs wrote ONLY through bash, so
// the cb3 gate never fired for it; Kyle's spec is "required before writes"): a bash call that changes a file counts as a write for the
// write gate. bashWrites(command, workdir) -> null (no change seen) | a short reason (logged with the gate's events). Conservative, so a
// read, a search or a test / build run is never refused: what counts as a change, after a small shell lexer (quotes, escapes, comments,
// ; && || | & ( ), redirections, heredocs, here-strings, $( ) and backticks, which are checked too):
//   - an output redirection (> >> >| &> &>>) to a path that is not /dev/null, /dev/stdout, /dev/stderr, /dev/tty, /dev/fd/N, an fd
//     (2>&1, >&2), or under /tmp, /var/tmp, /dev/shm or $TMPDIR (a heredoc << and a here-string <<< are input, never a write);
//   - sed -i / --in-place (any short-option cluster with i), perl -i (in a cluster of argument-less switches), tee, patch (not
//     --dry-run), cp / mv / install / ln / rsync onto a non-/tmp destination (mv: also from a non-/tmp source), rm / touch / truncate /
//     rmdir / unlink / shred on a non-/tmp operand, dd of=, find -delete or -exec <a write>, prettier / biome --write, eslint --fix;
//   - git apply (not --check / --stat), am, restore, rm, mv, merge, rebase, cherry-pick, revert, pull, switch, checkout with a path or
//     -- (not -b / -B / --orphan alone), reset --hard, clean -f, stash (no subcommand, push, pop, apply, save);
//   - bash / sh -c and eval (their text, recursively); sudo, env, timeout, nohup, xargs (its files come from stdin) and the like are
//     looked through; if / then / do / ! ... are skipped;
//   - an interpreter (python*, node, deno, bun, ruby, perl, php) given its script on the command line (-c, -e, --eval, -p, -r) or on
//     stdin (no script file, or "-": the heredoc / here-string) whose text has a write call: open(..., 'w' | 'a' | 'x' | '+' ...) or
//     mode=, .write_text / .write_bytes, shutil.copy* / move / rmtree, os.rename / replace / remove / unlink / rmdir / truncate,
//     Path(...).unlink / rename / touch, .unlink(, fileinput inplace=True; writeFile(Sync) / appendFile(Sync) / createWriteStream /
//     rename / rm / unlink / copyFile / cp (fs, fs.promises, Deno, Bun.write); File.write / IO.write / FileUtils (ruby); open with '>'
//     / unlink / rename / $^I (perl); file_put_contents / fopen w (php). A line naming a /tmp path is left out, and so is a script
//     run from a /tmp directory with no absolute path outside /tmp in it. A script FILE (python3 fix.py) is not read: not counted.
// The directory: the bash tool's workdir, then each `cd` (a relative path under a /tmp directory is a scratch file).
const BASH_WRITES = (() => {
  // ---- the shell: a small lexer (quotes, escapes, comments, operators, redirections, heredocs, $( ), backticks) ----
  const SAFE_DEV = /^\/dev\/(null|stdout|stderr|tty|fd\/\d+)$/;
  const TMP = /^(\/tmp|\/var\/tmp|\/dev\/shm)(\/|$)/;
  const INTERP = /^(python(\d+(\.\d+)?)?|node|nodejs|deno|bun|ruby|perl|php)$/;
  const SKIP_WORDS = new Set(["if", "then", "else", "elif", "do", "while", "until", "!", "{", "}", "time", "fi", "done", "esac", "in"]);
  const WRAPPERS = new Set(["sudo", "nohup", "command", "exec", "builtin", "nice", "ionice", "stdbuf", "env", "timeout", "time", "xargs", "unbuffer", "chronic", "flock"]);

  // split a command line into simple commands: [{words: [string], quoted: [bool], redirs: [{op, fd, target}], heredocs: [body], subs: [text]}]
  function lex(src) {
    const cmds = []; let cur = newCmd(); let word = null, wq = false; const pendingDocs = [];
    function newCmd() { return { words: [], quoted: [], redirs: [], heredocs: [], herestrings: [], subs: [] }; }
    const endWord = () => { if (word !== null) { if (cur.pendingRedir) { cur.pendingRedir.target = word; cur.pendingRedir.quoted = wq; cur.redirs.push(cur.pendingRedir); cur.pendingRedir = null; } else if (cur.pendingDoc) { pendingDocs.push({ cmd: cur, delim: word, strip: cur.pendingDoc.strip }); cur.pendingDoc = null; } else if (cur.pendingHereStr) { cur.herestrings.push(word); cur.pendingHereStr = false; } else { cur.words.push(word); cur.quoted.push(wq); } } word = null; wq = false; };
    const endCmd = () => { endWord(); if (cur.words.length || cur.redirs.length || cur.heredocs.length || pendingDocs.some((d) => d.cmd === cur)) cmds.push(cur); cur = newCmd(); };
    const add = (s) => { word = (word || "") + s; };
    let i = 0; const n = src.length;
    // the matching end of $( ... ) / ` ... ` from i (just after the opener)
    const closeParen = (j) => { let depth = 1; while (j < n) { const c = src[j]; if (c === "\\") { j += 2; continue; } if (c === "'") { const k = src.indexOf("'", j + 1); j = k < 0 ? n : k + 1; continue; } if (c === '"') { j++; while (j < n && src[j] !== '"') { if (src[j] === "\\") j++; j++; } j++; continue; } if (c === "(") depth++; else if (c === ")" && --depth === 0) return j; j++; } return n; };
    while (i < n) {
      const c = src[i];
      if (c === "\\") { if (src[i + 1] === "\n") { i += 2; continue; } add(src[i + 1] || ""); wq = true; i += 2; continue; }
      if (c === "'") { const k = src.indexOf("'", i + 1); add(src.slice(i + 1, k < 0 ? n : k)); wq = true; i = k < 0 ? n : k + 1; continue; }
      if (c === "$" && src[i + 1] === "'") { let j = i + 2, s = ""; while (j < n && src[j] !== "'") { if (src[j] === "\\") { s += src[j + 1] === "n" ? "\n" : src[j + 1]; j += 2; } else s += src[j++]; } add(s); wq = true; i = j + 1; continue; }
      if (c === '"') { let j = i + 1, s = ""; while (j < n && src[j] !== '"') { if (src[j] === "\\" && '"\\$`\n'.includes(src[j + 1])) { s += src[j + 1]; j += 2; continue; } if (src[j] === "$" && src[j + 1] === "(") { const e = closeParen(j + 2); cur.subs.push(src.slice(j + 2, e)); s += "$(...)"; j = e + 1; continue; } s += src[j++]; } add(s); wq = true; i = j + 1; continue; }
      if (c === "$" && src[i + 1] === "(" && src[i + 2] !== "(") { const e = closeParen(i + 2); cur.subs.push(src.slice(i + 2, e)); add("$(...)"); i = e + 1; continue; }
      if (c === "`") { const k = src.indexOf("`", i + 1); cur.subs.push(src.slice(i + 1, k < 0 ? n : k)); add("`...`"); i = k < 0 ? n : k + 1; continue; }
      if (c === "#" && word === null) { while (i < n && src[i] !== "\n") i++; continue; }
      if (c === "\n") {
        endCmd();
        i++;
        for (const d of pendingDocs.splice(0)) {   // heredoc bodies start on the next line
          const lines = []; let found = false;
          while (i < n) { let e = src.indexOf("\n", i); if (e < 0) e = n; const line = src.slice(i, e); i = e + 1; if ((d.strip ? line.replace(/^\t+/, "") : line) === d.delim) { found = true; break; } lines.push(line); }
          d.cmd.heredocs.push(lines.join("\n"));
          if (!found) break;
        }
        continue;
      }
      if (c === " " || c === "\t") { endWord(); i++; continue; }
      if (c === ";" || c === "|" || c === "&" || c === "(" || c === ")") {
        if (c === "&" && src[i + 1] === ">") {   // &> / &>> file
          endWord(); const op = src[i + 2] === ">" ? "&>>" : "&>"; cur.pendingRedir = { op, fd: "&" }; i += op.length; continue;
        }
        if (c === "&" && word !== null && /^\d*$/.test(word) && src[i - 1] === ">") { add(c); i++; continue; }
        endCmd(); i += (src[i + 1] === c && (c === "|" || c === "&" || c === ";")) ? 2 : 1; continue;
      }
      if (c === ">" || c === "<") {
        let fd = null;
        if (word !== null && /^\d+$/.test(word) && !wq) { fd = word; word = null; } else endWord();
        if (c === "<") {
          if (src.startsWith("<<<", i)) { cur.pendingHereStr = true; i += 3; continue; }
          if (src.startsWith("<<", i)) { const strip = src[i + 2] === "-"; cur.pendingDoc = { strip }; i += strip ? 3 : 2; continue; }
          if (src[i + 1] === "(") { const e = closeParen(i + 2); cur.subs.push(src.slice(i + 2, e)); i = e + 1; continue; }   // <( ... )
          if (src[i + 1] === "&") { i += 2; cur.pendingRedir = { op: "<&", fd }; continue; }
          cur.pendingRedir = { op: "<", fd }; i++; continue;
        }
        if (src[i + 1] === "(") { const e = closeParen(i + 2); cur.subs.push(src.slice(i + 2, e)); i = e + 1; continue; }   // >( ... )
        let op = ">"; if (src[i + 1] === ">") op = ">>"; else if (src[i + 1] === "|") op = ">|"; else if (src[i + 1] === "&") op = ">&";
        i += op.length; cur.pendingRedir = { op, fd }; continue;
      }
      add(c); i++;
    }
    endCmd();
    for (const d of pendingDocs) d.cmd.heredocs.push("");
    return cmds;
  }

  const isSafeTarget = (t, cwd) => {
    if (t == null) return true;
    if (t === "" || t === "-" || /^&?\d+$/.test(t) || t === "&-") return true;
    if (SAFE_DEV.test(t)) return true;
    if (TMP.test(t)) return true;
    if (/^\$\{?(TMPDIR|TMP|TEMP)\b/.test(t) || /^\$\(?mktemp/.test(t) || /\$\{?\w*tmp\w*\}?/i.test(t) && !t.includes("/")) return true;
    if (!t.startsWith("/") && !t.startsWith("~") && !t.startsWith("$") && cwd && TMP.test(cwd)) return true;
    return false;
  };

  // ---- scripts given to an interpreter: the calls that write ----
  const PY_WRITE = [/\.write_(text|bytes)\s*\(/, /\bshutil\.(copy|copy2|copyfile|copytree|copymode|move|rmtree)\s*\(/, /\bos\.(rename|renames|replace|remove|unlink|rmdir|removedirs|truncate)\s*\(/, /\bPath\s*\([^)]*\)\s*\.(unlink|rename|replace|touch|rmdir)\s*\(/, /\.unlink\s*\(/, /\binplace\s*=\s*True/];
  const JS_WRITE = [/\b(writeFileSync|appendFileSync|createWriteStream|renameSync|copyFileSync|cpSync|rmSync|unlinkSync|truncateSync|rmdirSync)\s*\(/, /\bfs(\.promises)?\.(writeFile|appendFile|rename|rm|unlink|copyFile|cp|truncate|rmdir)\s*\(/, /(^|[^\w])(writeFile|appendFile)\s*\(/, /\.promises\.(writeFile|appendFile|rename|rm|unlink|copyFile|cp|truncate|rmdir)\s*\(/, /\bDeno\.(writeTextFile|writeFile|remove|rename|copyFile|truncate)(Sync)?\s*\(/, /\bBun\.write\s*\(/];
  const RB_WRITE = [/\bFile\.(write|delete|rename|unlink|truncate)\s*\(/, /\bIO\.write\s*\(/, /\bFileUtils\.(cp|cp_r|mv|rm|rm_f|rm_r|rm_rf|touch|copy|move|remove)\b/];
  const PL_WRITE = [/\bopen\s*\(?\s*(my\s+)?[$\w]+\s*,\s*['"]\s*\+?(>>?|\+<)/, /\bopen\s*\(?\s*(my\s+)?[$\w]+\s*,\s*['"]\s*>/, /\bunlink\s*[(\s$'"]/, /\brename\s*\(/, /\$\^I\s*=/];
  const PHP_WRITE = [/\bfile_put_contents\s*\(/, /\bunlink\s*\(/, /\brename\s*\(/, /\bfopen\s*\([^,]+,\s*['"][wax+]/];
  // open(<path>, <mode>) / open(<path>, mode=<mode>) with a mode that writes ('w', 'a', 'x' or '+'); the path a /tmp literal: not counted
  function openWrites(text) {
    const re = /(^|[^\w.])((?:io\.|codecs\.)?open|File\.open)\s*\(/g; let m;
    while ((m = re.exec(text))) {
      let j = m.index + m[0].length, depth = 1, args = [], a = "", q = null;
      while (j < text.length && depth > 0) {
        const c = text[j];
        if (q) { a += c; if (c === "\\") { a += text[j + 1] || ""; j += 2; continue; } if (c === q) q = null; j++; continue; }
        if (c === "'" || c === '"') { q = c; a += c; j++; continue; }
        if (c === "(" || c === "[" || c === "{") depth++;
        if (c === ")" || c === "]" || c === "}") { depth--; if (depth === 0) break; }
        if (c === "," && depth === 1) { args.push(a.trim()); a = ""; j++; continue; }
        a += c; j++;
      }
      args.push(a.trim());
      const mode = args.find((x, k) => k > 0 && /^mode\s*=/.test(x)) || (args[1] && !/^\w+\s*=/.test(args[1]) ? args[1] : null);
      const lit = mode && mode.replace(/^mode\s*=\s*/, "").match(/^[rbu]?(['"])([^'"]*)\1$/i);
      if (lit && /^[rwabxtU+]{1,4}$/.test(lit[2]) && /[wax+]/.test(lit[2])) {
        if (/^[rbuf]?['"](\/tmp|\/var\/tmp)\//.test(args[0])) continue;
        return true;
      }
    }
    return false;
  }
  function scriptWrites(lang, text) {
    if (!text) return false;
    const lines = text.split("\n").filter((l) => !/['"](\/tmp|\/var\/tmp)\//.test(l)).join("\n");   // a line that names a /tmp path: its writes are not the project's
    if (lang === "py") return openWrites(lines) || PY_WRITE.some((r) => r.test(lines));
    if (lang === "js") return JS_WRITE.some((r) => r.test(lines));
    if (lang === "rb") return openWrites(lines) || RB_WRITE.some((r) => r.test(lines));
    if (lang === "pl") return PL_WRITE.some((r) => r.test(lines));
    if (lang === "php") return PHP_WRITE.some((r) => r.test(lines));
    return false;
  }
  const langOf = (name) => (/^python/.test(name) ? "py" : /^(node|nodejs|deno|bun)$/.test(name) ? "js" : name === "ruby" ? "rb" : name === "perl" ? "pl" : name === "php" ? "php" : null);

  // ---- one simple command ----
  const base = (w) => String(w || "").replace(/^.*\//, "");
  const operands = (ws) => { const out = []; let end = false; for (const w of ws) { if (!end && w === "--") { end = true; continue; } if (!end && /^-/.test(w)) continue; out.push(w); } return out; };
  function simpleWrites(c, ctx) {
    for (const r of c.redirs) if ([">", ">>", ">|", "&>", "&>>"].includes(r.op) && !isSafeTarget(r.target, ctx.cwd)) return `redirect to ${r.target}`;
    for (const r of c.redirs) if (r.op === ">&" && !/^(\d+|-)$/.test(r.target) && !isSafeTarget(r.target, ctx.cwd)) return `redirect to ${r.target}`;
    for (const s of c.subs) { const w = bashWrites(s, ctx.cwd); if (w) return w; }
    let ws = c.words.slice();
    while (ws.length && (/^[A-Za-z_]\w*=/.test(ws[0]) || SKIP_WORDS.has(ws[0]))) ws.shift();
    // wrappers: the command they run
    let viaXargs = false;
    for (let guard = 0; ws.length && WRAPPERS.has(base(ws[0])) && guard < 5; guard++) {
      const w = base(ws.shift());
      if (w === "xargs") viaXargs = true;
      if (w === "timeout") { while (ws.length && /^-/.test(ws[0])) ws.shift(); ws.shift(); }   // its duration
      while (ws.length && (/^-/.test(ws[0]) || (w === "env" && /^[A-Za-z_]\w*=/.test(ws[0])))) { const o = ws.shift(); if (w === "xargs" && /^-[IdLnPs]$/.test(o)) ws.shift(); }
    }
    if (!ws.length) return null;
    const name = base(ws[0]), args = ws.slice(1);
    if (name === "cd") { const d = args[0]; if (d && d.startsWith("/")) ctx.cwd = d; else if (d && ctx.cwd) ctx.cwd = ctx.cwd.replace(/\/$/, "") + "/" + d; return null; }
    const inTmp = (ps) => (ps.length > 0 || !viaXargs) && ps.every((p) => isSafeTarget(p, ctx.cwd));   // xargs: the files come from stdin
    switch (name) {
      case "sed": {
        if (!args.some((a) => /^-[a-zA-Z]*i/.test(a) || /^--in-place/.test(a))) return null;
        const ops = operands(args.filter((a, k) => !(k > 0 && /^-[ef]$/.test(args[k - 1])))); const files = args.some((a) => /^-[a-zA-Z]*[ef]$/.test(a) || /^--(expression|file)/.test(a)) ? ops : ops.slice(1);
        return inTmp(files) ? null : "sed -i";
      }
      case "perl": {
        if (args.some((a) => /^-[0-9aclnpsTtuwWX]*i/.test(a))) return inTmp(operands(args).slice(1)) ? null : "perl -i";   // -i in a cluster of argument-less switches
        break;
      }
      case "tee": { const files = operands(args); return files.length && !inTmp(files) ? "tee" : null; }
      case "patch": return args.includes("--dry-run") ? null : "patch";
      case "cp": case "mv": case "install": case "ln": case "rsync": {
        const t = args.findIndex((a) => a === "-t" || /^--target-directory/.test(a));
        const dest = t >= 0 ? (args[t].includes("=") ? args[t].split("=")[1] : args[t + 1]) : operands(args).slice(-1)[0];
        if (name === "mv" && operands(args).some((p) => !isSafeTarget(p, ctx.cwd))) return "mv";   // a project file moved away is a change too
        return operands(args).length >= (t >= 0 ? 1 : 2) && !isSafeTarget(dest, ctx.cwd) ? name : null;
      }
      case "rm": case "touch": case "truncate": case "rmdir": case "unlink": case "shred": { const files = operands(args); return (files.length || viaXargs) && !inTmp(files) ? name : null; }
      case "dd": { const of = args.find((a) => a.startsWith("of=")); return of && !isSafeTarget(of.slice(3), ctx.cwd) ? "dd of=" : null; }
      case "find": {
        if (args.includes("-delete")) return "find -delete";
        const e = args.findIndex((a) => a === "-exec" || a === "-execdir" || a === "-ok");
        if (e >= 0) { const rest = args.slice(e + 1); const stop = rest.findIndex((a) => a === ";" || a === "+" || a === "\\;"); return simpleWrites({ words: stop >= 0 ? rest.slice(0, stop) : rest, redirs: [], subs: [], heredocs: [], herestrings: [] }, ctx); }
        return null;
      }
      case "git": {
        let g = 0; while (g < args.length && /^-/.test(args[g])) g += /^-[Cc]$|^--(git-dir|work-tree|namespace)$/.test(args[g]) ? 2 : 1;   // git -C <dir> ...
        const sub = args[g], rest = args.slice(g + 1);
        if (["apply"].includes(sub)) return rest.some((a) => ["--check", "--stat", "--numstat", "--summary"].includes(a)) ? null : "git apply";
        if (["am", "restore", "rm", "mv", "merge", "rebase", "cherry-pick", "revert", "pull"].includes(sub)) return `git ${sub}`;
        if (sub === "checkout") return rest.includes("--") || operands(rest).length > 0 && !rest.some((a) => /^-[bB]$|^--orphan/.test(a)) ? "git checkout" : null;
        if (sub === "switch") return "git switch";
        if (sub === "reset") return rest.includes("--hard") ? "git reset --hard" : null;
        if (sub === "clean") return rest.some((a) => /^-[a-zA-Z]*f/.test(a)) ? "git clean" : null;
        if (sub === "stash") { const s2 = operands(rest)[0]; return !s2 || ["push", "pop", "apply", "save"].includes(s2) ? "git stash" : null; }
        return null;
      }
      case "bash": case "sh": case "zsh": case "dash": {
        const k = args.indexOf("-c"); if (k >= 0 && args[k + 1]) return bashWrites(args[k + 1], ctx.cwd);
        if (!operands(args).length) for (const h of [...c.heredocs, ...c.herestrings]) { const w = bashWrites(h, ctx.cwd); if (w) return w; }
        return null;
      }
      case "npx": case "pnpm": case "yarn": case "bunx": {
        const tool = base(operands(args)[0] || "");
        if (["prettier", "biome"].includes(tool) && args.some((a) => /^--write$|^-w$|^--apply|^format$/.test(a))) return `${tool} --write`;
        if (["eslint"].includes(tool) && args.includes("--fix")) return "eslint --fix";
        return null;
      }
      case "prettier": return args.some((a) => a === "--write" || a === "-w") ? "prettier --write" : null;
      case "eslint": return args.includes("--fix") ? "eslint --fix" : null;
    }
    if (name === "eval") return bashWrites(args.join(" "), ctx.cwd);
    const lang = INTERP.test(name) ? langOf(name) : null;
    if (lang) {
      // the script: -c (python), -e / --eval / -p (node), -e / -E and clusters ending in e (perl, ruby), -r (php), deno eval; else, with no
      // script file (none, or "-"), the heredoc / here-string on stdin. A script file (python3 fix.py) is not read: not counted.
      const SCRIPT = { py: ["-c"], js: ["-e", "--eval", "-p", "--print"], pl: ["-e", "-E"], rb: ["-e"], php: ["-r"] }[lang];
      const scripts = [], pos = [];
      for (let k = 0; k < args.length; k++) {
        const a = args[k];
        if (SCRIPT.includes(a) || ((lang === "pl" || lang === "rb") && /^-[a-zA-Z0-9]*[eE]$/.test(a))) { if (args[k + 1] != null) scripts.push(args[++k]); continue; }
        if (lang === "py" && a === "-m") { pos.push(a); break; }
        if (a !== "-" && a.startsWith("-")) continue;
        pos.push(a);
      }
      if (name === "deno" && pos[0] === "eval" && pos[1] != null) scripts.push(pos[1]);
      else if (!scripts.length && (!pos.length || pos[0] === "-")) scripts.push(...c.heredocs, ...c.herestrings);
      // run from a /tmp directory with no absolute path outside /tmp in it: its writes are scratch files
      const scratch = (s) => TMP.test(ctx.cwd || "") && !/['"]\/(?!tmp\/|var\/tmp\/|dev\/)/.test(s);
      if (scripts.some((s) => scriptWrites(lang, s) && !scratch(s))) return `${name} script writes`;
    }
    return null;
  }

  // the command (and, through ctx.cwd, the directory it starts in: the bash tool's workdir)
  function bashWrites(command, cwd = "") {
    const ctx = { cwd: cwd || "" };
    let cmds;
    try { cmds = lex(String(command || "")); } catch { return null; }
    for (const c of cmds) { const w = simpleWrites(c, ctx); if (w) return w; }
    return null;
  }
  return bashWrites;
})();
function bashWrites(command, cwd = "") { return BASH_WRITES(command, cwd); }

// 0.4.4b (edge_check; Kyle 12-08: "That edge cases line actually is really promising result. We should have that enabled as a 4.4b, with a
// command to optionally turn it off."): after everything 0.4.4 does for a request -- a task list's closing message, a one-task request's
// final answer and its open-items follow-up -- the idle 0.4.4 leaves alone gets ONE more follow-up, the line below (word for word the
// closing-lines pilot's), when the request changed a file: an edit / write / patch tool that ran, or a bash command that writes a file
// (bashWrites). Once per request (a new request starts its own record); nothing follows it for that request. A request that changed
// nothing never gets it; where no follow-up is sent (plan first / interactive, a sub-agent) neither is this.
const EDGE_CHECK = "Are there any edge cases you might have missed in this implementation? Check them and fix any you find. If you find nothing, leave the code as it is and say so.";
const edgeOn = (state) => featureOn(state, "edge_check");
const improveOn = (state) => featureOn(state, "improve_check");          // 0.4.4c
const collectedCloseOn = (state) => featureOn(state, "collected_close"); // 0.4.5
const closingOn = (state) => edgeOn(state) || improveOn(state);         // 0.4.4c: the request's closing record serves both turns
/** Does this tool call change a file (a file tool, or a bash command that writes one)? */
function changesFiles(tool, args) {
  if (WRITE_TOOLS.includes(tool)) return true;
  if (tool !== "bash") return false;
  const a = args || {};
  return !!BASH_WRITES(String(a.command || ""), String(a.workdir || ""));
}
/** A new request (a new implicit task): its own edge-check record. -> true when the state changed. */
function edgeNewRequest(state) {
  if (!closingOn(state)) return false;
  state.edge = { wrote: false, sent: false };
  return true;
}
/** A tool call that ran and changed a file, in the current request. -> true when the state changed. */
function edgeNoteWrite(state) {
  if (!closingOn(state)) return false;
  const e = state.edge || (state.edge = { wrote: false, sent: false });
  if (e.wrote) return false;
  e.wrote = true;
  return true;
}
/** The edge check's own record says this request is done with follow-ups (the edge check went out). */
function edgeSent(state) { return edgeOn(state) && !!(state.edge && state.edge.sent); }
/** 0.4.4c: a closing turn (the edge check or the improvements line) went out for this request. */
function closingStarted(state) { return closingOn(state) && !!(state.edge && (state.edge.sent || state.edge.improved)); }

// 0.4.4c (improve_check; Kyle 12-08 evening: make the closing-lines pilot's "easy improvements" line standard): after the edge check (or,
// with the edge check off, where it would have gone), ONE more closing follow-up when the request changed a file. The model is asked to
// PROPOSE, not to change anything; nothing follows it for that request (a proposal is the user's to take up).
const IMPROVE_CHECK = "Did you see any obvious candidates for easy improvements to the code you had your hands in? If so, propose them to the user as optional follow-up tasks.";
/** The improvements follow-up: the request changed a file, the edge check (when on) already went out, it was not sent for this request,
 *  no filed task is open; the follow-up cap only when it is the first closing turn (the two are bounded per request). */
function improveCheckFollowup(state, opts = DEFAULTS) {
  opts = { ...DEFAULTS, ...opts };
  if (!improveOn(state) || !state.tasks.length) return null;
  const e = state.edge;
  if (!e || !e.wrote || e.improved) return null;
  if (edgeOn(state) && !e.sent) return null;                           // the edge check first
  const cur = currentTask(state);
  if (cur && !cur.implicit) return null;
  if (!e.sent && capReached(state, opts)) return null;
  e.improved = true; state.prompts += 1;
  return { kind: "improve-check", text: IMPROVE_CHECK };
}
/** The edge-check follow-up, when 0.4.4 decided nothing at this idle: the request changed a file, is not still a list with an open
 *  task, the follow-up cap is not reached, and it was not sent for this request. Counts as a follow-up. */
function edgeCheckFollowup(state, opts = DEFAULTS) {
  opts = { ...DEFAULTS, ...opts };
  if (!edgeOn(state) || !state.tasks.length) return null;
  const e = state.edge;
  if (!e || !e.wrote || e.sent) return null;
  const cur = currentTask(state);
  if (cur && !cur.implicit) return null;                               // a filed task still open: 0.4.4's own rules hold it
  if (capReached(state, opts)) return null;
  e.sent = true; state.prompts += 1;
  return { kind: "edge-check", text: EDGE_CHECK };
}
// 0.4.5 (collected_close): collect the closing summary and the suggested improvements into one final response
// headed "## Summary" and "## Suggested improvements" (without adding edge-check findings).
const HAS_BOTH_COLLECTED_HEADS = /(?:^|\n)\s*(?:#{1,6}\s*)?Summary:?\s*(?:\n|$)[\s\S]*?(?:^|\n)\s*(?:#{1,6}\s*)?Suggested improvements:?\s*(?:\n|$)/i;
function stripLeadingHeading(text, word) {
  const rx = new RegExp(`^\\s*(?:#{1,6}\\s*)?${word.replace(/[.*+?^${}()|[\\]\\\\]/g, "\\$&")}:?\\s*(?:\\n+|$)`, "i");
  return String(text || "").trim().replace(rx, "").trim();
}
function collectedSummaryFromTasks(state) {
  if (!state || !Array.isArray(state.tasks) || !state.tasks.length) return "Done.";
  return state.tasks.map((t) => {
    const body = String(t.report || t.summary || t.reason || STATUS_LABEL[t.status] || "done").trim();
    return `- ${t.id}. ${t.title}: ${body}`;
  }).join("\n");
}
function formatCollectedOutput(summaryText, improvementsText) {
  const impRaw = String(improvementsText || "").trim();
  if (HAS_BOTH_COLLECTED_HEADS.test(impRaw)) return impRaw;
  const sum = stripLeadingHeading(summaryText, "Summary") || "Done.";
  const imp = stripLeadingHeading(impRaw, "Suggested improvements") || "None.";
  return `${COLLECTED_SUMMARY_HEAD}\n${sum}\n\n${COLLECTED_IMPROVE_HEAD}\n${imp}`;
}
function noteClosingSummary(state, text) {
  if (!collectedCloseOn(state) || !state.edge || state.edge.sent || state.edge.improved || state.edge.summary) return false;
  const clean = String(text || "").trim();
  if (!clean) return false;
  state.edge.summary = clean;
  return true;
}
function collectOnImprove(state, improvementsText) {
  if (!collectedCloseOn(state) || !state.edge || !state.edge.improved || state.edge.collected) return null;
  state.edge.collected = true;
  const summary = state.edge.summary || collectedSummaryFromTasks(state);
  return { text: formatCollectedOutput(summary, improvementsText) };
}
const WRITE_TOOLS = Object.freeze(["edit", "write", "multiedit", "patch", "apply_patch"]);
const WRITE_REFUSED = "Not run: before your first change, write a short step list for this task with todowrite.";
// 0.4.4-cb4 (investigate_first; Kyle 12-03: "research the issue (if it's a bug, work out the underlying cause), and when you have a firm
// grasp of it, write a todolist. You can do reads but not writes until you have submitted your todolist."): the protocol said up front --
// after start_single_task's reply, and in place of STEPS_TASK in each filed task's context -- and a refusal that says nothing was changed
// (Inkling B3 read a refused bash write as done: "I already did the edits via bash before the reminder"). Wording only: the gate is cb3.1's.
const INVESTIGATE_SINGLE = "First investigate: read the code and, for a bug, work out the underlying cause, not just the symptom. When you understand it, write a short step list with todowrite. Reading and running commands is fine before that; file changes are refused until the list exists.";
const STEPS_INVESTIGATE = "First investigate this task: read the code and, for a bug, work out the underlying cause, not just the symptom. When you understand it, write a short step list for this task with todowrite. Reading and running commands is fine before that; file changes are refused until the list exists.";
const WRITE_REFUSED_INVESTIGATE = "Not run, nothing was changed: first finish investigating (for a bug, its underlying cause), then write a short step list for this task with todowrite. File changes are accepted after that.";
const investigateOn = (state) => featureOn(state, "investigate_first") && writeGateOn(state);
const writeGateOn = (state) => featureOn(state, "todo_before_write") && stepsOn(state);
const hasOpenStep = (todos) => (Array.isArray(todos) ? todos : []).some(openStep);
function writeGateOf(task) {
  if (!task.write_gate || typeof task.write_gate !== "object") task.write_gate = { listed: false, outcome: null, strikes: 0, refused: 0, refused_tools: [], strike_step: null };
  return task.write_gate;
}
// a todowrite call that will run: a list with an open item opens the gate for the current task -> whether this marked it
function noteTodoWrite(state, todos) {
  if (!writeGateOn(state)) return false;
  const cur = currentTask(state);
  if (!cur || !hasOpenStep(todos)) return false;
  const g = writeGateOf(cur);
  if (g.listed) return false;
  g.listed = true;
  return true;
}
// -> null (the call runs) | {pass, event} (it runs; log the event) | {block, event} (refused). 0.4.4-cb3.1: a bash call that changes a
// file (bashWrites, its args' command and workdir) is a write too; the events then carry `bash` (why)
function writeGate(state, tool, { step, args } = {}) {
  const name = String(tool);
  if (!writeGateOn(state) || choicePending(state) || gated(state)) return null;
  const viaBash = name === "bash" && featureOn(state, "bash_write_gate") && args && typeof args === "object" ? bashWrites(args.command, typeof args.workdir === "string" ? args.workdir : "") : null;
  if (!WRITE_TOOLS.includes(name) && !viaBash) return null;
  const why = viaBash ? { bash: viaBash } : {};
  const cur = currentTask(state);
  if (!cur) return null;
  const g = writeGateOf(cur);
  if (g.outcome) return null;
  if (g.listed || hasOpenStep(cur.steps)) {
    Object.assign(g, { listed: true, outcome: "written" });
    return { pass: true, event: { event: "todo-first", gate: "write", outcome: "written", task: cur.id, refused: g.refused, tool: name, ...why } };
  }
  const counted = strike(g, "strikes", "strike_step", step);
  if (counted && g.strikes >= CHOICE_LIMIT) {
    g.outcome = "skipped";
    return { pass: true, event: { event: "todo-first", gate: "write", outcome: "skipped", task: cur.id, refused: g.refused, tool: name, ...why } };
  }
  g.refused += 1;
  if (g.refused_tools.length < 20) g.refused_tools.push(name);
  return { block: investigateOn(state) ? WRITE_REFUSED_INVESTIGATE : WRITE_REFUSED, event: { event: "todo-refused", gate: "write", tool: name, task: cur.id, n: g.refused, ...why, ...(counted ? {} : { same_step: true }) } };
}

// the end check replaces the v4 step-list follow-up on a one-task request (null when it does not apply)
function oneTaskFollowup(state, cur, opts) {
  const r = todoEndFollowup(state, cur, opts);
  if (r === null) return decideSteps(state, cur, opts);
  return r.none ? null : r;
}

// single_check: decided once per request, at the first normal stop (not a cap) of a request worked as one task: chosen as one, gone on as one
// after refusals, or a later request after a filed list. Not where a list was started, and not where nothing was called at all
// (the re-prompt's no_choice: that stop was a reply, not work). Never decided again, delivered or not.
function singleCheckFollowup(state, cur, opts) {
  if (!featureOn(state, "single_check") || cur.single_check || !closesOneTask(state) || choicePending(state)) return null;
  if (state.started && !hasFiled(state)) return null;
  const c = choiceOf(state);
  if (c && (c.via === "reprompt" || (c.choice !== "single" && c.choice !== "no_choice"))) return null;
  if (CAPPED.includes(opts.finish) || capReached(state, opts)) return null;
  cur.single_check = { at: Date.now() }; state.prompts += 1;
  return { kind: "single-check", task: cur.id, text: SINGLE_CHECK };
}

// a stop before the choice: ONE re-prompt for the request; at a later stop still without a choice it proceeds as one task
function choiceFollowup(state, cur, opts) {
  if (!choicePending(state)) return null;
  const c = choiceOf(state, true);
  if (c.reprompted) { Object.assign(c, { choice: "no_choice", tool: null, via: "reprompt", at: Date.now() }); return null; }
  if (capReached(state, opts)) return null;
  c.reprompted = true; state.prompts += 1;
  return { kind: "choice", task: cur.id, text: directOn(state) ? CHOICE_FIRST_45 : CHOICE_FIRST };
}

// `note`: an optional short summary of what changed. focus mode: no summary; `handoff`, what the remaining tasks need
// from this one, is its one prose field.
// v4.2.2 (final_report): `report`, what the user reads about the task at the end, kept apart from the handoff.
function finishTask(state, id, note, opts = DEFAULTS, handoff = undefined, report = undefined) {
  if (!state.tasks.length) return err("no tasks are filed in this session");
  const t = taskById(state, id);
  if (!t) return err(`there is no task ${JSON.stringify(id)}; tasks are numbered 1 to ${state.tasks.length}`);
  if (t.status !== "open") return err(`task ${t.id} is already closed (${STATUS_LABEL[t.status]})`);
  if (focuses(state)) t.handoff = clipHandoff(handoff);
  else t.summary = clip(note, LIMITS.summary) || null;
  if (reportOn(state)) t.report = clipReport(report);
  t.status = "done"; t.closed_by = "model";
  const event = { event: "finished", id: t.id, ...closeSizes(state, t) };
  if (t.implicit && !currentTask(state)) return { output: `Task ${t.id} marked done.`, event };   // v4: no closing request for the request itself
  const next = nextAfterClose(state, opts), also = closingOpened(state);
  return { output: `Task ${t.id} marked done.\n\n${next}`, event, ...(also.length ? { also } : {}) };
}
// v4.2.2: the sizes of what a closed task handed off and reported (the finished / gave-up events)
function closeSizes(state, t) {
  return reportOn(state) ? { handoff_chars: (t.handoff || "").length, report_chars: (t.report || "").length } : {};
}

function giveUpTask(state, id, reason, opts = DEFAULTS, handoff = undefined, report = undefined) {
  if (!state.tasks.length) return err("no tasks are filed in this session");
  const t = taskById(state, id);
  if (!t) return err(`there is no task ${JSON.stringify(id)}; tasks are numbered 1 to ${state.tasks.length}`);
  if (t.status !== "open") return err(`task ${t.id} is already closed (${STATUS_LABEL[t.status]})`);
  const r = clip(reason, LIMITS.summary);
  if (!r) return err("give the reason the task cannot be done");
  t.status = "given_up"; t.reason = r; t.closed_by = "model";
  if (focuses(state)) t.handoff = clipHandoff(handoff);
  if (reportOn(state)) t.report = clipReport(report);
  const event = { event: "gave-up", id: t.id, ...closeSizes(state, t) };
  if (t.implicit && !currentTask(state)) return { output: `Task ${t.id} marked as given up.`, event };
  const next = nextAfterClose(state, opts), also = closingOpened(state);
  return { output: `Task ${t.id} marked as given up.\n\n${next}`, event, ...(also.length ? { also } : {}) };
}

function listTasks(state) {
  if (!state.tasks.length) return { output: "No tasks are filed in this session.", event: { event: "listed", n: 0 } };
  const cur = currentTask(state);
  const out = ["Tasks:", ...listLines(state)];
  if (cur) out.push("", taskText(state, cur, "Current: task"));
  return { output: out.join("\n"), event: { event: "listed", n: state.tasks.length } };
}

// ---------------------------------------------------------------------------------------------------------------
// the follow-up decision at idle. Returns {kind, text, task?} or null, and mutates the counters. The caller only
// asks when the session went idle normally (not after an error or an abort).

function capReached(state, opts) {
  if (state.prompts >= opts.maxPrompts) {
    if (!state.stopped) state.stopped = `follow-up cap reached (${opts.maxPrompts})`;
    return true;
  }
  return false;
}

function decideTasks(state, opts = DEFAULTS) {
  opts = { ...DEFAULTS, ...opts };
  if (!state.tasks.length) return null;                               // nothing filed: single-problem behaviour
  const c0 = currentTask(state);
  if (c0 && c0.implicit) return choiceFollowup(state, c0, opts) || oneTaskFollowup(state, c0, opts) || singleCheckFollowup(state, c0, opts);   // v4: the request itself: only its step list (v4.3-1: first the start choice)
  const two = closing2(state, opts);                                   // 0.4.4-c2: step 1 was answered
  if (two) return two;
  if (state.closing && state.closing.wait) return null;                // ... but not by a normal stop
  if (state.final_pass === "prompt" && !currentTask(state)) return null;   // closing request already sent
  if (capReached(state, opts)) return null;
  let cur = currentTask(state);
  if (cur && cur.nudges < opts.maxNudgesPerTask) {
    cur.nudges += 1; state.prompts += 1;
    const noted = cur.notes.map((n) => `- ${n.text}`).join("\n");
    const text = `Task ${cur.id} of ${state.tasks.length} (${cur.title}) is still open.\n\n${cur.details}` +
      (cur.notes.length ? (doneNotesOn(state) ? `\n\n${statusLine(cur)}\n${NOTES_LABEL}\n${noted}` : `\n\nNotes recorded for this task:\n${noted}`) : "") +
      `\n\n${focuses(state) ? continueFocus(state) : CONTINUE}`;
    return { kind: "nudge", task: cur.id, n: cur.nudges, text };
  }
  let setAside = null;
  if (cur) {                                                           // nudges used up: set it aside, move on
    cur.status = "unfinished"; cur.closed_by = "driver"; setAside = cur;
    cur = currentTask(state);
  }
  if (cur) {
    state.prompts += 1;
    const head = `Task ${setAside.id} of ${state.tasks.length} (${setAside.title}) is set aside as unfinished.`;
    const text = `${head}\n\n${taskText(state, cur, "Next: task")}\n\nWork on this task now. ${workRules(state)}`;
    return { kind: "next", task: cur.id, from: setAside.id, text };
  }
  if (closesOneTask(state)) return null;                               // 0.4.4-c1: nothing to close
  if (state.final_pass == null && opts.finalPass) {                     // all closed: one closing request
    state.prompts += 1; state.final_pass = "prompt";
    const two1 = twoStepOn(state, opts);
    if (two1) state.closing = { step: 1, via: "followup", at: Date.now(), delivered: false, shown: true, at2: null };
    const head = setAside ? `Task ${setAside.id} of ${state.tasks.length} (${setAside.title}) is set aside as unfinished.\n` : "";
    return { kind: two1 ? "closing-1" : "final", from: setAside ? setAside.id : undefined, text: head + (two1 ? closing1(state) : finalPassText(state)) };
  }
  if (setAside) { const s2 = closing2(state, opts); if (s2) return s2; }   // 0.4.4-c2: a task added during step 1, set aside
  return null;
}

// enforce mode: the model's own todo list (todowrite). Open = pending / in_progress.
function todoKey(t) { return String((t && (t.id || t.content)) || ""); }
const openTodo = (t) => !!t && (t.status === "pending" || t.status === "in_progress");
function openItemsText(open) {
  return ["Your todo list still has open items:", ...open.map((t) => `- [${t.status}] ${clip(t.content, 500)}`), "",
    "Continue working on them. If an item is already done or no longer needed, update the todo list to say so."].join("\n");
}

// v4: an implicit task (the request itself) is never nudged, set aside or given a closing request; when the model stops
// while the task's step list has open items, ONE follow-up lists them (enforce mode's wording), once per task.
function decideSteps(state, cur, opts) {
  if (!stepsOn(state) || cur.step_followup) return null;
  const open = (cur.steps || []).filter(openTodo);
  if (!open.length) return null;
  if (capReached(state, opts)) return null;
  cur.step_followup = true; state.prompts += 1;
  return { kind: "steps", task: cur.id, items: open.length, text: openItemsText(open) };
}

function decideEnforce(state, opts = DEFAULTS) {
  opts = { ...DEFAULTS, ...opts };
  const open = (state.todos || []).filter(openTodo);
  if (!open.length) return null;
  const eligible = open.filter((t) => (state.todo_nudges[todoKey(t)] || 0) < opts.maxNudgesPerTask);
  if (!eligible.length) return null;
  if (capReached(state, opts)) return null;
  for (const t of eligible) state.todo_nudges[todoKey(t)] = (state.todo_nudges[todoKey(t)] || 0) + 1;
  state.prompts += 1;
  return { kind: "todo", n: state.prompts, items: eligible.length, text: openItemsText(open) };
}

function decide(state, opts) {
  return state.mode === "enforce" ? decideEnforce(state, opts) : decideTasks(state, opts);
}

// `opencode run "<text>"` sends a message argument that contains a space as "<text>" with each " escaped as \"
// (opencode 1.18.34), so a follow-up re-sent that way arrives wrapped. Undo that before comparing.
function unwrapRunQuoting(s) {
  s = String(s || "").trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) s = s.slice(1, -1).replace(/\\"/g, '"').trim();
  return s;
}

// A user message arrived: the pending follow-up was delivered (same text) or superseded (anything else).
function seeUserMessage(state, text) {
  if (!state.pending) return null;
  const want = String(state.pending.text || "").trim();
  const got = String(text || "").trim();
  const same = got === want || unwrapRunQuoting(got) === want;
  const p = state.pending; state.pending = null;
  if (same && p.kind === "closing-1" && state.closing) state.closing.delivered = true;   // 0.4.4-c2
  if (same && p.kind === "closing-2" && state.closing) state.closing.delivered2 = true;
  if (same) { state.delivered += 1; noteLastRequest(state, want, p.kind); return { event: "delivered", kind: p.kind, id: p.id }; }
  state.superseded += 1;
  return { event: "superseded", kind: p.kind, id: p.id };
}

function summary(state) {
  const by = (s) => state.tasks.filter((t) => t.status === s).length;
  return {
    mode: state.mode, tasks: state.tasks.length, done: by("done"), given_up: by("given_up"), unfinished: by("unfinished"), open: by("open"),
    prompts: state.prompts, delivered: state.delivered, final_pass: state.final_pass, pending: state.pending ? state.pending.kind : null,
    stopped: state.stopped,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// focus mode (0.3.0): a clean slate per task. Everything below is used only when state.mode is "focus".

const REQUEST_CUT = "\n[... the rest of the request is cut here]";
function clipRequest(text) {
  const s = unwrapRunQuoting(text);    // `opencode run "<request>"` stores the request quoted, inner quotes escaped
  if (!s) return null;
  return s.length > LIMITS.request ? s.slice(0, LIMITS.request) + REQUEST_CUT : s;
}

// The handoff has no length rule for the model (it is asked to keep it focused and terse); this is only a safety cap.
function clipHandoff(text) {
  return clip(text, LIMITS.handoff) || null;
}
// v4.2.2: the report has no length rule either; a safety cap
function clipReport(text) {
  return clip(text, LIMITS.report) || null;
}

const indent = (s) => String(s).replace(/\n/g, "\n   ");

const FILE_STATUS = { M: "modified", A: "added", D: "deleted", R: "renamed", C: "copied", T: "type changed", U: "unmerged", "?": "new, not yet added to git" };

// files: [{s, p}] from the adapter (git, compared with the start of the work), or null when unknown.
function filesLines(files) {
  if (!Array.isArray(files)) return [];
  if (!files.length) return ["Files changed so far: none."];
  const shown = files.slice(0, LIMITS.files);
  const out = ["Files changed so far (from git, compared with the start of the work):"];
  for (const f of shown) out.push(`- ${FILE_STATUS[f.s] || f.s}: ${f.p}`);
  if (files.length > shown.length) out.push(`- ... and ${files.length - shown.length} more`);
  return out;
}

function closedTaskLines(state, t, cur) {
  const label = cur && t.id === cur.id ? "current" : STATUS_LABEL[t.status] || t.status;
  const out = [`${t.id}. [${label}] ${t.title}`];
  if (t.status === "open") return out;
  if (t.summary) out.push(`   Summary: ${indent(t.summary)}`);
  if (t.reason) out.push(`   Reason: ${indent(t.reason)}`);
  if (t.handoff) out.push(`   Handoff: ${indent(t.handoff)}`);
  else if (t.status === "unfinished" && t.notes.length) {   // set aside without a handoff: its notes stand in for one
    out.push(doneNotesOn(state) ? `   ${NOTES_LABEL}` : "   Notes:");
    for (const n of t.notes) out.push(`   - ${indent(n.text)}`);
  }
  return out;
}

// v4.2.1 (task_wording): a request filed as a single task is shown once: the request, verbatim, framed as that one task,
// and under the task's title a pointer to it instead of a second copy (the model's own copy can lose details). The same
// for a task whose text IS the request (add_task over a request already being worked). Its planner notes still show.
const REQUEST_ONE = "We received the request below. It is worked as a single task: task 1 in the list after it.";
const REQUEST_IS_TASK = "This task is the request above, in full.";
const singleList = (state) => wordingOn(state) && state.tasks.length === 1 && !state.tasks[0].implicit;
function isRequestTask(state, t) {
  if (!wordingOn(state) || !focuses(state) || !state.request || !t || t.implicit) return false;
  return singleList(state) || normWs(t.details) === normWs(state.request);
}
function requestLines(state) {
  if (!state.request) return ["We received a request and broke it down into the tasks below; we are working through them one at a time."];
  return [
    singleList(state) ? REQUEST_ONE : "We received the request below. It is here for reference: we broke it down into the tasks listed after it and are working through them one at a time, so the parts of it outside the current task are separate tasks.",
    "",
    "<request>",
    state.request,
    "</request>",
  ];
}

// v4.2.2 (final_report): once every task is closed, every task's report after the task list (a task with none is left out).
// Never while a task is current: the reports are for the end, not for the remaining tasks.
const REPORT_HEAD = "The reports the tasks wrote for the final summary, one per task, in order:";
function reportLines(state) {
  if (!reportOn(state) || currentTask(state)) return [];
  const with_ = state.tasks.filter((t) => t.report);
  if (!with_.length) return [];
  const out = [REPORT_HEAD];
  for (const t of with_) out.push(`${t.id}. ${t.title}`, `   ${indent(t.report)}`);
  return out;
}
// the reports shown now: {reports, chars}, or null when none is shown (a task is current, none written, the feature off)
function reportSizes(state) {
  if (!reportOn(state) || currentTask(state) || !state.tasks.some((t) => !t.implicit)) return null;
  const with_ = state.tasks.filter((t) => t.report);
  return with_.length ? { reports: with_.length, chars: with_.reduce((a, t) => a + t.report.length, 0) } : null;
}

// The task context: the request first (background), then the task list with what closed tasks handed off and the files
// changed so far, and the current task last, closest to the work.
function renderFocusBlock(state) {
  if (!state.tasks.length) return null;
  const cur = currentTask(state);
  const out = ["<task_context>", ...requestLines(state), ""];
  out.push(cur ? "The tasks, in order:" : "The tasks, all now closed:");
  for (const t of state.tasks) out.push(...closedTaskLines(state, t, cur));
  const files = filesLines(state.files);
  if (files.length) out.push("", ...files);
  const map = fileMapLines(state);
  if (map.length) out.push("", ...map);
  const reports = reportLines(state);                    // v4.2.2: only once every task is closed
  if (reports.length) out.push("", ...reports);
  if (cur && cur.implicit) {                   // v4: a request that arrived after the list: its own words, no task rules
    out.push("", taskText(state, cur, "The current task is task"));
    if (stepsOn(state) && !startGateOn(state)) out.push("", STEPS_REQUEST);   // v4.2: a single problem gets no step-list line
  } else if (cur) {
    out.push("", taskText(state, cur, "The current task is task", { firstLook: plannerNotesOn(state), body: isRequestTask(state, cur) ? REQUEST_IS_TASK : undefined }));
    if (!cur.notes.length) out.push("", doneNotesOn(state) ? `${statusLine(cur)}\n${NOTES_NONE}` : "Notes recorded for this task: none yet.");
    out.push("", workRulesFocus(state), ...(testRuleOn(state) ? [TEST_RULE] : []), toolsHelpFocus(state), ...(stepsOn(state) ? [investigateOn(state) ? STEPS_INVESTIGATE : STEPS_TASK] : []));   // 0.4.4-cb4
  }
  out.push("</task_context>");
  return out.join("\n");
}

function focusCompactionContext(state) {
  const cur = currentTask(state);
  const where = cur ? `the current task (task ${cur.id} of ${state.tasks.length}: ${cur.title})` : "the closing work after every task was closed";
  const lines = [
    `This session keeps a task list outside the conversation and works each task in its own conversation; the conversation to summarize covers only ${where}. The request, the task list and what the earlier tasks handed off are shown to the assistant again after this summary, so the summary does not need to repeat them. Keep in the summary what was found and changed in this conversation and what is left to do. The task list as it stands:`,
  ];
  for (const t of state.tasks) {
    let s = `${t.id}. [${cur && t.id === cur.id ? "current, open" : STATUS_LABEL[t.status]}] ${t.title}`;
    if (t.status === "given_up" && t.reason) s += ` (reason: ${clip(t.reason, 300)})`;
    if (t.handoff) s += ` (handoff: ${clip(t.handoff, 300)})`;
    lines.push(s);
    if (cur && t.id === cur.id && doneNotesOn(state) && t.notes.length) {   // v4.2: progress notes under the status
      lines.push(`   ${statusLine(t)}`, `   ${NOTES_LABEL}`);
      for (const n of t.notes) lines.push(`   - ${clip(n.text, 500)}`);
    } else if (cur && t.id === cur.id) for (const n of t.notes) lines.push(`   - note: ${clip(n.text, 500)}`);
  }
  return lines.join("\n");
}

// The summarizer's whole prompt, used instead of opencode's own when opencode would hand the summarizer a previous
// summary written before the current task began (it asks the summarizer to carry such a summary forward, which would
// bring the earlier tasks' conversation back into this task's view).
function summarizerPrompt(state) {
  return [
    "Summarize the conversation below so that another coding agent can continue the work.",
    "",
    focusCompactionContext(state),
    "",
    "Write the summary in these sections, keeping every section even when it is empty (write \"(none)\"):",
    "## Goal", "## Done so far", "## In progress", "## Next steps", "## Relevant files",
    "",
    "Use short bullets. Keep exact file paths, function names, commands, error messages and identifiers. Do not mention the summary itself.",
  ].join("\n");
}

// Whether the next compaction should use summarizerPrompt(): opencode's previous summary predates the boundary.
function priorSummaryBeforeBoundary(state) {
  return focuses(state) && !!state.boundary && state.compacted_at != null && state.compacted_at < state.boundary.at;
}

// The first message of a task's view after a boundary that a tool call made (the model closed a task itself).
function startText(state) {
  const cur = currentTask(state);
  if (cur) return `We are now on task ${cur.id} of ${state.tasks.length}: ${cur.title}. The request, the task list with what the earlier tasks handed off, the files changed so far and the full text of this task are in the task context above. Work on this task now.`;
  if (closesOneTask(state)) return CONTINUE_TASK;
  if (state.closing) {                                                  // 0.4.4-c2: step 1 opens the closing view, once
    if (state.closing.shown) return "All tasks are closed.";
    state.closing.shown = true;
    return closing1(state);
  }
  if (state.final_pass === "tool") return finalPassText(state);
  return "All tasks are closed.";
}

const CONTINUE_PLAIN = "Continue with the current task.";

// Call after anything that may have changed the current task (a tool, the idle decision). When it changed, the
// conversation the model sees starts afresh: state.boundary marks where. `by` = {at, message (the assistant message whose
// tool call closed the task, or null), files (the changed files now, or undefined to keep the last list), tool (true: the
// model closed it, so the view starts with startText(); false: the follow-up prompt the plugin decided is the start)}.
function markBoundary(state, prevTaskId, by) {
  if (!focuses(state) || !state.tasks.length) return null;
  if (implicitOn(state) && state.tasks.some((t) => t.id === prevTaskId && t.implicit)) return null;   // v4: the request's own conversation goes on
  const cur = currentTask(state);
  const now = cur ? cur.id : 0;
  if (now === prevTaskId) return null;
  if (fileMapOn(state) && prevTaskId && Array.isArray(by.files)) {   // what git shows changed since the last task start
    const was = new Set((state.files || []).map((f) => f.s + "\0" + f.p));
    for (const f of by.files) if (!was.has(f.s + "\0" + f.p)) noteFileFor(state, taskById(state, prevTaskId), "changed", String(f.p).split(" -> ").pop());
  }
  if (by.files !== undefined) state.files = by.files;
  const nextN = Math.max(state.boundary_seq || 0, state.boundary ? state.boundary.n : 0) + 1;
  state.boundary = {
    n: nextN, task: now, at: by.at, message: by.message || null,
    start_text: by.tool ? startText(state) : null,
  };
  if (state.batch) state.boundary_seq = nextN;
  return state.boundary;
}

// A compaction that opencode started right at a boundary (the step that closed the task still counted the old,
// full conversation) summarizes nothing of the new task: the summarizer is shown only the task's start. Its request,
// its summary and opencode's "Continue if you have next steps, or stop and ask ..." message are left out of the view, so
// the task starts as it would have without it. hollow_at (set when the summarizer's view was empty) bounds which one.
function withoutHollowCompaction(keep, b) {
  const created = (m) => (m && m.info && m.info.time && typeof m.info.time.created === "number" ? m.info.time.created : null);
  const isReq = (m) => m.info && m.info.role === "user" && (m.parts || []).some((p) => p && p.type === "compaction");
  const reqs = new Set(keep.filter((m) => isReq(m) && created(m) != null && created(m) >= b.at && created(m) <= b.hollow_at).map((m) => m.info.id));
  if (!reqs.size) return keep;
  let continueDropped = false;
  return keep.filter((m) => {
    const i = m.info || {};
    if (reqs.has(i.id)) return false;
    if (i.role === "assistant" && i.summary && reqs.has(i.parentID)) return false;
    const parts = m.parts || [];
    if (!continueDropped && i.role === "user" && parts.length && parts.every((p) => p && p.synthetic) && parts.some((p) => p && p.metadata && p.metadata.compaction_continue) && (created(m) == null || created(m) >= b.hollow_at)) {
      continueDropped = true;
      return false;
    }
    return true;
  });
}

// Called with the summarizer's view: when it holds nothing but the task's start, the compaction is hollow (see above).
function noteSummarizerView(state, view) {
  const b = state && state.boundary;
  if (!b || !focuses(state) || !Array.isArray(view)) return false;
  const real = view.filter((m) => !(m.info && m.info.id === `msg-task-start-${b.n}`));
  if (real.length || b.hollow_at) return false;
  b.hollow_at = Date.now();
  return true;
}

// 0.4.4-c2: step 2 is a turn of its own, so a compaction inside it drops its message while the closing view goes on opening
// with step 1 (already answered). Only then (step 2 delivered, its message gone from a compacted view) the view opens with step 2:
// the prompt changes nowhere but where the compaction rewrote it. Null: nothing to say.
function closingHead(state, keep) {
  const c = state.closing;
  if (!c || c.step !== 2 || !c.delivered2 || currentTask(state) || (state.boundary && state.boundary.task !== 0)) return null;
  const parts = (m) => (m && m.parts) || [];
  if (!keep.some((m) => parts(m).some((p) => p && p.type === "compaction"))) return null;
  const is2 = (t) => { const g = String(t || "").trim(); return g === CLOSING_2 || unwrapRunQuoting(g) === CLOSING_2; };
  if (keep.some((m) => m.info && m.info.role === "user" && parts(m).some((p) => p && p.type === "text" && is2(p.text)))) return null;
  return `${closing1(state).split("\n")[0]}\n${CLOSING_2}`;
}

// The model's view of the conversation: drops every message from before the boundary and opens with the task's start
// message. `msgs` is opencode's list (filterCompacted order: after a compaction, [compaction request, summary, kept tail,
// later messages], so position says nothing about time; creation time and the boundary message's id decide). Whole
// messages are dropped, so a tool call is never separated from its result. Returns null when nothing changes.
function viewMessages(state, msgs) {
  const b = state && state.boundary;
  if (!b || !focuses(state) || !Array.isArray(msgs)) return null;
  const before = (m) => {
    const i = m && m.info;
    if (!i) return false;
    if (b.message && i.id === b.message) return true;
    const c = i.time && i.time.created;
    return typeof c === "number" && c < b.at;
  };
  let keep = msgs.filter((m) => !before(m));
  if (b.hollow_at) keep = withoutHollowCompaction(keep, b);
  if (b.after_reset) {
    const firstUserIdx = keep.findIndex((m) => m.info && m.info.role === "user");
    if (firstUserIdx > 0) keep = keep.slice(firstUserIdx);
  }
  const first = keep[0];
  if (first && first.info && (first.info.id === `msg-task-start-${b.n}` || ((first.parts || [])[0] || {}).id === `${first.info.id}-task-start`)) return keep;   // already applied
  const firstIsUser = keep.length > 0 && keep[0].info && keep[0].info.role === "user";
  const text = closingHead(state, keep) || b.start_text || (firstIsUser || b.after_reset ? null : CONTINUE_PLAIN);
  if (text) {
    const ref = keep[0] || msgs[msgs.length - 1] || { info: {} };
    const sid = (ref.info && ref.info.sessionID) || state.session;
    if (firstIsUser) {
      const u = keep[0];
      keep[0] = { ...u, parts: [{ id: `${u.info.id}-task-start`, sessionID: sid, messageID: u.info.id, type: "text", text: text + "\n", synthetic: true }, ...u.parts] };
    } else {
      const lastUser = [...msgs].reverse().find((m) => m.info && m.info.role === "user");
      const id = `msg-task-start-${b.n}`;
      const info = { id, sessionID: sid, role: "user", time: { created: b.at } };
      if (lastUser && lastUser.info.agent) info.agent = lastUser.info.agent;
      if (lastUser && lastUser.info.model) info.model = lastUser.info.model;
      keep.unshift({ info, parts: [{ id: `${id}-text`, sessionID: sid, messageID: id, type: "text", text, synthetic: true }] });
    }
  }
  return keep;
}


// ---------------------------------------------------------------------------------------------------------------
// focus + file map (0.3.1): what each task read and changed, so a task that starts afresh knows where the earlier ones
// looked. Fed by the adapter (opencode's read / edit / write / patch tools) and by git at each boundary.

function noteFileFor(state, t, kind, p) {
  if (!t || !fileMapOn(state)) return false;
  const list = kind === "changed" ? (t.changed = t.changed || []) : (t.reads = t.reads || []);
  const v = clip(p, 300);
  if (!v || list.includes(v)) return !!v;
  if (list.length < LIMITS.filesPerTask) list.push(v);
  return true;
}

// kind "read" | "changed", path relative to the workspace; credited to the current task. -> whether it was recorded.
function noteFile(state, kind, p) {
  if (!fileMapOn(state)) return false;
  return noteFileFor(state, currentTask(state), kind, p);
}

// The closed tasks' files, in task order, deduplicated: "path: 1*, 3" (* = changed in that task). Only closed tasks,
// so the section is byte-stable while a task is worked.
function fileMapLines(state) {
  if (!fileMapOn(state)) return [];
  const seen = new Map();
  for (const t of state.tasks) {
    if (t.status === "open") continue;
    const changed = new Set(t.changed || []);
    for (const p of [...(t.reads || []), ...(t.changed || [])]) {
      let e = seen.get(p);
      if (!e) { e = []; seen.set(p, e); }
      const tag = `${t.id}${changed.has(p) ? "*" : ""}`;
      if (!e.some((x) => x.replace("*", "") === String(t.id))) e.push(tag);
    }
  }
  if (!seen.size) return [];
  const all = [...seen.entries()];
  const out = ["Files the earlier tasks looked at (task numbers; * = changed in that task):"];
  for (const [p, tags] of all.slice(0, LIMITS.mapFiles)) out.push(`- ${p}: ${tags.join(", ")}`);
  if (all.length > LIMITS.mapFiles) out.push(`- ... and ${all.length - LIMITS.mapFiles} more`);
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// focus + file map: the files a bash command reads (0.3.1). A heuristic over simple shapes -- cat, sed -n, head, tail,
// nl, less, more, wc, and the file arguments of grep / rg -- that never throws. -> [{cwd, file}] in order: `cwd` is the
// directory a `cd` earlier in the same command moved to (null: none), `file` the argument as written. The adapter
// resolves them and keeps existing files inside the workspace (so a directory given to grep drops out there).

const READERS = new Set(["cat", "sed", "head", "tail", "nl", "less", "more", "wc", "grep", "egrep", "fgrep", "rg"]);
const VALUE_OPTS = {
  head: ["-n", "-c", "--lines", "--bytes"],
  tail: ["-n", "-c", "--lines", "--bytes", "-s", "--sleep-interval", "--pid"],
  sed: ["-e", "-f", "--expression", "--file", "-l", "--line-length"],
  nl: ["-b", "-d", "-f", "-h", "-i", "-l", "-n", "-s", "-v", "-w"],
  grep: ["-e", "-f", "-A", "-B", "-C", "-m", "--regexp", "--file", "--max-count", "--context", "--after-context",
         "--before-context", "--include", "--exclude", "--exclude-dir", "--label", "-d", "-D", "--devices", "--directories"],
  rg: ["-e", "-f", "-g", "-t", "-T", "-A", "-B", "-C", "-m", "-M", "-j", "-r", "-d", "-E", "--regexp", "--file", "--glob",
       "--iglob", "--type", "--type-not", "--type-add", "--max-count", "--max-columns", "--threads", "--replace", "--max-depth",
       "--encoding", "--sort", "--sortr", "--pre", "--context", "--after-context", "--before-context", "--context-separator",
       "--path-separator", "--max-filesize"],
};
VALUE_OPTS.egrep = VALUE_OPTS.grep; VALUE_OPTS.fgrep = VALUE_OPTS.grep;

// words and operators of a command line; quotes removed. A word that came out of quotes is never an operator.
function shellTokens(src) {
  const out = []; let cur = null, i = 0;
  const flush = () => { if (cur !== null) { out.push({ t: "w", v: cur.v, q: cur.q }); cur = null; } };
  const word = () => (cur = cur || { v: "", q: false });
  while (i < src.length) {
    const ch = src[i];
    if (ch === "'") { word().q = true; const j = src.indexOf("'", i + 1); if (j < 0) { cur.v += src.slice(i + 1); i = src.length; } else { cur.v += src.slice(i + 1, j); i = j + 1; } continue; }
    if (ch === '"') {
      word().q = true; i++;
      while (i < src.length && src[i] !== '"') { if (src[i] === "\\" && i + 1 < src.length) { cur.v += src[i + 1]; i += 2; } else cur.v += src[i++]; }
      i++; continue;
    }
    if (ch === "\\") { word().v += src[i + 1] ?? ""; i += 2; continue; }
    if (ch === " " || ch === "\t") { flush(); i++; continue; }
    if (ch === "\n" || ch === ";" || ch === "(" || ch === ")") { flush(); out.push({ t: "op", v: ch === "\n" ? ";" : ch }); i++; continue; }
    if (ch === "&" || ch === "|") {
      if (ch === "&" && src[i + 1] === ">") { flush(); out.push({ t: "redir", v: "&>" }); i += src[i + 2] === ">" ? 3 : 2; continue; }
      flush(); const two = src[i + 1] === ch; out.push({ t: "op", v: two ? ch + ch : ch }); i += two ? 2 : 1; continue;
    }
    if (ch === ">" || ch === "<") {
      if (cur && /^\d+$/.test(cur.v) && !cur.q) cur = null; else flush();   // 2>... : the fd number is part of the redirect
      let op = ch; i++;
      while (i < src.length && (src[i] === ">" || src[i] === "<")) op += src[i++];
      if (src[i] === "&") { i++; while (i < src.length && /[\d-]/.test(src[i])) i++; continue; }   // 2>&1: no target
      if (src[i] === "-" && op === "<<") { op += "-"; i++; }
      out.push({ t: "redir", v: op }); continue;
    }
    word().v += ch; i++;
  }
  flush();
  return out;
}

// heredoc bodies are data, not commands: drop every line from a `<<WORD` line up to the WORD line
function dropHeredocs(src) {
  const lines = String(src).split("\n"), out = [];
  for (let i = 0; i < lines.length; i++) {
    out.push(lines[i]);
    const m = lines[i].match(/<<-?\s*(['"]?)([A-Za-z_][\w-]*)\1/);
    if (m && !/<<</.test(lines[i])) { const end = m[2]; while (i + 1 < lines.length && lines[i + 1].trim() !== end) i++; i++; }
  }
  return out.join("\n");
}

const PLAIN_PATH = (w) => !!w && !/[*?[\]{}$`~]/.test(w) && w !== "-" && w !== "/dev/null" && !w.startsWith("/dev/") && !w.startsWith("/proc/");

function readerFiles(cmd, words) {
  const valueOpts = VALUE_OPTS[cmd] || [];
  const files = [], positionals = [];
  let explicitPattern = false, inplace = false, endOpts = false;
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (!endOpts && w === "--") { endOpts = true; continue; }
    if (!endOpts && w.length > 1 && w.startsWith("-") && !/^-\d+$/.test(w) || (!endOpts && cmd === "head" && /^-\d+$/.test(w)) || (!endOpts && cmd === "tail" && /^[-+]\d+$/.test(w))) {
      const name = w.startsWith("--") ? w.split("=")[0] : w.slice(0, 2);
      if (cmd === "sed" && (name === "-i" || name === "--in-place" || /^-[a-zA-Z]*i/.test(w) && !w.startsWith("--"))) inplace = true;
      if (["-e", "-f", "--regexp", "--file", "--expression"].includes(name) && (cmd === "sed" || VALUE_OPTS.grep.includes(name) || cmd === "rg")) explicitPattern = true;
      if (valueOpts.includes(w)) i++;                              // the option's value is the next word (-A 90, -n 40, -g '*.js')
      continue;
    }
    if (!endOpts && cmd === "less" && w.startsWith("+")) continue;
    positionals.push(w);
  }
  if (cmd === "sed" && inplace) return [];
  const skip = (cmd === "sed" || cmd === "grep" || cmd === "egrep" || cmd === "fgrep" || cmd === "rg") && !explicitPattern ? 1 : 0;   // the script / pattern
  for (const w of positionals.slice(skip)) if (PLAIN_PATH(w)) files.push(w);
  return files;
}

function bashReadCandidates(command) {
  try {
    if (typeof command !== "string" || !command.trim()) return [];
    const toks = shellTokens(dropHeredocs(command));
    const out = [];
    let cwd = null, seg = [], skipNext = false;
    const end = () => {
      const words = seg; seg = [];
      let k = 0;
      while (k < words.length && (/^[A-Za-z_]\w*=/.test(words[k]) || ["sudo", "time", "command", "nice", "env", "exec"].includes(words[k]))) k++;
      const cmd = words[k] && words[k].split("/").pop();
      if (!cmd) return;
      if (cmd === "cd") { const d = words[k + 1]; if (d && PLAIN_PATH(d)) cwd = d.startsWith("/") || !cwd ? d : `${cwd}/${d}`; return; }
      if (!READERS.has(cmd)) return;
      for (const file of readerFiles(cmd, words.slice(k + 1))) { if (out.length < 50) out.push({ cwd, file }); }
    };
    for (const t of toks) {
      if (t.t === "op") { end(); skipNext = false; continue; }
      if (t.t === "redir") { skipNext = true; continue; }
      if (skipNext) { skipNext = false; continue; }           // a redirect's target is written or fed, not read as an argument
      seg.push(t.v);
    }
    end();
    return out;
  } catch { return []; }
}

// ---------------------------------------------------------------------------------------------------------------
// v4 (0.4.0): every session is a task list, a step list per task, and the compaction anchor scoped to the current task.

// opencode's own automatic turn after a summary (opencode 1.18.34), and what the anchor puts in its place
const STOP_ASK = "Continue if you have next steps, or stop and ask for clarification if you are unsure how to proceed.";
const CONTINUE_TASK = "Continue with the task.";
// 0.4.4c (continue_last; Kyle 12-08 evening: "if there are next steps, continue; if not, give a status summary update"): opencode's own
// continue turn never reaches the model. It reads, in its place, the LAST REQUEST quoted (the last user-side message: the user's words
// or a follow-up the driver delivered, the closing lines included) or, with a filed task open, that task -- and the way out when it is
// done. The closing-lines pilot's bug: a compaction inside the proposals turn plus "Continue if you have next steps" made the model
// implement its own proposals.
const CONTINUE_TAIL = "If it is already done, give a short status summary instead.";
const QUOTE_MAX = 500;
const continueOn = (state) => featureOn(state, "continue_last");
const CLOSING_KINDS = ["edge-check", "improve-check"];
/** A user-side message the model is to act on: kept as the last request (0.4.4c). -> true when the state changed. */
function noteLastRequest(state, text, kind = "user") {
  if (!state || !continueOn(state)) return false;
  const t = unwrapRunQuoting(text);
  if (!t) return false;
  state.last_request = { text: t, kind };
  return true;
}
function quoteClip(text) {
  const t = normWs(text);
  if (t.length <= QUOTE_MAX) return t;
  const cut = t.slice(0, QUOTE_MAX), sp = cut.lastIndexOf(" ");
  return (sp > QUOTE_MAX / 2 ? cut.slice(0, sp) : cut) + " [...]";
}
/** The line in place of opencode's continue turn. `state` may be null (nothing on file: a sub-agent). -> {text, kind} */
function continueLine(state) {
  const cur = state && Array.isArray(state.tasks) && state.tasks.length ? currentTask(state) : null;
  if (cur && !cur.implicit && cur.title) return { kind: "task", text: `Continue with: task ${cur.id}: ${normWs(cur.title).replace(/[.!?:;,]+$/, "")}. ${CONTINUE_TAIL}` };
  const lr = state && state.last_request && state.last_request.text ? state.last_request.text
    : cur && cur.details ? cur.details : state && state.request ? state.request : null;
  if (lr && normWs(lr)) return { kind: state && state.last_request ? state.last_request.kind : "request", text: `Continue with the last request: "${quoteClip(lr)}" ${CONTINUE_TAIL}` };
  return { kind: "none", text: `Continue with the last request. ${CONTINUE_TAIL}` };
}
// The line each continue turn got when the model first saw it, by message and part: kept, so a later request never rewrites a turn
// the model already read (its history, and the server's prompt cache of everything after it). The newest CONTINUE_KEEP are kept.
const CONTINUE_KEEP = 40;
/** The kept line for this continue turn, or the line of now, kept. `store`: the session state (continue_lines) or a plain object. */
function continueLineFor(store, state, key) {
  const k = String(key);
  if (store[k]) return { text: store[k], added: false };
  const text = continueLine(state).text;
  store[k] = text;
  const keys = Object.keys(store);
  for (const old of keys.slice(0, Math.max(0, keys.length - CONTINUE_KEEP))) delete store[old];
  return { text, added: true };
}
const isContinuePart = (p) => !!(p && p.type === "text" && typeof p.text === "string" &&
  (normWs(p.text).endsWith(STOP_ASK) || (p.synthetic && p.metadata && p.metadata.compaction_continue)));
/** Every opencode continue turn in the model's view (synthetic, or typed by an outside driver's compact-and-retry) reads `line`
 *  instead (new objects; opencode's own are not touched). `line`: a string, or (message, part) -> string (continueView keeps each
 *  turn's line as first shown). -> the number of parts replaced. */
function replaceContinue(msgs, line) {
  if (!Array.isArray(msgs)) return 0;
  let k = 0;
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i];
    if (!m || !m.info || m.info.role !== "user" || !(m.parts || []).some(isContinuePart)) continue;
    msgs[i] = { ...m, parts: m.parts.map((p) => {
      if (!isContinuePart(p)) return p;
      k += 1;
      const t = String(p.text), at = t.lastIndexOf(STOP_ASK), l = typeof line === "function" ? line(m, p) : line;
      return { ...p, text: at >= 0 && normWs(t.slice(at)) === STOP_ASK ? t.slice(0, at) + l : l };
    }) };
  }
  return k;
}
const REPEAT_MIN = 40;   // a message that contains the current task's text (at least this long) repeats it: a re-sent request
const normWs = (s) => String(s == null ? "" : s).replace(/\s+/g, " ").trim();

function implicitTitle(text) {
  const line = normWs((String(text).split("\n").find((l) => l.trim()) || ""));
  return line.length > 80 ? line.slice(0, 77) + "..." : line;
}

// A user message that is not the plugin's own follow-up (the adapter leaves out opencode's synthetic messages). It is
// a new task -- the user's words verbatim, appended to the list; an implicit current task closes ("next-request") -- unless
// it continues the current one: one of `continueTexts` (an outside driver's continue turns), opencode's own continue
// text, or a message that repeats the current task's text (a re-sent request). -> {event, ...} or null (v4 off, empty).
// v4.2 (interactive_answers): `interaction` is the session's interaction mode ("interactive" | "plan-first" | anything else
// = autonomous). Interactive (and plan-first during its planning phase): a message before any filed list is added to the
// request (the implicit task: it stays task 1, reopened if the model had closed it), and interactive only: a message while
// a filed task is current is a progress note on it. Autonomous: 0.4.1's handling exactly.
function seeRequest(state, raw, { continueTexts = [], interaction } = {}) {
  if (!implicitOn(state)) return null;
  const text = clipRequest(raw);
  if (!text) return null;
  const cur = currentTask(state);
  const n = normWs(unwrapRunQuoting(raw));    // the whole message (a re-sent request can be longer than the part kept)
  const im = interactiveOn(state) ? interaction : undefined;
  notePlanFirst(state, im);
  if (state.tasks.length) {
    const conts = [STOP_ASK, ...(Array.isArray(continueTexts) ? continueTexts : [])].map((c) => normWs(unwrapRunQuoting(c))).filter(Boolean);
    if (conts.includes(n)) return { event: "continued", task: cur ? cur.id : null, why: "continue text" };
    const own = (cur ? [cur.details, ...(cur.original != null ? [cur.original] : []), ...(cur.implicit ? [] : [state.request])] : [state.request])
      .map((o) => normWs(String(o || "").endsWith(REQUEST_CUT) ? String(o).slice(0, -REQUEST_CUT.length) : o)).filter(Boolean);   // a clipped request: the part kept
    if (own.some((o) => o === n || (o.length >= REPEAT_MIN && n.includes(o)))) return { event: "continued", task: cur ? cur.id : null, why: "repeats the current task" };
    const how = handling(state, im, { closing: true });
    if (how !== "autonomous") {
      const last = state.tasks[state.tasks.length - 1];
      const target = !hasFiled(state) ? (last.implicit ? last : null) : cur && cur.implicit ? cur : null;
      if (target) {                                    // (a) the answer joins the request
        const e = { event: "answer-added", task: target.id, chars: text.length };
        if (target.original == null) target.original = target.details;
        const joined = `${target.details}\n\n${ADDED_HEAD}\n${text}`;
        target.details = joined.length > LIMITS.request * 2 ? joined.slice(0, LIMITS.request * 2) + REQUEST_CUT : joined;
        if (target.status !== "open") { target.status = "open"; target.closed_by = null; e.reopened = true; }
        if (how === "plan" && endPlanPhase(state, "answer")) e.plan_phase_ended = "answer";
        return e;
      }
      if (how === "interactive" && cur) {              // (b) a message mid-task: a progress note on the current task
        if (cur.notes.length >= LIMITS.notesPerTask) cur.notes.shift();
        cur.notes.push({ text: clip(`${FROM_USER} ${text}`, LIMITS.details), by: "user" });
        return { event: "user-note", task: cur.id, chars: text.length };
      }
    }
  }
  if (cur && cur.implicit) { cur.status = "done"; cur.closed_by = "next-request"; }
  const archived = multiTurnResetOn(state) && hasFiled(state) && !currentTask(state) ? resetFinishedBatch(state) : 0;
  if (state.tasks.length >= LIMITS.tasks) return { event: "task-cap", task: cur ? cur.id : null };
  const t = newTask(state, state.tasks.length + 1, { title: implicitTitle(text) || "Request", details: text }, true);
  state.tasks.push(t);
  // v4.2.1 (file_first): a list started for the last request and never filed is not this request's: its gate (refusals,
  // "call file_tasks now") would apply to a request the model never said holds several tasks. This one gets its own gate.
  const unstarted = gated(state) ? (state.started = null, true) : false;
  return { event: "implicit-task", id: t.id, chars: text.length, ...(unstarted ? { unstarted: true } : {}), ...(archived ? { reset: archived } : {}) };
}

// v4.2 (interactive_answers): the interaction modes. The mode's owner (another plugin) publishes "plan-first" while the
// session's planning window is open and "autonomous" once it closes; while it reads "plan-first" the session is handled as
// in planning: a typed message joins the request, an idle gets no follow-up. The window this plugin saw open is recorded
// (plan_phase) with how it ended: "answer" (a typed message joined the request), "filed" (file_tasks / add_task),
// "changed" (a file change), "window-closed" (the owner switched the mode first). The owner may switch the mode on the
// very message that answers its question before this plugin sees that message, so a message that arrives while the
// recorded window is still open joins the request too (`closing`).
const PLAN_FIRST = "plan-first";
const ADDED_HEAD = "Added later:";
const FROM_USER = "From the user:";
function handling(state, interaction, { closing = false } = {}) {   // "interactive" | "plan" | "autonomous"
  if (!interactiveOn(state)) return "autonomous";
  if (interaction === "interactive") return "interactive";
  if (interaction === PLAN_FIRST) return "plan";
  return closing && planPhase(state) === "planning" ? "plan" : "autonomous";
}
// "planning" | "ended" for a session seen in plan-first mode, else null
function planPhase(state) {
  if (!interactiveOn(state) || !state.plan_phase) return null;
  return state.plan_phase.ended ? "ended" : "planning";
}
// a session seen in plan-first mode: its window is recorded as open (once)
function notePlanFirst(state, interaction) {
  if (!interactiveOn(state) || interaction !== PLAN_FIRST || state.plan_phase) return false;
  state.plan_phase = { ended: null };
  return true;
}
// records the end of the window this plugin saw open -> {why, at}, or null (none open)
function endPlanPhase(state, why, at = Date.now()) {
  if (planPhase(state) !== "planning") return null;
  state.plan_phase = { ended: { why, at } };
  return state.plan_phase.ended;
}
// the mode no longer reads "plan-first" but the recorded window is open: its owner closed it -> {why, at} or null
function syncPlanPhase(state, interaction, at = Date.now()) {
  if (interaction === PLAN_FIRST || planPhase(state) !== "planning") return null;
  return endPlanPhase(state, "window-closed", at);
}
// whether an idle gets no follow-up at all: interactive, or plan-first (the user is there to answer)
function quietIdle(state, interaction) {
  return handling(state, interaction) !== "autonomous";
}

// todo.updated: the session's todo list belongs to the task that is current when the model writes it. A task starts with
// none (null), so the items an earlier task left in opencode's list never count as this task's steps. -> whether kept.
function noteTodos(state, todos) {
  if (!stepsOn(state)) return false;
  const cur = currentTask(state);
  if (!cur) return false;
  cur.steps = (Array.isArray(todos) ? todos : []).slice(0, 100).map((t) => ({ content: clip(t && t.content, 500), status: String((t && t.status) || "") }));
  if (writeGateOn(state) && hasOpenStep(cur.steps)) writeGateOf(cur).listed = true;   // 0.4.4-cb3: the task's list opens its write gate
  return true;
}

const stepLines = (steps) => steps.map((t) => `- [${t.status}] ${t.content}`).join("\n");
// which words the anchor repeats: the session's first request, a later request, or a filed task
function anchorKind(cur) { return !cur.implicit ? "task" : cur.id === 1 ? "original" : "latest"; }
const ANCHOR = {
  original: { what: "the original request", whose: "the request's", single: "A request that asks for a single thing gets a one-line checklist.", tag: "original-request", todos: "- The session's todo list is below. Use it as evidence of progress; the checklist still follows the original request.", cover: "cover every task in the original request" },
  latest: { what: "the latest request", whose: "the request's", single: "A request that asks for a single thing gets a one-line checklist.", tag: "latest-request", todos: "- The todo list for this request is below. Use it as evidence of progress; the checklist still follows the latest request.", cover: "cover every task in the latest request" },
  task: { what: "the current task", whose: "the task's", single: "A task that asks for a single thing gets a one-line checklist.", tag: "current-task", todos: "- The todo list for this task is below. Use it as evidence of progress; the checklist still follows the current task.", cover: "cover every requirement of the current task" },
};

// The summarizer's checklist ask (the compaction anchor's "checklist" text, Kyle 10-30), scoped to the current task: its
// words verbatim and its step list. `before` = the first section of the summary template in use (opencode 1.18.34's
// "## Objective"; summarizerPrompt()'s "## Goal"). null when the anchor is off or no task is current.
function anchorAsk(state, before = "## Objective") {
  if (!anchorOn(state)) return null;
  const cur = currentTask(state);
  if (!cur) return null;
  const k = ANCHOR[anchorKind(cur)], steps = todoOn(state) ? cur.steps || [] : [];
  const out = [
    `Additional requirement for this summary, which takes precedence over the template above: start the summary with a section "## Task checklist", placed before "${before}"; every other section follows as the template says.`,
    `- One line for every distinct task, issue or requirement in ${k.what} below, in ${k.whose} order, using ${k.whose} own numbering when it has one. ${k.single}`,
    "- Begin each line with its status: [done], [in progress] or [not started]. Never leave an item out: an item with no recorded work is [not started], whether or not the conversation or an earlier summary mentions it.",
    "- For a [done] item, add one short piece of evidence on the same line (the change made, or the check that passed).",
  ];
  if (steps.length) out.push(k.todos);
  const words = isRequestTask(state, cur) ? state.request : cur.details;   // v4.2.1: a task that is the request: the request's words
  out.push("", `<${k.tag}>`, cur.implicit ? cur.details : `Task ${cur.id} of ${state.tasks.length}: ${cur.title}\n\n${words}`, `</${k.tag}>`);
  if (steps.length) out.push("", "<todo-list>", stepLines(steps), "</todo-list>");
  return out.join("\n");
}

// At each compaction: which task it was written for and that task's step list as it stood (shown under the summary).
function noteCompacting(state, at = Date.now()) {
  if (!anchorOn(state)) return null;
  const cur = currentTask(state);
  state.anchor = cur ? { task: cur.id, kind: anchorKind(cur), todos: (todoOn(state) ? cur.steps || [] : []).map((t) => ({ content: t.content, status: t.status })), at } : null;
  return state.anchor;
}

const isCompactionRequest = (m) => !!(m && m.info && m.info.role === "user" && (m.parts || []).some((p) => p && p.type === "compaction"));
const isSummary = (m) => !!(m && m.info && m.info.role === "assistant" && m.info.summary === true);
const typedText = (m) => (m.parts || []).filter((p) => p && p.type === "text" && !p.synthetic && p.text).map((p) => p.text).join("\n");

// The model's view after a summary (the compaction anchor's "reinsert", "checklist" and "no-stop-and-ask" parts, scoped
// to the current task), applied to opencode's list AFTER the clean slate: when the summary was written for the task that
// is still current, the compaction request starts with the task's words (an implicit task: the request, word for word; a
// filed task: none here -- the task context in the system prompt carries its text), the summary is followed by the
// step list it saw and the line asking to make the todo list match the checklist; opencode's automatic "Continue if you
// have next steps, or stop and ask ..." turn reads "Continue with the task." New objects for every message changed
// (opencode's own are not touched). -> {msgs, added, summary} or null when nothing changes.
function anchorView(state, msgs) {
  if (!anchorOn(state) || !Array.isArray(msgs)) return null;
  const cur = currentTask(state), a = state.anchor;
  const out = [...msgs];
  const added = {};
  let changed = false, summary = null;
  for (let i = 0; i + 1 < out.length; i++) {
    const u = out[i], s = out[i + 1];
    if (!isCompactionRequest(u) || !isSummary(s)) continue;
    i += 1;
    if (!a || !cur || a.task !== cur.id) continue;
    const sid = u.info.sessionID || state.session;
    const k = ANCHOR[anchorKind(cur)];
    added.reinsert = false;
    if (cur.implicit) {
      const replayed = out.slice(i + 1).some((m) => m.info && m.info.role === "user" && normWs(typedText(m)) === normWs(cur.details));
      if (replayed) added.replayed = true;
      else {
        const afterClosing = continueOn(state) && state.last_request && CLOSING_KINDS.includes(state.last_request.kind);   // 0.4.4c
        const head = afterClosing ? "The request this work was for, repeated word for word:"
          : anchorKind(cur) === "original" ? "My original request, repeated word for word from the start of this conversation:" : "My latest request, repeated word for word:";
        const part = { id: `${u.info.id}-request`, sessionID: sid, messageID: u.info.id, type: "text", synthetic: true, text: `${head}\n\n${cur.details}\n\n` };
        const ps = [...u.parts];
        let at = 0;
        while (at < ps.length && ps[at] && typeof ps[at].id === "string" && ps[at].id.endsWith("-task-start")) at++;   // after the clean slate's start text
        ps.splice(at, 0, part);
        out[i - 1] = { ...u, parts: ps };
        added.reinsert = true;
      }
    }
    const text = s.parts.filter((p) => p && p.type === "text").map((p) => p.text || "").join("\n");
    const checklist = /^\s*#+\s*Task checklist/im.test(text);
    const extra = [];
    if (a.todos && a.todos.length) {
      extra.push({ id: `${s.info.id}-todos`, sessionID: sid, messageID: s.info.id, type: "text", synthetic: true, text: `\n\nTodo list when this summary was written:\n${stepLines(a.todos)}` });
      added.todos = a.todos.length;
    }
    added.checklist = checklist;
    // v4.2 (start_gate): a single problem whose model keeps no todo list is not asked to build one after a summary
    if (todoOn(state) && !(startGateOn(state) && cur.implicit && !(a.todos && a.todos.length))) {   // todoOn: 0.4.4-c1
      extra.push({ id: `${s.info.id}-todoask`, sessionID: sid, messageID: s.info.id, type: "text", synthetic: true,
        text: `\n\nNext: use the todowrite tool to make the todo list ${checklist ? "match the task checklist above, one item per line" : k.cover}, each with its current status ` +
              `(completed, in_progress or pending). Then continue with the items that are not completed, keep the todo list up to date as you go, and check it before you finish.` });
      added.todo_ask = true;
    }
    const ps = [...s.parts];
    let at = ps.length;
    for (let j = ps.length - 1; j >= 0; j--) if (ps[j] && ps[j].type === "text") { at = j + 1; break; }
    ps.splice(at, 0, ...extra);
    out[i] = { ...s, parts: ps };
    summary = s.info.id;
    changed = true;
  }
  for (let i = 0; i < out.length && !continueOn(state); i++) {   // 0.4.4c: continue_last replaces it (replaceContinue)
    const m = out[i];
    if (!m || !m.info || m.info.role !== "user") continue;
    const j = (m.parts || []).findIndex((p) => p && p.type === "text" && p.synthetic && typeof p.text === "string" && p.text.endsWith(STOP_ASK));
    if (j < 0) continue;
    const ps = [...m.parts];
    ps[j] = { ...ps[j], text: ps[j].text.slice(0, -STOP_ASK.length) + CONTINUE_TASK };
    out[i] = { ...m, parts: ps };
    added.continue = true;
    changed = true;
  }
  return changed ? { msgs: out, added, summary } : null;
}
return { VERSION, PLAIN_TOOL_DESC_NOTE, DEFAULTS, LIMITS, newState, setFeatures, listStarted, drivesTasks, focuses, currentTask, openCount, normalizeTask, normalizePlannerNotes, normalizeTasks, PLANNER_NOTES_HEAD, NOTES_LABEL, NOTE_OPEN, NOTE_OPEN_REPORT, WORK_RULES_REPORT, CONTINUE_REPORT, PLANNING_BLOCK, STEPS_REQUEST, STEPS_TASK, PLANNING_BLOCK_FOCUS, PLANNING_BLOCK_V4, PRE_LIST_BLOCK, PRE_LIST_BLOCK_TASKS, START_LINES_TASKS, FILE_FIRST_ALLOWED, FILE_FIRST_LIMIT, FILING_HOW, FILE_FIRST_TEXT, START_AGAIN_TEXT, FILING_RETRY, MALFORMED_JSON, MALFORMED_FIELDS, CANCEL_TEXT, CANCEL_NOTE, NO_LIST_TEXT, isListCancelled, fileFirstGate, fileFirstFailed, viewKey, renderTaskBlock, systemBlock, compactionContext, FINAL_SUMMARY, SHORT_CLOSE, COLLECTED_SUMMARY_HEAD, COLLECTED_IMPROVE_HEAD, SHORT_CLOSE_COLLECTED_NOWRITE, CLOSING_2, fileTasks, addTask, taskNote, startTaskList, shortBash, TASK_TOOLS_HEAD, CHOICE_GATE, CHOICE_BLOCK, CHOICE_ONE_TASK, CHOICE_BLOCK_B, CHOICE_GATE_45, CHOICE_BLOCK_45, CHOICE_TOOLS, START_DIRECT, CHOICE_TOOLS_45, CHOICE_LIMIT, CHOICE_FIRST, CHOICE_REFUSED, CHOICE_FIRST_45, CHOICE_REFUSED_45, DIRECT_TEXT, DIRECT_AGAIN, DIRECT_REFUSED, NO_CHOICE_TEXT, TODO_GUIDE, SINGLE_TEXT, SINGLE_ACK, SINGLE_PLAN, SINGLE_CHECK, INERT_TEXT, NEXT_TEXT, inertReply, TODO_FIRST_REFUSED, TODO_SKIP_TEXT, TODO_CHECKS, todoCheckText, SINGLE_AGAIN, MULTI_AGAIN, choiceRecord, choicePending, choiceGate, startDirect, directGate, DIVIDER, dividerSegments, divideMessage, markUserMessage, listOpen, frameFor, startChoice, todoFirstGate, bashWrites, EDGE_CHECK, changesFiles, edgeNewRequest, edgeNoteWrite, edgeSent, closingStarted, IMPROVE_CHECK, improveCheckFollowup, edgeCheckFollowup, collectedSummaryFromTasks, formatCollectedOutput, noteClosingSummary, collectOnImprove, WRITE_TOOLS, WRITE_REFUSED, INVESTIGATE_SINGLE, STEPS_INVESTIGATE, WRITE_REFUSED_INVESTIGATE, noteTodoWrite, writeGate, finishTask, giveUpTask, listTasks, decideTasks, todoKey, decideEnforce, decide, seeUserMessage, summary, REQUEST_ONE, REQUEST_IS_TASK, REPORT_HEAD, reportSizes, renderFocusBlock, summarizerPrompt, priorSummaryBeforeBoundary, markBoundary, noteSummarizerView, viewMessages, noteFile, bashReadCandidates, STOP_ASK, CONTINUE_TASK, CONTINUE_TAIL, noteLastRequest, continueLine, continueLineFor, replaceContinue, seeRequest, planPhase, notePlanFirst, endPlanPhase, syncPlanPhase, quietIdle, noteTodos, anchorAsk, noteCompacting, anchorView };
})();

const TITLE_PROMPT = "You are a title generator";   // opencode's title agent; its requests get nothing from us

function resolveMode(options) {
  const raw = String(process.env.OPENCODE_TASK_DRIVER || (options && options.mode) || "focus").trim().toLowerCase();
  if (["off", "0", "false", "no", "none"].includes(raw)) return "off";
  return raw === "focus" || raw === "tasks" || raw === "enforce" ? raw : { invalid: raw };
}

// ---- focus mode: the files changed so far, from git (read-only commands, no index lock, bounded) ----
function git(dir, args) {
  return execFileSync("git", ["--no-optional-locks", "-c", "core.quotepath=off", ...args], {
    cwd: dir, encoding: "utf8", timeout: 5000, maxBuffer: 8 << 20, stdio: ["ignore", "pipe", "ignore"],
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
  });
}
// [{s, p}]: tracked changes against `base` (committed or not) and untracked files (directories collapsed)
function gitEntries(top, base) {
  const out = [];
  const z = git(top, ["diff", "--name-status", "-M", "-z", base]).split("\0");
  for (let i = 0; i < z.length - 1;) {
    const st = z[i++];
    if (!st) continue;
    const k = st[0];
    if (k === "R" || k === "C") { const from = z[i++], to = z[i++]; out.push({ s: k, p: `${from} -> ${to}` }); }
    else out.push({ s: k, p: z[i++] });
  }
  for (const p of git(top, ["ls-files", "-z", "--others", "--exclude-standard", "--directory", "--no-empty-directory"]).split("\0")) if (p) out.push({ s: "?", p });
  return out;
}
// {top, base, start[]}: the repository, its commit and the changed files when the work began; null outside git
function gitSnapshot(dir) {
  try {
    const top = git(dir, ["rev-parse", "--show-toplevel"]).trim();
    const base = git(top, ["rev-parse", "HEAD"]).trim();
    return { top, base, start: gitEntries(top, base) };
  } catch { return null; }
}
// the files changed since the snapshot: what is changed now and was not already changed (the same way) back then
function gitFiles(snap) {
  if (!snap) return null;
  try {
    const was = new Set(snap.start.map((e) => e.s + "\0" + e.p));
    return gitEntries(snap.top, snap.base).filter((e) => !was.has(e.s + "\0" + e.p));
  } catch { return null; }
}
// the text of a user message as the model saw it (text parts, attached file contents included); typed (v4.2,
// typedFirstMessage): only the parts the user typed (opencode's synthetic parts -- attached file contents, its own
// continue turn, a mode-switch note -- left out)
function userText(parts, typed = false) {
  return (parts || []).filter((x) => x && x.type === "text" && !x.ignored && x.text && !(typed && x.synthetic)).map((x) => x.text).join("\n").trim();
}

// v4.2: the interaction mode another plugin publishes per session (read at each decision, never cached)
const MODE_KEY = Symbol.for("opencode.interaction-mode");
const MODES = new Set(["interactive", "plan-first", "autonomous"]);
function interactionMode(sid) {
  try {
    const m = globalThis[MODE_KEY];
    const v = m && typeof m.get === "function" ? m.get(sid) : undefined;
    return MODES.has(v) ? v : "autonomous";
  } catch { return "autonomous"; }
}
// tools that change files (bash is checked through git)
const FILE_TOOLS = new Set(["edit", "write", "multiedit", "patch", "apply_patch"]);

// "prompt": the plugin sends follow-ups itself (TUI, `opencode serve`, `opencode run --attach` servers).
// "file":   it only records them in the state file (`pending`) for an outside driver to send, e.g. with
//           `opencode run --session <id> "<text>"`. `opencode run` exits a few milliseconds after the session first
//           goes idle, so a prompt sent from inside it is never answered and stays in the session unanswered.
// "auto":   "file" inside `opencode run`, else "prompt".
const SUBCOMMANDS = new Set(["run", "serve", "web", "acp", "attach", "tui", "mini", "export", "import", "debug", "mcp", "github", "pr", "session", "stats"]);
function resolveDelivery(options) {
  const raw = String((options && options.delivery) || "auto").trim().toLowerCase();
  if (raw === "prompt" || raw === "file") return raw;
  const sub = process.argv.slice(2).find((a) => SUBCOMMANDS.has(a));   // the first subcommand word, past global options
  return sub === "run" ? "file" : "prompt";
}

function defaultDir() {
  const base = process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share");
  return path.join(base, "opencode", "task-driver");
}

export const TaskDriver = async (input, options = {}) => {
  options = options || {};
  const dir = String(options.dir || defaultDir());
  const eventsFile = path.join(dir, ".events.jsonl");
  const log = (o) => {
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.appendFileSync(eventsFile, JSON.stringify({ t: Date.now(), ...o }) + "\n");
    } catch {}
  };
  const mode = resolveMode(options);
  if (mode === "off") { log({ event: "loaded", mode: "off", version: core.VERSION }); return {}; }
  if (typeof mode === "object") { log({ event: "error", error: `unknown mode ${JSON.stringify(mode.invalid)}; expected focus, tasks, enforce or off` }); return {}; }
  const delivery = resolveDelivery(options);
  const opts = {
    maxNudgesPerTask: Number.isInteger(options.maxNudgesPerTask) ? options.maxNudgesPerTask : core.DEFAULTS.maxNudgesPerTask,
    maxPrompts: Number.isInteger(options.maxPrompts) ? options.maxPrompts : core.DEFAULTS.maxPrompts,
    finalPass: options.finalPass === undefined ? core.DEFAULTS.finalPass : Boolean(options.finalPass),
  };
  const client = input && input.client;
  // focus-mode features (0.3.1, both on by default): fileMap (what each task read and changed, shown to the tasks after
  // it; the handoff asks for locations) and testRule (task tests only while working, the full suite once at the end).
  // Both off: focus is exactly 0.3.0's (no feature on the state, no tool hook, the 0.3.0 texts).
  // requirementsCheck (0.3.1, on by default): the closing request also asks to check the request's requirements.
  // v4 (0.4.0), each on by default; all four off = 0.3.2 exactly (test/v4-compat.test.js): implicitTasks (every session is
  // a task list: the request is task 1 when nothing is filed, a new user message a new task), compactionAnchor (the
  // checklist for the summarizer, the task's words + step list + todo-list line after a summary, "Continue with the
  // task."), stepLists (a step list per task in opencode's todo list; one follow-up for an implicit task's open steps),
  // requestWords (the filing texts ask for the request's own words). continueTexts: messages an outside driver sends to
  // continue the current task (never a new task). v4.1 (0.4.1), on by default; off = 0.4.0 exactly (test/v41-compat.test.js):
  // plannerNotes (file_tasks' items take an optional `notes`, what the model saw in the code, shown labelled as not
  // verified in that task's context only). v4.2 (0.4.2), each on by default; all six off = 0.4.1 exactly
  // (test/v42-compat.test.js): doneNotes (a note's result ends with the task's status; notes shown as progress notes under
  // it), notesAnyTask (a note can go on a later task), startGate (one short line before any list; start_task_list returns
  // the planning instructions), leanTools (short tool descriptions until the list is started), interactiveAnswers (the
  // interaction mode from the shared key; inert without it), typedFirstMessage (the first-message capture is typed text only).
  // v4.2.1 (0.4.2.1), each on by default; both off = 0.4.2 exactly (test/v421-compat.test.js): taskWording (the request's
  // items are tasks -- bugs, features, questions -- in the one line, start_task_list's instructions and the tool texts; no
  // planner-notes line in the instructions), fileFirst (other tool calls refused between start_task_list and filing; the
  // 3rd refusal cancels the started list: the request is worked in the no-list state, the start gate does not re-arm for it).
  // Build 0.4.2-1: the refusals say how to file; one strike per step; the 3rd failed filing (malformed / rejected file_tasks
  // or add_task) cancels too; add_task before a filed list is its first task; a single filed task shows the request once.
  // v4.2.2 (0.4.2-3), on by default; off = 0.4.2-2 exactly (test/v422-compat.test.js): finalReport (finish_task / give_up_task
  // take a `report` beside the handoff: what the user reads at the end, kept with the task and shown to no later task; once
  // every task is closed the task context shows every report and the closing request asks for the final summary from them).
  // v4.3-1 (0.4.3-1), on by default; off = 0.4.2-3 exactly (test/v431-compat.test.js): choiceGate (before any list the one
  // line is a forced start choice: start_multi_task = start_task_list's flow, start_single_task = the no-list flow; other
  // calls before the choice refused, one strike per step, the 3rd proceeds as one task; one re-prompt at a stop).
  // The single path (each on by default, inert without choiceGate): start_single_task's reply is the todo guidance (TODO_GUIDE);
  // singleTodoFirst (after it, every call but todowrite refused until the first todowrite; the 3rd strike goes on, todo_skipped);
  // singleTodoEndCheck (a stop with open todo items gets a follow-up naming them, at most 2 per session).
  // v4.3-2 (0.4.3-2), on by default; off = 0.4.3-1 exactly (test/v432-compat.test.js): choiceOneTask (the gate in the trial's
  // wording B: the gate line + "Several symptoms of one bug, the steps of one change, and investigating then fixing one problem
  // are each one task.").
  // 0.4.4-c1 (a candidate; not a released version), test/c1-*.test.js; at {todo: true, the other three false} focus is 0.4.3-2 exactly:
  // todo (OFF by default: no todo text or forced list on either path, todowrite not in the model's tool list; on = 0.4.3-2's todo
  // behaviour; docs/todo-mode.md), hideTools (the six task-list tools are in the model's list only once a task list is started:
  // marked off on the newest user message at every step, in every sub-agent session, never stored; start_multi_task's reply carries their
  // texts), singleInert (those tools answer one line and change nothing outside a task list; a one-task request never gets the
  // closing request), shortBash (opencode's bash in about 1,000 characters).
  // 0.4.4-c2 (test/c2-*.test.js; off = 0.4.4-c1 exactly): twoStepClose (the multi path's closing request is two turns: check the
  // request as the last task closes; the tests and the summary as a follow-up after that stopped; one message where the session's
  // idle gets no follow-up).
  // 0.4.4-cb (test/cb-*.test.js; the three off = 0.4.4-c2 exactly): planLine (start_single_task's reply asks for the request and where to look,
  // written down before editing; the todo option has its own reply), shortClose (one short closing message for a filed list, in
  // place of the two turns), singleCheck (OFF by default: one last check after a one-task request's final message).
  // 0.4.4-cb3 (candidate B3, cand-1203b3; test/cb3-*.test.js; off = 0.4.4-cb2 exactly): todoBeforeWrite (on unless the todo option is):
  // todowrite in the model's tool list again, and in the current task (one task, or each task of a task list) a file change is refused
  // until a todowrite with an open item was made for that task (core.writeGate); 0.4.3-2's step lists (a task list's step-list line,
  // the per-task list, the summary's list) and the single path's end check come with it; start_single_task's reply stays B2's.
  const todo = options.todo === true;
  const writeGate = !todo && options.todoBeforeWrite !== false;
  // 0.4.4-cb3.1: bashWriteGate (on with the gate): a bash command that changes a file (core.bashWrites) is gated as a write too
  // 0.4.4-cb4 (candidate B4, cand-1203b4; test/cb4-*.test.js; off = 0.4.4-cb3.1 exactly): investigateFirst (on with the gate): the protocol
  // up front -- investigate (for a bug, the underlying cause), then the step list, writes refused until it -- after start_single_task's
  // reply and as each filed task's step-list line, and a refusal that says nothing was changed
  const todoShown = todo || writeGate;                                   // todowrite in the list, the todo texts and hooks on
  const gateOn = options.leanTools !== false && options.startGate !== false && options.choiceGate !== false;   // start_multi_task is there to show them
  const features = mode === "focus" ? { file_map: options.fileMap !== false, test_rule: options.testRule !== false,
                                        requirements_check: options.requirementsCheck !== false,
                                        implicit_tasks: options.implicitTasks !== false, compaction_anchor: options.compactionAnchor !== false,
                                        step_lists: todoShown && options.stepLists !== false, request_words: options.requestWords !== false,
                                        planner_notes: options.plannerNotes !== false,
                                        done_notes: options.doneNotes !== false, notes_any_task: options.notesAnyTask !== false,
                                        start_gate: options.startGate !== false, lean_tools: options.leanTools !== false,
                                        interactive_answers: options.interactiveAnswers !== false, typed_first_message: options.typedFirstMessage !== false,
                                        task_wording: options.taskWording !== false, file_first: options.fileFirst !== false,
                                        final_report: options.finalReport !== false, choice_gate: options.choiceGate !== false,
                                        single_todo_first: todo && options.singleTodoFirst !== false, single_todo_end_check: todoShown && options.singleTodoEndCheck !== false,
                                        choice_one_task: options.choiceOneTask !== false,
                                        todo_off: !todoShown, hide_tools: gateOn && options.hideTools !== false, single_inert: gateOn && options.singleInert !== false, short_bash: options.shortBash !== false,
                                        plan_line: gateOn && !todo && options.planLine !== false,
                                        short_close: gateOn && options.shortClose !== false && options.requirementsCheck !== false && options.finalReport !== false,
                                        single_check: gateOn && options.singleInert !== false && options.singleCheck === true,
                                        todo_before_write: writeGate, bash_write_gate: writeGate && options.bashWriteGate !== false,
                                        investigate_first: writeGate && options.investigateFirst !== false,
                                        collected_close: options.collectedClose !== false,             // 0.4.5
                                        edge_check: options.edgeCheck !== false,
                                        improve_check: options.improveCheck !== false, continue_last: options.continueLast !== false,   // 0.4.4c
                                        multi_turn_reset: options.multiTurnReset !== false,            // 0.4.4d
                                        direct_path: options.directPath !== false,                     // 0.4.5
                                        divider_split: options.dividerSplit !== false, resume_frame: options.resumeFrame !== false,
                                        plain_tool_desc: options.plainToolDesc !== false,
                                        two_step_close: gateOn && options.shortClose === false && options.twoStepClose !== false && options.requirementsCheck !== false && options.finalReport !== false } : null;
  const featureList = features ? [...(features.file_map ? ["file-map"] : []), ...(features.test_rule ? ["test-rule"] : []),
                                  ...(features.requirements_check ? ["requirements-check"] : []),
                                  ...(features.implicit_tasks ? ["implicit-tasks"] : []), ...(features.compaction_anchor ? ["compaction-anchor"] : []),
                                  ...(features.step_lists ? ["step-lists"] : []), ...(features.request_words ? ["request-words"] : []),
                                  ...(features.planner_notes ? ["planner-notes"] : []),
                                  ...(features.done_notes ? ["done-notes"] : []), ...(features.notes_any_task ? ["notes-any-task"] : []),
                                  ...(features.start_gate ? ["start-gate"] : []), ...(features.lean_tools ? ["lean-tools"] : []),
                                  ...(features.interactive_answers ? ["interactive-answers"] : []), ...(features.typed_first_message ? ["typed-first-message"] : []),
                                  ...(features.task_wording ? ["task-wording"] : []), ...(features.file_first ? ["file-first"] : []),
                                  ...(features.final_report ? ["final-report"] : []), ...(features.choice_gate ? ["choice-gate"] : []),
                                  ...(features.single_todo_first ? ["single-todo-first"] : []), ...(features.single_todo_end_check ? ["single-todo-end-check"] : []),
                                  ...(features.choice_one_task ? ["choice-one-task"] : []),
                                  ...(features.todo_off ? ["todo-off"] : []), ...(features.hide_tools ? ["hide-tools"] : []),
                                  ...(features.single_inert ? ["single-inert"] : []), ...(features.short_bash ? ["short-bash"] : []),
                                  ...(features.two_step_close ? ["two-step-close"] : []),
                                  ...(features.plan_line ? ["plan-line"] : []), ...(features.short_close ? ["short-close"] : []),
                                  ...(features.single_check ? ["single-check"] : []), ...(features.todo_before_write ? ["todo-before-write"] : []),
                                  ...(features.bash_write_gate ? ["bash-write-gate"] : []), ...(features.investigate_first ? ["investigate-first"] : []),
                                  ...(features.collected_close ? ["collected-close"] : []),
                                  ...(features.edge_check ? ["edge-check"] : []),
                                  ...(features.improve_check ? ["improve-check"] : []), ...(features.continue_last ? ["continue-last"] : []),
                                  ...(features.multi_turn_reset ? ["multi-turn-reset"] : []),
                                  ...(features.direct_path ? ["direct-path"] : []), ...(features.divider_split ? ["divider-split"] : []),
                                  ...(features.resume_frame ? ["resume-frame"] : []),
                                  ...(features.plain_tool_desc ? ["plain-tool-desc"] : [])] : [];
  const continueTexts = Array.isArray(options.continueTexts) ? options.continueTexts.filter((x) => typeof x === "string" && x.trim()) : [];
  log({ event: "loaded", mode, delivery, version: core.VERSION, ...opts, ...(featureList.length ? { features: featureList } : {}),
        ...(continueTexts.length ? { continue_texts: continueTexts.length } : {}) });
  const focus = mode === "focus";
  const continueLast = focus && !!features.continue_last;              // 0.4.4c (focus builds: tasks and enforce stay 0.4.4b's)
  const implicit = focus && features.implicit_tasks;
  const typed = focus && features.typed_first_message;                 // v4.2
  const askMode = focus && features.interactive_answers;               // v4.2: read the interaction mode
  const modeOf = (sid) => (askMode ? interactionMode(sid) : "autonomous");
  const directory = (input && (input.directory || input.worktree)) || process.cwd();
  const gitStart = focus ? gitSnapshot(directory) : null;   // the workspace before this process's model did anything

  // ---- per-session records ----
  const recs = new Map();          // session id -> {state, busy, child, lastErr, cycleErr, agent, model}
  const mains = new Set();         // v4.2 (leanTools): the main (not sub-agent) sessions this process has seen
  const seeMain = (sid) => { if (sid && !rec(sid).child) mains.add(sid); };
  // v4.2: a plan-first window: recorded when seen open, its end recorded (state plan_phase, event plan-phase-ended)
  const notePhase = (sid, s) => {      // at idle / a tool / a step: open when the mode reads plan-first, closed when no longer
    if (!askMode || !s) return false;
    const opened = core.notePlanFirst(s, modeOf(sid));
    const closed = core.syncPlanPhase(s, modeOf(sid));
    if (closed) log({ event: "plan-phase-ended", session: sid, why: closed.why });
    return opened || !!closed;
  };
  const endPhase = (sid, s, why) => {
    if (!askMode || !s) return false;
    const e = core.endPlanPhase(s, why);
    if (e) log({ event: "plan-phase-ended", session: sid, why });
    return !!e;
  };
  const mainStep = new Set();      // sessions whose next system prompt belongs to a main-agent request
  const compactingNow = new Set(); // sessions in the middle of a compaction
  const rec = (sid) => {
    let r = recs.get(sid);
    if (!r) { r = { state: undefined, busy: false, child: false, lastErr: null, cycleErr: null, agent: undefined, model: undefined, firstText: undefined, lastText: null, asstMsgs: new Set() }; recs.set(sid, r); }
    return r;
  };
  const fileOf = (sid) => path.join(dir, String(sid).replace(/[^A-Za-z0-9_-]/g, "_") + ".json");
  function load(sid) {
    try {
      const s = JSON.parse(fs.readFileSync(fileOf(sid), "utf8"));
      if (s && s.v === 1 && Array.isArray(s.tasks)) { s.mode = mode; core.setFeatures(s, features); return s; }
    } catch {}
    return null;
  }
  // the state if this session has one (in memory or on disk), else null
  function peek(sid) {
    const r = rec(sid);
    if (r.state === undefined) r.state = load(sid);
    return r.state;
  }
  function stateFor(sid) {
    const r = rec(sid);
    if (!peek(sid)) r.state = core.newState(sid, mode, features);
    return r.state;
  }
  // Synchronous on purpose: `opencode run` disposes the instance a few ms after idle, before any await returns.
  function save(sid) {
    const s = rec(sid).state;
    if (!s) return;
    try {
      fs.mkdirSync(dir, { recursive: true });
      const f = fileOf(sid), tmp = f + ".tmp";
      fs.writeFileSync(tmp, JSON.stringify(s, null, 1));
      fs.renameSync(tmp, f);
    } catch (e) { log({ event: "error", session: sid, error: "save: " + String(e && e.message || e) }); }
  }
  const guard = (where, fn) => { try { return fn(); } catch (e) { log({ event: "error", where, error: String(e && e.stack || e).slice(0, 800) }); } };
  // v4.2.1: which model request a tool call came from. messages.transform runs once per request of a session, and the
  // calls of one response run before the next one, so calls made in parallel share the key; the process part keeps keys
  // of different `opencode run` processes apart (the state file carries the last one over)
  const PROC = `${process.pid}.${Date.now().toString(36)}`;
  const stepKey = (sid) => `${PROC}:${rec(sid).steps || 0}`;

  // ---- follow-ups ----
  async function send(sid, text) {
    const r = rec(sid);
    try {
      const body = { parts: [{ type: "text", text }] };
      if (r.agent) body.agent = r.agent;
      if (r.model) body.model = r.model;
      const res = await client.session.promptAsync({ path: { id: sid }, body });
      if (res && res.error) log({ event: "send-error", session: sid, error: JSON.stringify(res.error).slice(0, 500) });
      else log({ event: "sent", session: sid });
    } catch (e) { log({ event: "send-error", session: sid, error: String(e && e.message || e).slice(0, 500) }); }
  }

  function onIdle(sid, via) {
    if (!sid) return;
    const r = rec(sid);
    if (!r.busy) return;                  // the second idle event of the same cycle (session.status + session.idle)
    r.busy = false;
    if (r.child) return;                  // sub-agent sessions: never driven
    if (r.lastErr || r.cycleErr) {        // provider error, abort, ...: never turn a failure into another turn
      log({ event: "idle-skipped", session: sid, reason: r.lastErr || r.cycleErr });
      return;
    }
    const s = peek(sid);
    if (!s) return;                       // nothing filed (tasks) / no todo list seen (enforce): inert
    if (s.pending) { log({ event: "pending-dropped", session: sid, kind: s.pending.kind }); s.pending = null; }
    if (notePhase(sid, s)) save(sid);
    if (askMode && core.quietIdle(s, modeOf(sid))) {   // v4.2: the user is there to answer: nothing decided, nothing sent
      save(sid);
      log({ event: "idle-interactive", session: sid, mode: modeOf(sid), via });
      return;
    }
    let closingNext = null;   // 0.4.4c: after the edge check, the improvements line; nothing after the last closing turn
    if (focus && (features.edge_check || features.improve_check) && core.closingStarted(s)) {
      closingNext = features.improve_check ? core.improveCheckFollowup(s, opts) : null;
      if (!closingNext) { log({ event: features.improve_check ? "closing-done" : "edge-check-done", session: sid, via }); return; }   // 0.4.4b: nothing after it
    }
    const before = s.stopped;
    const curBefore = focus ? (core.currentTask(s) || { id: 0 }).id : 0;
    const choiceBefore = focus && features.choice_gate ? (core.choiceRecord(s) || {}).choice : undefined;
    let act = closingNext || core.decide(s, focus && (features.two_step_close || features.single_check) ? { ...opts, finish: r.finish } : opts);
    if (!act && focus && features.edge_check) {
      if (features.collected_close) core.noteClosingSummary(s, r.lastText);
      act = core.edgeCheckFollowup(s, opts);   // 0.4.4b: after everything 0.4.4 does
      if (act && features.collected_close) r.lastText = null;
    }
    if (!act && focus && features.improve_check) {
      if (features.collected_close) core.noteClosingSummary(s, r.lastText);
      act = core.improveCheckFollowup(s, opts);   // 0.4.4c: with the edge check off, the first
      if (act && features.collected_close) r.lastText = null;
    }
    if (s.closing && s.closing.wait) { log({ event: "closing-wait", session: sid, finish: s.closing.wait }); delete s.closing.wait; }
    if (act && /^closing-/.test(act.kind)) log({ event: act.kind.replace("closing-", "closing-step-"), session: sid, via: "followup", chars: act.text.length, ...(act.after_ms != null ? { after_ms: act.after_ms } : {}) });
    if (focus && features.choice_gate) {       // v4.3-1: a second stop without the choice proceeds as one task
      const c = core.choiceRecord(s);
      if (c && c.choice && c.choice !== choiceBefore) log({ event: "choice", session: sid, choice: c.choice, tool: c.tool, via: c.via, calls_before: c.calls_before, refused: c.refused, task: c.task });
    }
    if (focus && s.tasks.length && (core.currentTask(s) || { id: 0 }).id !== curBefore) {   // the plugin moved on (set a task aside): the follow-up starts the next view; git runs only then
      const b = core.markBoundary(s, curBefore, { at: Date.now(), message: null, files: gitFiles(s.git), tool: false });
      if (b) log({ event: "boundary", session: sid, n: b.n, task: b.task, by: "followup" });
    }
    if (!act) {
      if (s.stopped && s.stopped !== before) log({ event: "stopped", session: sid, reason: s.stopped });
      save(sid);
      return;
    }
    s.pending = { id: s.prompts, kind: act.kind, task: act.task ?? null, text: act.text, at: Date.now() };
    save(sid);                            // before any await: see save()
    log({ event: "followup", session: sid, kind: act.kind, task: act.task ?? null, from: act.from ?? null, n: act.n ?? null, prompts: s.prompts, delivery, via });
    if (delivery === "prompt" && client) send(sid, act.text);
  }

  // ---- 0.4.4-c1: the tools the model does not see ----
  // opencode 1.18.34 picks the newest user message (created, then id) at the top of each step, hands the same objects to
  // messages.transform, and leaves out of the request every tool that message's `tools` sets to false. The marks are made on that
  // object at every step, so nothing is stored, a compaction's own continue turn is covered and a later process starts right.
  const TASK_TOOLS = Object.keys(LEAN), START_TOOLS = ["start_multi_task", "start_single_task", "start_direct"];
  const hides = focus && (features.hide_tools || features.todo_off);
  const registered = new Set();      // every tool id opencode asked a definition for
  let config = null;                 // opencode's merged config (its permission rules, for the log)
  function hiddenFor(sid) {
    const child = rec(sid).child, s = child ? null : peek(sid);
    return [...(features.hide_tools && !(s && core.listStarted(s)) ? TASK_TOOLS : []), ...(features.hide_tools && child ? START_TOOLS : []), ...(features.todo_off ? ["todowrite"] : [])];
  }
  function markTools(sid, msgs) {
    let u = null;
    for (const m of msgs) {
      const i = m && m.info;
      if (!i || i.role !== "user") continue;
      const a = (i.time && i.time.created) || 0, b = (u && u.time && u.time.created) || 0;
      if (!u || (a !== b ? a > b : i.id > u.id)) u = i;
    }
    if (!u) { log({ event: "hide-failed", session: sid, why: "no user message", tools: hiddenFor(sid) }); return; }
    const hidden = hiddenFor(sid), t = { ...(u.tools || {}) };
    for (const n of features.hide_tools ? [...TASK_TOOLS, ...START_TOOLS] : []) if (t[n] === false) delete t[n];   // ours alone: never left over from a step before the list
    for (const n of hidden) t[n] = false;
    if (Object.keys(t).length || u.tools) u.tools = t;
    rec(sid).marked = hidden;
  }
  // which rule opencode's filter would use for this tool: the last one that names it (config, then the session's)
  function denied(sid, name) {
    const rules = [];
    const p = config && config.permission;
    if (typeof p === "string") rules.push(["*", p]);
    else for (const [k, v] of Object.entries(p || {})) rules.push([k, typeof v === "string" ? v : (v || {})["*"]]);
    for (const [k, v] of Object.entries((config && config.tools) || {})) rules.push([k, v === false ? "deny" : "allow"]);
    for (const r of rec(sid).permission || []) if (r && r.pattern === "*") rules.push([r.permission, r.action]);
    const last = rules.filter(([k, v]) => v && (k === "*" || k === name)).pop();
    return !!last && last[1] === "deny";
  }
  // chat.params gets the very message opencode's filter reads, right before it: what it carries is what will be left out
  function logTools(sid, message) {
    const r = rec(sid), hidden = r.marked;
    if (!hidden) return;
    r.marked = null;
    const off = (n) => !!(message && message.tools && message.tools[n] === false);
    const through = hidden.filter((n) => !off(n));
    if (through.length) log({ event: "hide-failed", session: sid, step: r.steps || 0, why: "the request's user message does not carry the marks", tools: through });
    log({ event: "tools", session: sid, step: r.steps || 0, visible: [...registered].filter((n) => n !== "invalid" && !off(n) && !denied(sid, n)).sort(), hidden });
  }

  // ---- hooks ----
  const hooks = {
    ...(hides ? {
      config: async (c) => { config = c || null; },
      "chat.params": async (inp) => guard("chat.params", () => { if (inp && inp.sessionID && !["title", "compaction", "summary"].includes(inp.agent)) logTools(inp.sessionID, inp.message); }),
    } : {}),
    event: async (arg) => guard("event", () => {
      const event = arg && arg.event;
      const p = (event && event.properties) || {};
      switch (event && event.type) {
        case "session.created":
        case "session.updated": {
          const info = p.info;
          if (info && info.id && info.parentID) { rec(info.id).child = true; mains.delete(info.id); }
          if (info && info.id && Array.isArray(info.permission)) rec(info.id).permission = info.permission;   // 0.4.4-c1: for the tools log
          break;
        }
        case "session.status": {
          const st = p.status && p.status.type;
          if (!p.sessionID) break;
          if (st === "busy" || st === "retry") rec(p.sessionID).busy = true;
          else if (st === "idle") onIdle(p.sessionID, "session.status");
          break;
        }
        case "session.idle":
          onIdle(p.sessionID, "session.idle");
          break;
        case "session.error":
          if (p.sessionID) rec(p.sessionID).cycleErr = (p.error && p.error.name) || "error";
          break;
        case "message.updated": {
          const info = p.info;
          if (!info || info.role !== "assistant" || !info.sessionID) break;
          const r = rec(info.sessionID);
          if (info.id) r.asstMsgs.add(info.id);
          r.finish = info.finish;                                  // 0.4.4-c2: how the last reply ended
          if (info.error) r.lastErr = info.error.name || "error";
          else if (info.time && info.time.completed) { r.lastErr = null; r.cycleErr = null; }
          break;
        }
        case "message.part.updated": {
          const part = p.part;
          if (!part || part.type !== "text" || !part.sessionID || part.synthetic || !part.text) break;
          const r = rec(part.sessionID);
          if (r.asstMsgs.has(part.messageID)) r.lastText = part.text;
          break;
        }
        case "session.compacted": {
          if (!p.sessionID) break;
          compactingNow.delete(p.sessionID);
          const s = peek(p.sessionID);
          if (s && s.tasks.length) {
            s.compactions += 1;
            if (focus) s.compacted_at = Date.now();
            save(p.sessionID); log({ event: "compacted", session: p.sessionID, n: s.compactions });
          }
          break;
        }
        case "todo.updated": {
          if (!p.sessionID || rec(p.sessionID).child) break;
          if (mode === "enforce") {
            const s = stateFor(p.sessionID);
            s.todos = (Array.isArray(p.todos) ? p.todos : []).map((t) => ({ id: t.id, content: t.content, status: t.status }));
            save(p.sessionID);
          } else if (focus && features.step_lists) {   // v4: the current task's step list
            const s = peek(p.sessionID);
            if (s && core.noteTodos(s, p.todos)) save(p.sessionID);
          }
          break;
        }
      }
    }),

    "chat.message": async (inp, out) => guard("chat.message", () => {
      const sid = inp && inp.sessionID;
      if (!sid) return;
      const r = rec(sid);
      if (inp.agent) r.agent = inp.agent;
      if (inp.model) r.model = inp.model;
      r.lastErr = null; r.cycleErr = null;
      r.lastText = null;
      seeMain(sid);
      const s = peek(sid);
      if (focus && !r.child && r.firstText === undefined && !s) r.firstText = userText(out && out.parts, typed) || null;   // a candidate for the request
      let delivered = false;
      if (s && s.pending) {
        const text = ((out && out.parts) || []).filter((x) => x && x.type === "text" && !x.synthetic).map((x) => x.text).join("\n");
        const ev = core.seeUserMessage(s, text);
        save(sid);
        if (ev) log({ session: sid, ...ev });
        delivered = !!ev && ev.event === "delivered";
      }
      // 0.4.5: a divider makes the task list (or adds to an open one, with no request task of its own); any other user message
      // is framed while a list is open
      const parts = focus && !r.child && !delivered && focusHooks.features.divider_split ? core.dividerSegments(userText(out && out.parts, typed)) : null;
      const adds = !!parts && !!peek(sid) && core.listOpen(peek(sid));
      if (implicit && !r.child && !delivered && !adds) newRequest(sid, out && out.parts, "message");
      if (focus && !r.child && !delivered && (focusHooks.features.divider_split || focusHooks.features.resume_frame)) {
        const st = peek(sid);
        if (st) {
          const d = parts ? core.divideMessage(st, parts, { step: stepKey(sid) }) : null;
          if (focusHooks.features.resume_frame) core.markUserMessage(st, { divider: !!parts, msg: (out && out.message && out.message.id) || (inp && inp.messageID) || null });
          save(sid);
          if (d) log({ session: sid, ...d });
        }
      }
    }),

    "experimental.chat.messages.transform": async (_inp, out) => guard("messages.transform", () => {
      const msgs = (out && out.messages) || [];
      const last = msgs[msgs.length - 1];
      const sid = last && last.info && last.info.sessionID;
      if (!sid) return;
      const summarizer = compactingNow.has(sid);
      if (hides && !summarizer) markTools(sid, msgs);          // 0.4.4-c1: before the clean slate drops messages, for sub-agents too
      if (focus && !rec(sid).child) {
        focusView(sid, msgs, summarizer ? "summarizer" : "request");
        if (!summarizer) anchorView(sid, msgs);                 // v4: never on the summarizer's own view
        if (!summarizer && focusHooks.features.resume_frame) resumeFrameView(sid, msgs);   // 0.4.5: the list goes with the user's message
      }
      if (summarizer) { compactingNow.delete(sid); return; }   // the summarizer's request
      if (continueLast) continueView(sid, msgs);              // 0.4.4c: opencode's continue turn never reaches the model
      rec(sid).steps = (rec(sid).steps || 0) + 1;             // v4.2.1: the step tool calls belong to (stepKey)
      seeMain(sid);
      if (askMode && !rec(sid).child) { const s = peek(sid); if (s && notePhase(sid, s)) save(sid); }   // v4.2: the window, each step
      mainStep.add(sid);
    }),

    "experimental.chat.system.transform": async (inp, out) => guard("system.transform", () => {
      const sid = inp && inp.sessionID;
      if (!sid || !core.drivesTasks(mode) || !out || !Array.isArray(out.system)) return;
      if (typeof out.system[0] === "string" && out.system[0].startsWith(TITLE_PROMPT)) return;
      if (!mainStep.has(sid)) return;
      mainStep.delete(sid);
      if (rec(sid).child) return;
      const s = peek(sid) || core.newState(sid, mode, features);   // no tasks yet: the planning block (nothing saved)
      const key = s.view && s.view.key;
      const block = core.systemBlock(s);
      const plainNote = features && features.plain_tool_desc ? core.PLAIN_TOOL_DESC_NOTE : null;
      const combined = [block, plainNote].filter(Boolean).join("\n\n");
      if (!combined) return;
      // focus mode: INTO the system prompt, so the request keeps exactly one leading system message. opencode sends each
      // element of this array as its own system message, and some chat templates reject a second one (Qwen3.8 Flash-Next
      // on llama.cpp --jinja: "System message must be at the beginning"); opencode then retries the step without the
      // block. tasks / enforce: a separate element, as in 0.2.0.
      const last = out.system.length - 1;
      if (focus && last >= 0 && typeof out.system[last] === "string") out.system[last] = `${out.system[last]}\n\n${combined}`;
      else out.system.push(combined);
      if (block && s.tasks.length && s.view && s.view.key !== key) {
        save(sid);
        log({ event: "shown", session: sid, key: s.view.key, chars: block.length });
        const rep = focus && features.final_report ? core.reportSizes(s) : null;   // v4.2.2: the reports, once every task is closed
        if (rep) log({ event: "report-shown", session: sid, key: s.view.key, ...rep });
      }
    }),

    "experimental.session.compacting": async (inp, out) => guard("compacting", () => {
      const sid = inp && inp.sessionID;
      if (!sid) return;
      compactingNow.add(sid);
      if (!core.drivesTasks(mode)) return;
      const s = peek(sid);
      const anchor = focus && s ? core.noteCompacting(s) : null;   // v4: the task this summary is for, and its step list now
      const asked = (ask) => { if (ask && anchor) log({ event: "anchor-asked", session: sid, task: anchor.task, kind: anchor.kind, todos: anchor.todos.length }); };
      if (focus && s && core.priorSummaryBeforeBoundary(s) && out) {
        // opencode would hand the summarizer its previous summary, written before this task began, to carry forward
        const ask = core.anchorAsk(s, "## Goal");
        out.prompt = core.summarizerPrompt(s) + (ask ? "\n\n" + ask : "");
        log({ event: "compaction-prompt", session: sid, tasks: s.tasks.length, reason: "previous summary predates the task" });
        asked(ask);
        if (anchor) save(sid);
        return;
      }
      const ctx = s && core.compactionContext(s);
      if (ctx && out && Array.isArray(out.context)) { out.context.push(ctx); log({ event: "compaction-context", session: sid, tasks: s.tasks.length }); }
      const ask = s && focus ? core.anchorAsk(s) : null;
      if (ask && out && Array.isArray(out.context)) { out.context.push(ask); asked(ask); }
      if (anchor) save(sid);
    }),

    dispose: async () => guard("dispose", () => {
      for (const [sid, r] of recs) if (r.state) save(sid);
      log({ event: "disposed" });
    }),
  };

  // focus mode: what the model (or the summarizer) sees of the conversation. opencode passes its own array and keeps
  // using that array afterwards, so it is changed in place. The stored session is never touched.
  function focusView(sid, msgs, kind) {
    const s = peek(sid);
    if (!s) {                               // nothing filed yet: remember the first request as a candidate
      const r = rec(sid);
      const first = msgs[0];
      if (r.firstText === undefined && first && first.info && first.info.role === "user" && !(first.parts || []).some((x) => x && x.type === "compaction"))
        r.firstText = userText(first.parts, typed) || null;
      if (implicit && kind === "request") {   // v4: a request chat.message never showed (it is task 1 all the same)
        const u = msgs.find((m) => m && m.info && m.info.role === "user" && !(m.parts || []).some((x) => x && x.type === "compaction"));
        if (u) newRequest(sid, u.parts, "view");
      }
      return;
    }
    const view = core.viewMessages(s, msgs);
    if (!view) return;
    if (kind === "summarizer" && core.noteSummarizerView(s, view)) {
      save(sid);
      log({ event: "hollow-compaction", session: sid, boundary: s.boundary.n });
    }
    const dropped = msgs.length - view.filter((m) => msgs.includes(m)).length;
    msgs.splice(0, msgs.length, ...view);
    const key = `${kind}:${s.boundary.n}:${dropped}`;
    if (rec(sid).viewLogged !== key) { rec(sid).viewLogged = key; log({ event: "view", session: sid, kind, boundary: s.boundary.n, dropped, kept: msgs.length }); }
  }

  // v4: a user message that is not the plugin's own follow-up. The words the user typed (opencode's synthetic parts --
  // attached file contents, its automatic continue turn -- are left out; a compaction request is not a message).
  function newRequest(sid, parts, via) {
    const ps = parts || [];
    if (ps.some((x) => x && x.type === "compaction")) return;
    const words = ps.filter((x) => x && x.type === "text" && !x.synthetic && !x.ignored && x.text).map((x) => x.text).join("\n").trim();
    if (!words) return;
    const s = stateFor(sid);
    const had = askMode && !!s.plan_phase;
    const e = core.seeRequest(s, words, { continueTexts, ...(askMode ? { interaction: modeOf(sid) } : {}) });
    if (!e) { if (askMode && !had && s.plan_phase) save(sid); return; }
    if (e.event === "implicit-task" && (features.edge_check || features.improve_check)) core.edgeNewRequest(s);   // 0.4.4b: a new request, its own edge check (0.4.4c: and improvements line)
    if (e.event !== "continued") core.noteLastRequest(s, words, "user");                // 0.4.4c: the last request
    save(sid);
    log({ session: sid, ...e, via });
    if (e.plan_phase_ended) log({ event: "plan-phase-ended", session: sid, why: e.plan_phase_ended });
  }

  // 0.4.5 (resume_frame): the user's message that arrived while a task list is open is given the list with it, on every step of
  // that request (the frame is not stored in the conversation; core.frameFor says what it is)
  function resumeFrameView(sid, msgs) {
    const s = peek(sid);
    const text = s && core.frameFor(s);
    if (!text) return;
    const want = s.frame && s.frame.msg;
    const users = msgs.filter((m) => m.info && m.info.role === "user");
    const u = want ? users.find((m) => m.info.id === want) : users[users.length - 1];
    if (!u) return;
    const id = `${u.info.id}-resume-frame`;
    if ((u.parts || []).some((p) => p && p.id === id)) return;
    u.parts = [...(u.parts || []), { id, sessionID: sid, messageID: u.info.id, type: "text", text, synthetic: true }];
  }

  // v4: the compaction anchor on the model's view (after the clean slate); logged once per summary
  function anchorView(sid, msgs) {
    const s = peek(sid);
    if (!s) return;
    const r = core.anchorView(s, msgs);
    if (!r) return;
    msgs.splice(0, msgs.length, ...r.msgs);
    const rc = rec(sid);
    if (r.summary && rc.anchorLogged !== r.summary) { rc.anchorLogged = r.summary; log({ event: "anchor-shown", session: sid, summary: r.summary, task: s.anchor && s.anchor.task, ...r.added }); }
  }

  // 0.4.4c: opencode's continue turn -> the last request (or the open filed task) and the status-summary way out; logged once per turn
  function continueView(sid, msgs) {
    const s = peek(sid), rc = rec(sid);
    const store = s ? (s.continue_lines || (s.continue_lines = {})) : (rc.continueLines || (rc.continueLines = {}));
    const fresh = [];
    const k = core.replaceContinue(msgs, (m, p) => {
      const r = core.continueLineFor(store, s || null, `${m.info.id}:${p.id || ""}`);
      if (r.added) fresh.push(r.text);
      return r.text;
    });
    if (!k || !fresh.length) return;
    if (s) save(sid);
    const line = core.continueLine(s || null);
    log({ event: "continue-line", session: sid, kind: line.kind, replaced: k, chars: fresh[fresh.length - 1].length });
  }

  // focus mode: the session's first user message, for the task context (the stored session is the authority; the
  // messages seen in this process are the fallback)
  async function firstRequest(sid) {
    try {
      if (client && client.session && client.session.messages) {
        const res = await Promise.race([client.session.messages({ path: { id: sid } }), new Promise((r) => setTimeout(() => r(null), 5000))]);
        const list = (res && (res.data || res)) || [];
        if (Array.isArray(list)) {
          const first = list.find((m) => m && m.info && m.info.role === "user" && !(m.parts || []).some((x) => x && x.type === "compaction"));
          const text = first && userText(first.parts, typed);
          if (text) return text;
        }
      }
    } catch (e) { log({ event: "error", where: "first-request", session: sid, error: String(e && e.message || e).slice(0, 300) }); }
    return rec(sid).firstText || null;
  }

  // focus + file map: the files the model reads and changes through opencode's tools (read; edit / write / multiedit /
  // patches; and files a bash command reads, core.bashReadCandidates), credited to the current task
  // (before anything is filed: kept here and credited to task 1 at filing). Paths relative to the workspace; files
  // outside it, under node_modules or .git are left out.
  const pending = new Map();   // session id -> [[kind, path]] seen before filing
  function relPath(p) {
    let v = String(p || "").trim();
    if (!v) return null;
    if (path.isAbsolute(v)) {
      const base = directory.replace(/\/+$/, "") + "/";
      if (!v.startsWith(base)) return null;
      v = v.slice(base.length);
    }
    v = path.posix.normalize(v.replace(/^\.\//, ""));
    if (!v || v === "." || v.startsWith("../") || /(^|\/)node_modules\//.test(v) || /^\.git(\/|$)/.test(v)) return null;
    return v;
  }
  function filesOfTool(tool, args) {
    const a = args || {};
    if (tool === "read") return [["read", a.filePath ?? a.path]];
    if (tool === "edit" || tool === "write" || tool === "multiedit") return [["changed", a.filePath ?? a.path]];
    if (tool === "bash") {   // files a command reads (cat, sed -n, head, tail, nl, less, wc, grep/rg file arguments)
      try {
        const base = a.workdir ? path.resolve(directory, String(a.workdir)) : directory;
        const out = [];
        for (const c of core.bashReadCandidates(a.command)) {
          const abs = path.resolve(c.cwd ? path.resolve(base, c.cwd) : base, c.file);
          try { if (fs.statSync(abs).isFile()) out.push(["read", abs]); } catch {}
        }
        return out;
      } catch { return []; }
    }
    if (tool === "apply_patch" || tool === "patch") {
      const text = String(a.patchText ?? a.patch ?? a.input ?? "");
      return [...text.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)].map((m) => ["changed", m[1].trim()]);
    }
    return [];
  }
  // v4.2: a plan-first session's planning phase ends at its first file change (a file tool, or bash with git showing a
  // change since the work began)
  function phaseAfterTool(sid, tool) {
    if (!askMode) return;
    const s = peek(sid);
    if (!s) return;
    let dirty = notePhase(sid, s);
    if (core.planPhase(s) === "planning") {
      let changed = FILE_TOOLS.has(tool);
      if (!changed && tool === "bash") { const f = gitFiles(s.git || gitStart); changed = Array.isArray(f) && f.length > 0; }
      if (changed && endPhase(sid, s, "changed")) dirty = true;
    }
    if (dirty) save(sid);
  }
  const filingNotes = new Map();   // v4.2.1: call id -> the line shown after a malformed filing call's own error
  const inert = focus && features.single_inert;
  const unavailable = (args) => /\bunavailable tool\b/.test(String((args && args.error) || ""));   // opencode: the name is not in the request's list
  if (focus && (features.file_map || askMode || features.file_first || features.edge_check || features.improve_check)) {
    hooks["tool.execute.after"] = async (inp, out) => guard("tool.after", () => {
      const sid = inp && inp.sessionID;
      if (!sid || rec(sid).child) return;
      if (inert && inp.tool === "invalid") {    // 0.4.4-c1: a task tool that is not in the list: one line, whatever opencode's own error says
        const meant = inp.args && typeof inp.args.tool === "string" ? inp.args.tool : "";
        if (TASK_TOOLS.includes(meant) && unavailable(inp.args) && out && typeof out.output === "string") {
          const s = peek(sid);
          out.output = s && core.listStarted(s) ? core.NEXT_TEXT : core.INERT_TEXT;
          log({ event: "inert-call", session: sid, tool: meant, undeclared: true });
          return;
        }
      }
      if (filingNotes.has(inp.callID)) {      // opencode's own error (the stand-in's output) stays first
        const note = filingNotes.get(inp.callID); filingNotes.delete(inp.callID);
        if (out && typeof out.output === "string") out.output = `${out.output}\n\n${note}`;
      }
      if ((features.edge_check || features.improve_check) && core.changesFiles(inp.tool, inp.args)) {   // 0.4.4b: this request changed a file
        const s = peek(sid);
        if (s && core.edgeNoteWrite(s)) { save(sid); log({ event: "edge-check-armed", session: sid, tool: inp.tool }); }
      }
      if (!features.file_map && !askMode) return;
      phaseAfterTool(sid, inp.tool);
      if (!features.file_map) return;
      const found = filesOfTool(inp.tool, inp.args).map(([k, p]) => [k, relPath(p)]).filter(([, p]) => p);
      if (!found.length) return;
      const s = peek(sid);
      if (!s || !s.tasks.length) {
        const list = pending.get(sid) || [];
        for (const f of found) if (list.length < 300) list.push(f);
        pending.set(sid, list);
        return;
      }
      let any = false;
      for (const [k, p] of found) any = core.noteFile(s, k, p) || any;
      if (any) save(sid);
    });
  }
  const takePending = (sid) => { const l = pending.get(sid) || []; pending.delete(sid); return l; };
  const focusHooks = focus ? { firstRequest, gitFiles: (s) => gitFiles(s.git || gitStart), gitStart: () => gitStart, features, takePending,
                                seeMain, filed: (sid, s) => endPhase(sid, s, "filed"), stepKey, peek, child: (sid) => rec(sid).child,
                                followups: (sid) => { const s = peek(sid); return !(askMode && s && core.quietIdle(s, modeOf(sid))); } } : null;
  if (core.drivesTasks(mode)) hooks.tool = tools({ stateFor, save, log, opts, focusHooks });

  // v4.2.1 (fileFirst): opencode 1.18.34 runs this right before a tool's execute, inside it (session/tools.ts: trigger
  // "tool.execute.before" with ({tool, sessionID, callID}, {args}), then execute), with no way to skip the call but to
  // throw; the thrown message becomes the call's error, which the model reads as its result. Only the refusal is thrown:
  // everything else runs under guard(). Sub-agent sessions are never refused. opencode's `invalid` stand-in for a malformed
  // call names the tool meant in its args ({tool, error}): a malformed file_tasks / add_task runs (the model sees its own
  // parse error, then how to file: tool.execute.after) and counts as a failed filing; a malformed call of another tool is
  // refused as that tool. The 3rd refusal / failed filing also cancels the started list (event list-cancelled): from the
  // next step on the session is in the no-list state (no block, the one-line tool texts, start_task_list declines).
  if (focus && (features.file_first || features.choice_gate || features.todo_before_write) && hooks.tool) {
    hooks["tool.execute.before"] = async (inp, out) => {
      const sid = inp && inp.sessionID;
      if (!sid || rec(sid).child) return;
      let verdict = null;
      guard("tool.before", () => {
        const s = peek(sid);
        if (!s) return;
        const at = { step: stepKey(sid), args: out && out.args };
        const late = inert && inp.tool === "invalid" && at.args && TASK_TOOLS.includes(at.args.tool) && unavailable(at.args);   // 0.4.4-c1: not a malformed filing
        verdict = (features.direct_path ? core.directGate(s, inp.tool, at) : null)   // 0.4.5: a direct request makes no file change
          || (features.choice_gate ? core.choiceGate(s, inp.tool, at) || core.todoFirstGate(s, inp.tool, at) : null)
          || (late ? null : core.fileFirstGate(s, inp.tool, at))   // v4.3-1: the choice first, then (single) the todo list first
          || (features.todo_before_write ? core.writeGate(s, inp.tool, at) : null);   // 0.4.4-cb3: the task's step list before its first change
        if (!verdict) {
          if (features.todo_before_write && inp.tool === "todowrite" && core.noteTodoWrite(s, at.args && at.args.todos)) save(sid);   // 0.4.4-cb3: it runs
          return;
        }
        if (verdict.pass) { save(sid); log({ session: sid, ...verdict.event }); verdict = null; return; }   // the first todowrite: it runs
        const r = verdict.failed || verdict;
        save(sid);
        log({ session: sid, ...r.event });
        if (r.cancel) log({ session: sid, ...r.cancel });
        if (verdict.decided) log({ session: sid, ...verdict.decided });
        if (verdict.done) log({ session: sid, ...verdict.done });
        if (verdict.failed && inp.callID) filingNotes.set(inp.callID, verdict.failed.note);
      });
      if (verdict && verdict.block) throw new Error(verdict.block);
    };
  }

  // v4.2 (leanTools): opencode 1.18.34 calls this for every tool on every step, before the step's other hooks, with only
  // the tool's id. Until the session has started a task list the task tools get one-line descriptions (the full ones are
  // what they are registered with). The session: the one main session this process has seen (`opencode run` serves one);
  // with more than one, which one this step is for is unknown, so the short texts (the task context carries the rules).
  let leanHook = null;
  if (focus && features.lean_tools && hooks.tool) {
    let ambiguous = false;
    const leanText = (id) => (features.choice_gate && LEAN_CHOICE[id]) || LEAN[id];   // v4.3-1: the list is started with start_multi_task
    leanHook = (inp, out) => {
      const id = inp && inp.toolID;
      if (!out || !Object.prototype.hasOwnProperty.call(LEAN, id) || !hooks.tool[id]) return;
      if (mains.size > 1) {
        if (!ambiguous) { ambiguous = true; log({ event: "lean-tools-ambiguous", sessions: mains.size }); }
        out.description = leanText(id);
        return;
      }
      const sid = mains.size === 1 ? mains.values().next().value : null;
      const s = sid ? peek(sid) : null;
      if (s && core.listStarted(s)) return;   // started: the registered (full) description
      out.description = leanText(id);
    };
  }
  // 0.4.4-c1 (as 4.3-4): descriptions only, and constant for the session: the task tools' are empty (their texts are in
  // start_multi_task's reply), bash's is the short one. One log line per text and process shows it never changed.
  const seenText = new Set(), unmatched = new Set();
  const constant = (id, out) => {
    if (features.hide_tools && Object.prototype.hasOwnProperty.call(LEAN, id) && hooks.tool && hooks.tool[id]) return "";
    if (!features.short_bash || id !== "bash") return null;
    const t = core.shortBash(out.description);
    if (t === null && !unmatched.has(id)) { unmatched.add(id); log({ event: "trim-unmatched", tool: id, chars: String(out.description || "").length }); }
    return t;
  };
  if (leanHook || hides || (focus && features.short_bash) || (features && features.plain_tool_desc)) {
    const PLAIN_DESC_PROP = {
      type: "string",
      description: "Short plain-English summary (1 brief phrase or sentence) of what this tool call does and why, shown to the user above the call.",
    };
    const isOptionalAstType = (t) => {
      if (!t || typeof t !== "object") return false;
      if (t._tag === "Union" && Array.isArray(t.types) && t.types.some((x) => x && x._tag === "Undefined")) return true;
      if (t.context && t.context.isOptional) return true;
      if (Array.isArray(t.encoding) && t.encoding.some((e) => e && e.to && isOptionalAstType(e.to))) return true;
      return false;
    };
    const astAnnotations = (ast) => {
      if (!ast || typeof ast !== "object") return {};
      const outA = {};
      const ann = ast.annotations || (Array.isArray(ast.encoding) && ast.encoding[0] && ast.encoding[0].to && ast.encoding[0].to.annotations);
      if (ann && typeof ann.description === "string") outA.description = ann.description;
      if (ann && ann.default !== undefined) outA.default = ann.default;
      return outA;
    };
    const astToJsonSchema = (ast) => {
      if (!ast || typeof ast !== "object") return {};
      const meta = astAnnotations(ast);
      switch (ast._tag) {
        case "String": return { type: "string", ...meta };
        case "Number": return { type: "number", ...meta };
        case "Boolean": return { type: "boolean", ...meta };
        case "Literal": return { enum: [ast.literal], ...meta };
        case "Enums": return { enum: Array.isArray(ast.enums) ? ast.enums.map((e) => e[1]) : [], ...meta };
        case "Arrays": {
          const itemAst = (ast.rest && ast.rest[0] && (ast.rest[0].type || ast.rest[0])) || (ast.elements && ast.elements[0] && (ast.elements[0].type || ast.elements[0])) || null;
          return { type: "array", items: itemAst ? astToJsonSchema(itemAst) : {}, ...meta };
        }
        case "Objects": {
          const props = {}, req = [];
          for (const ps of ast.propertySignatures || []) {
            props[ps.name] = astToJsonSchema(ps.type);
            if (!ps.isOptional && !isOptionalAstType(ps.type)) req.push(ps.name);
          }
          return { type: "object", properties: props, required: req, ...meta };
        }
        case "Union": {
          const types = (ast.types || []).filter((t) => t && t._tag !== "Undefined");
          if (types.length === 1) return { ...astToJsonSchema(types[0]), ...meta };
          if (types.length && types.every((t) => t._tag === "Literal")) return { enum: types.map((t) => t.literal), ...meta };
          return types.length ? { anyOf: types.map(astToJsonSchema), ...meta } : { ...meta };
        }
        case "Transformation":
        case "Refinement": return { ...astToJsonSchema(ast.from), ...meta };
        default: return { ...meta };
      }
    };
    const withPlainEnglishSchema = (out) => {
      let js = null;
      if (out.jsonSchema && typeof out.jsonSchema === "object") {
        js = { ...out.jsonSchema, properties: { ...(out.jsonSchema.properties || {}) }, required: Array.isArray(out.jsonSchema.required) ? [...out.jsonSchema.required] : [] };
      } else if (out.parameters && out.parameters.ast) {
        js = { $schema: "https://json-schema.org/draft/2020-12/schema", ...astToJsonSchema(out.parameters.ast) };
      }
      if (!js || typeof js !== "object") return;
      js.properties = { ...(js.properties || {}), plain_english_description: { ...PLAIN_DESC_PROP } };
      js.required = Array.isArray(js.required) ? [...js.required] : [];
      if (!js.required.includes("plain_english_description")) js.required.push("plain_english_description");
      out.jsonSchema = js;
    };
    hooks["tool.definition"] = async (inp, out) => guard("tool.definition", () => {
      const id = inp && inp.toolID;
      if (hides && id) registered.add(String(id));
      const t = focus && out && (features.hide_tools || features.short_bash) ? constant(id, out) : null;
      if (t !== null) {
        out.description = t;
        const sha = crypto.createHash("sha256").update(t).digest("hex").slice(0, 12);
        if (!seenText.has(id + sha)) { seenText.add(id + sha); log({ event: "tool-text", tool: id, chars: t.length, sha }); }
      } else if (leanHook) {
        leanHook(inp, out);
      }
      if (features && features.plain_tool_desc && out) {
        withPlainEnglishSchema(out);
      }
    });
  }
  if (focus && features.collected_close) {
    hooks["experimental.text.complete"] = async (inp, out) => guard("text.complete", () => {
      const sid = inp && inp.sessionID;
      if (!sid || rec(sid).child || !out || typeof out.text !== "string") return;
      const r = rec(sid);
      if (out.text.trim()) r.lastText = out.text;
      const s = peek(sid);
      if (!s) return;
      const res = core.collectOnImprove(s, out.text);
      if (res) {
        out.text = res.text;
        save(sid);
        log({ event: "collected-close", session: sid, chars: res.text.length });
      }
    });
  }
  return hooks;
};

// v4.2.2 (finalReport): finish_task's description and the two prose fields it takes (give_up_task takes both too)
const FINISH_REPORT = "Mark a task done. The next task then starts in a fresh conversation that shows the task list with each finished task's handoff, so put in the handoff what the remaining tasks need from this one. Put what the user should read about this task at the end in the report: the remaining tasks do not see it, and every task's report is shown again for the final summary once all tasks are closed. Returns the next task.";
const HANDOFF_REPORT = "For the remaining tasks, focused and terse: what you changed (the files and functions that matter for them, and how they connect), gotchas they need to know, and problems you found in the existing code and fixed. What was verified, how to test it and how the request's constraints were kept go in the report, not here.";
const REPORT_ARG = "For the user, who reads it at the end: what this task changed, as the user will see it, what was verified and how, how to test it, and how the request's constraints were kept. It is kept outside the conversation and not shown to the remaining tasks; once every task is closed, every task's report is shown for the final summary. If this task changed something an earlier task's report describes, say so here.";

// v4.2 (leanTools): the task tools' descriptions until a task list is started (the parameters are never changed)
const LEAN_CHOICE = Object.freeze({ file_tasks: "File the tasks for a task list started with start_multi_task. Returns the first task." });
const LEAN = Object.freeze({
  file_tasks: "File the tasks for a task list started with start_task_list. Returns the first task.",
  add_task: "Add one more task to the task list.",
  task_note: "Record a note for a task.",
  finish_task: "Mark a task done.",
  give_up_task: "Mark a task as one that cannot be done, with the reason.",
  list_tasks: "Show the task list.",
});

// task_note's description. v4.2: doneNotes -- notes are for progress while working, the completion summary goes in
// finish_task's handoff; notesAnyTask -- a note can go on a later task. Both off: 0.4.1's text.
function noteDescription(done, any, report = false) {
  const head = done
    ? "Record a progress note for a task while working: a finding, what you changed, what is left."
    : "Record a finding or a progress note for a task: what you found, what you changed, what is left.";
  return [head, "Notes are kept with the task list outside the conversation, so they are still there if the conversation is summarized.",
    ...(any ? ["A note can go on any task, including a later one: something learned now that a later task will need; it shows when that task starts."] : []),
    ...(done ? [`A note does not finish a task: when a task is finished, call finish_task, and put the completion summary in its handoff${report ? " and report" : ""}.`] : [])].join(" ");
}

// Tool argument schemas are plain JSON Schema: opencode 1.18 accepts them for plugin tools (every listed top-level
// property is required and nothing is validated, so core.js validates). No zod import keeps this a single
// dependency-free file. finish_task's summary may be empty (listed, so opencode shows it as required; core.js accepts
// it empty or missing). focus mode: finish_task takes the handoff instead of the summary (its one prose field) and
// give_up_task takes one beside the reason (shown as required; the model is asked to keep it focused and terse, with no
// length rule), and a tool call that changes the current task marks the boundary where the next task's conversation
// begins.
function tools({ stateFor, save, log, opts, focusHooks }) {
  const focus = !!focusHooks;
  const run = (ctx, fn) => {
    const sid = ctx && ctx.sessionID;
    if (!sid) return "Error: no session";
    if (focus) focusHooks.seeMain(sid);
    const s = stateFor(sid);
    const curBefore = focus ? (core.currentTask(s) || { id: 0 }).id : 0;
    const filedBefore = s.tasks.some((t) => !t.implicit);   // filing starts task 1 in the conversation it was filed in: no boundary (v4: nor over the request as task 1)
    let r;
    try { r = fn(s); } catch (e) { log({ event: "error", session: sid, error: String(e && e.stack || e).slice(0, 800) }); return "Error: " + String(e && e.message || e); }
    let b = null;
    if (focus && filedBefore && (core.currentTask(s) || { id: 0 }).id !== curBefore) {
      b = core.markBoundary(s, curBefore, { at: Date.now(), message: ctx.messageID || null, files: focusHooks.gitFiles(s), tool: true });
    }
    save(sid);
    if (r.event) log({ session: sid, ...r.event });
    for (const e of r.also || []) log({ session: sid, ...e });   // v4.2.1: a failed filing (and the cancellation it made)
    if (b) log({ event: "boundary", session: sid, n: b.n, task: b.task, by: "tool" });
    return r.output;
  };
  // 0.4.4-c2: whether this session's idle can carry step 2
  const closeOpts = (ctx) => (focus && focusHooks.features.two_step_close && ctx && ctx.sessionID ? { ...opts, followups: focusHooks.followups(ctx.sessionID) } : opts);
  const str = (description) => ({ type: "string", description });
  const id = { type: "integer", description: "The task's number in the task list." };
  // v4.2.2 (finalReport): the handoff is what the remaining tasks need; what the user reads at the end goes in the report
  const reporting = focus && !!focusHooks.features.final_report;
  const handoff = str(reporting ? HANDOFF_REPORT : focus && focusHooks.features.file_map
    ? "Where things are and what you changed, focused and terse: the files and functions that matter for the remaining tasks, how they connect, and any gotchas. No test-status report (the task list tracks status)."
    : "What the remaining tasks need to know from this one, focused and terse: files, functions or helpers you added or changed that they may use, commands that run the relevant tests, cautions.");
  const report = str(REPORT_ARG);
  const words = focus && !!focusHooks.features.request_words;   // v4: the request's own words (Kyle 11-25)
  const notes = focus && !!focusHooks.features.planner_notes;    // v4.1: an optional notes field per filed task (Kyle 11-25)
  // v4.2.1 (taskWording): the request's items are tasks (bugs, features, questions), not only problems
  const tw = focus && !!focusHooks.features.task_wording;
  const W = (problemText, taskText) => (tw ? taskText : problemText);
  const item = {
    type: "object",
    properties: {
      title: str(W("A short name for the problem.", "A short name for the task.")),
      details: str(words ? W("The request's own words about this problem.", "The request's own words about this task.") : focus
        ? "Everything from the request that matters for this problem, written out in full: symptoms, exact error messages and quoted text, expected behaviour, constraints, where to look, and which other task's change it depends on, if any."
        : "Everything from the request that matters for this problem, written out in full: symptoms, exact error messages and quoted text, expected behaviour, constraints, where to look."),
      ...(notes ? { notes: str(W("Optional. What you saw in the code for this problem: the files, functions and constraints that matter. Only what you saw in the code.",
        "Optional. What you saw in the code for this task: the files, functions and constraints that matter. Only what you saw in the code.")) } : {}),
    },
    required: ["title", "details"],   // notes (v4.1) stays optional
  };
  const NOTES_SENTENCE = notes ? " A task can also carry notes on what you saw in the code for it." : "";
  const fileArgs = (args) => args && args.tasks;
  // v4.2.1 (fileFirst): a file_tasks / add_task error while the list is started and nothing is filed is a failed filing:
  // the error stays, how to file (or, at the cancelling one, the no-list line) follows it
  const filing = (s, r, tool, sid) => {
    if (!focus || !focusHooks.features.file_first || !String(r.output).startsWith("Error")) return r;
    const f = core.fileFirstFailed(s, tool, "error", { step: focusHooks.stepKey(sid) });
    return f ? { ...r, output: `${r.output}\n\n${f.note}`, also: [f.event, ...(f.cancel ? [f.cancel] : [])] } : r;
  };
  // v4.2 (startGate): the one tool shown with its full text before any list; its result is the planning instructions
  // v4.3-1 (choiceGate): the two start tools in place of start_task_list; their descriptions are the v4.3 start-choice
  // trial's, verbatim. start_multi_task = start_task_list (its result, the started list); start_single_task = no list.
  const choosing = focus && !!focusHooks.features.start_gate && !!focusHooks.features.choice_gate;
  const choice = (which) => async (_args, ctx) => run(ctx, (s) => {
    const step = ctx && ctx.sessionID ? focusHooks.stepKey(ctx.sessionID) : undefined;
    const r = which === "direct" ? core.startDirect(s, { step }) : core.startChoice(s, which, { step });   // 0.4.5: start_direct
    // 0.4.4-c1 (hideTools): the reply that starts the list carries the six tools' full texts
    if (!focusHooks.features.hide_tools || ![r.event, ...(r.also || [])].some((e) => e && e.event === "started")) return r;
    return { ...r, output: `${r.output}\n\n${core.TASK_TOOLS_HEAD}\n${Object.keys(LEAN).map((k) => `- ${k}: ${table[k].description}`).join("\n")}` };
  });
  const start = choosing ? {
    start_multi_task: {
      description: "Call this before you start working when the user's request is multiple discrete tasks that can be split up and worked on sequentially.",
      args: {},
      execute: choice("multi"),
    },
    ...(focusHooks.features.direct_path ? { start_direct: {
      description: "Call this before you start working when the request needs no todo list and no task list: you answer it or look something up, with no change to any file. Calling start_single_task() later is how you make changes.",
      args: {},
      execute: choice("direct"),
    } } : {}),
    start_single_task: {
      description: "Call this before you start working when the user's request is one task (even if it may have many sub-tasks as you work towards completion).",
      args: {},
      execute: choice("single"),
    },
  } : focus && !!focusHooks.features.start_gate ? {
    start_task_list: {
      description: W("Start a task list for a request that contains more than one separate problem. Call it before you start working; it returns how to file the tasks.",
        "Start a task list for a request that contains more than one separate task. Call it before you start working; it returns how to file the tasks."),
      args: {},
      execute: async (_args, ctx) => run(ctx, (s) => core.startTaskList(s)),
    },
  } : {};
  const table = {
    ...start,
    file_tasks: {
      description: words && tw
        ? `Split the user's request into separate tasks, one for each separate task in the request, and keep them in a task list outside the conversation. Call it before starting work when the request contains more than one separate task. For each task, give a short title and the request's own words about that task.${NOTES_SENTENCE} List the tasks so that a task comes after any task it depends on. Returns the first task.`
        : words
        ? `Split the user's request into separate tasks, one per problem, and keep them in a task list outside the conversation. Call it before starting work when the request contains more than one separate problem. For each task, give a short title and the request's own words about that problem.${NOTES_SENTENCE} List the tasks so that a task comes after any task it depends on. Returns the first task.`
        : focus
        ? `Split the user's request into separate tasks, one per problem, and keep them in a task list outside the conversation. Call it before starting work when the request contains more than one separate problem. Write each task completely: every detail from the request that matters for it (symptoms, exact error text and quotes, expected behaviour, constraints, where to look), so it can be done from its own text alone.${NOTES_SENTENCE} List the tasks so that a task comes after any task it depends on. Returns the first task.`
        : "Split the user's request into separate tasks, one per problem, and keep them in a task list outside the conversation. Call it before starting work when the request contains more than one separate problem. Write each task completely: every detail from the request that matters for it (symptoms, exact error text and quotes, expected behaviour, constraints, where to look), so it can be done from its own text alone. Returns the first task.",
      args: {
        tasks: {
          type: "array",
          description: W("One entry per separate problem, in the order to work on them.", "One entry per separate task, in the order to work on them."),
          items: item,
        },
      },
      execute: focus
        ? async (args, ctx) => {
          const sid = ctx && ctx.sessionID;
          const known = sid ? stateFor(sid) : null;
          const at = {};
          const curNow = known ? core.currentTask(known) : null;
          if (known && (!known.tasks.some((t) => !t.implicit) || !curNow)) {     // about to file (v4: over the request as task 1, or a fresh turn batch)
            at.request = (curNow && curNow.implicit && curNow.details) || (!known.batch ? await focusHooks.firstRequest(sid) : undefined);
            at.git = focusHooks.gitStart();
            at.files = focusHooks.gitFiles({ git: at.git });
          }
          return run(ctx, (s) => {
            const r = core.fileTasks(s, fileArgs(args), at);
            if (!String(r.output).startsWith("Error")) {
              for (const [k, p] of focusHooks.takePending(sid)) core.noteFile(s, k, p);   // reads before filing: task 1's
              focusHooks.filed(sid, s);                                                    // v4.2: a plan-first planning phase ends
            }
            return filing(s, r, "file_tasks", sid);
          });
        }
        : async (args, ctx) => run(ctx, (s) => core.fileTasks(s, fileArgs(args))),
    },
    add_task: {
      description: (words
        ? W("Add one more task to the task list, for a separate problem found while working.", "Add one more task to the task list, for a separate task found while working.")
        : W("Add one more task to the task list, for a separate problem found while working. Write it as completely as file_tasks asks.",
          "Add one more task to the task list, for a separate task found while working. Write it as completely as file_tasks asks."))
        + (focusHooks && focusHooks.features.resume_frame ? " Work you find that should wait until the rest of the list is done goes here too: it is added to the end." : ""),
      args: {
        title: str(W("A short name for the problem.", "A short name for the task.")),
        details: str(words ? W("What the problem is.", "What the task is.") : W("Everything that matters for this problem, written out in full.", "Everything that matters for this task, written out in full.")),
      },
      execute: async (args, ctx) => {
        const sid = ctx && ctx.sessionID;
        const at = {};
        if (focus && sid) {                        // v4: the request (task 1) becomes a filed task: the git snapshot goes with it
          const known = stateFor(sid), cur = core.currentTask(known);
          if (cur && cur.implicit && !known.tasks.some((t) => !t.implicit)) { at.git = focusHooks.gitStart(); at.files = focusHooks.gitFiles({ git: at.git }); }
        }
        return run(ctx, (s) => {
          const r = core.addTask(s, args, at);
          if (focus && !String(r.output).startsWith("Error")) focusHooks.filed(sid, s);   // v4.2: a plan-first window ends
          return filing(s, r, "add_task", sid);
        });
      },
    },
    task_note: {
      description: noteDescription(focus && !!focusHooks.features.done_notes, focus && !!focusHooks.features.notes_any_task, focus && !!focusHooks.features.final_report),
      args: { id, text: str("The note.") },
      execute: async (args, ctx) => run(ctx, (s) => core.taskNote(s, args && args.id, args && args.text)),
    },
    finish_task: reporting
      ? {
        description: FINISH_REPORT,
        args: { id, handoff, report },
        execute: async (args, ctx) => run(ctx, (s) => core.finishTask(s, args && args.id, undefined, closeOpts(ctx), args && args.handoff, args && args.report)),
      }
      : focus
      ? {
        description: "Mark a task done. The next task then starts in a fresh conversation that shows the task list with each finished task's handoff, so put in the handoff what the remaining tasks need from this one. Returns the next task.",
        args: { id, handoff },
        execute: async (args, ctx) => run(ctx, (s) => core.finishTask(s, args && args.id, undefined, opts, args && args.handoff)),
      }
      : {
        description: "Mark a task done. Returns the next task.",
        args: { id, summary: str("Optional: a short note of what you changed. May be left empty.") },
        execute: async (args, ctx) => run(ctx, (s) => core.finishTask(s, args && args.id, args && args.summary, opts)),
      },
    give_up_task: reporting
      ? {
        description: "Mark a task as one that cannot be done, with the reason, a handoff for the remaining tasks and a report for the final summary. Returns the next task.",
        args: { id, reason: str("Why it cannot be done."), handoff, report },
        execute: async (args, ctx) => run(ctx, (s) => core.giveUpTask(s, args && args.id, args && args.reason, closeOpts(ctx), args && args.handoff, args && args.report)),
      }
      : focus
      ? {
        description: "Mark a task as one that cannot be done, with the reason and a handoff for the remaining tasks. Returns the next task.",
        args: { id, reason: str("Why it cannot be done."), handoff },
        execute: async (args, ctx) => run(ctx, (s) => core.giveUpTask(s, args && args.id, args && args.reason, opts, args && args.handoff)),
      }
      : {
        description: "Mark a task as one that cannot be done, with the reason. Returns the next task.",
        args: { id, reason: str("Why it cannot be done.") },
        execute: async (args, ctx) => run(ctx, (s) => core.giveUpTask(s, args && args.id, args && args.reason, opts)),
      },
    list_tasks: {
      description: "Show the task list with each task's status, and the current task in full.",
      args: {},
      execute: async (_args, ctx) => run(ctx, (s) => core.listTasks(s)),
    },
  };
  // 0.4.4-c1 (singleInert): outside a task list these tools answer one line; nothing is read into or written to the session's state
  if (focus && focusHooks.features.single_inert) {
    for (const k of Object.keys(LEAN)) {
      const real = table[k].execute;
      table[k].execute = async (args, ctx) => {
        const sid = ctx && ctx.sessionID;
        const line = core.inertReply(sid && !focusHooks.child(sid) ? focusHooks.peek(sid) : null, k, args && args.id);
        if (line === null) return real(args, ctx);
        log({ event: "inert-call", session: sid || null, tool: k });
        return line;
      };
    }
  }
  return table;
}
