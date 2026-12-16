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
import * as core from "./core.js";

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
