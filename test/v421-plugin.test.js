// 0.4.2.1 (v4.2.1) through the opencode adapter: taskWording (the request's items are tasks -- bugs, features, questions --
// in the one line, start_task_list's instructions and the tool texts; no planner-notes line in the instructions) and
// fileFirst (between start_task_list and a filed list every other tool call is refused through tool.execute.before; the
// 3rd refusal cancels the list: the no-list state, no re-arm for that request). Failing-first: OTD_IMPL=fixture runs these cases against
// the frozen 0.4.2 build (test/fixtures/opencode-task-driver-0.4.2.js), where they fail. Build 0.4.2-1 (how to file in every
// refusal, one strike per step, failed filings bounded, add_task before filing, a single task shown once):
// OTD_IMPL_FILE=<a 0.4.2.1 build> runs them against that build, where those cases fail.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { V422_OFF } from "./v4-off.mjs";   // 0.4.2-3: these cases pin 0.4.2-2 (v4.2.1) with finalReport off

const HERE = path.dirname(fileURLToPath(import.meta.url));
const IMPLS = process.env.OTD_IMPL === "fixture"
  ? { "0.4.2 fixture": path.join(HERE, "fixtures/opencode-task-driver-0.4.2.js") }
  : process.env.OTD_IMPL_FILE ? { [path.basename(process.env.OTD_IMPL_FILE)]: path.resolve(process.env.OTD_IMPL_FILE) }
  : { src: path.join(HERE, "../src/plugin.js"), dist: path.join(HERE, "../dist/opencode-task-driver.js") };
const SID = "ses_v421";
const REQUEST = "There are three problems:\n1. config.txt must read `limit = 10`.\n2. cache entries must expire after 60 s.\n3. page.txt needs `title: Home`.";
const TASKS = [{ title: "Task 1", details: "Details 1: ERR-1." }, { title: "Task 2", details: "Details 2: ERR-2." }, { title: "Task 3", details: "Details 3: ERR-3." }];
const PRE = "<task_planning>\nIf the request contains several separate tasks that can each be done on its own (for example several bugs to fix, features to build or questions to research), call start_task_list before you start on them. Otherwise just do the work or answer the request.\n</task_planning>";
const START_LINES = [
  "Call file_tasks now, before any other tool, with one task for each separate task in the request.",
  "Write each task out completely and losslessly: put every detail from the request that matters for that task into the task (what is wrong or wanted, exact error messages and quoted text, expected behaviour, constraints, names of files, functions or features and where to look), so that the task can be done later from its own text without re-reading the request. Do not shorten or summarize details away; when unsure whether a detail matters, include it.",
  "Things the request says about the same task belong in that one task's details; file separate tasks only for tasks the request presents as separate.",
  "Order the tasks so that a task comes after any task it depends on. If a task depends on a change made in another task (for example a button, a function or a field that the other task adds), say so in its details.",
  "If the request turns out to be a single task, file it as one task.",
  "After filing, work on the tasks one at a time, in order. Each task after the first starts in a fresh conversation that shows the request, the task list with what the earlier tasks handed off, the files changed so far, and the task itself.",
];
const HOW = "Call file_tasks with `tasks`, a list with one entry for each separate task in the request. Each entry has a short `title` and `details` that carry every detail the request gives for that task (what is wrong or wanted, exact error messages and quoted text, expected behaviour, constraints, files and where to look). A request that is a single task is filed as one entry.";
const BLOCKED = `Not run: the task list is started and its tasks are not filed yet, so no other tool runs until they are. ${HOW}`;
const AGAIN = `The task list is already started; the next step is to file its tasks. ${HOW}`;
const CANCELLED = "Not run: there is no task list for this request after all, so just do the work or answer the request. Make this call again to run it.";
const RETRY = `The tasks are not filed yet. ${HOW}`;
const CANCEL_NOTE = "There is no task list for this request after all: just do the work or answer the request.";
const NO_LIST = "No task list for this request: just do the work or answer the request.";
const BAD_JSON = "The tasks are not filed: file_tasks could not read this call's arguments because they are not valid JSON.";
const BAD_FIELDS = "The tasks are not filed: file_tasks could not read this call's arguments because a field is missing or has the wrong type.";
const START = "Start a task list for a request that contains more than one separate task. Call it before you start working; it returns how to file the tasks.";
const FEATURES = ["file-map", "test-rule", "requirements-check", "implicit-tasks", "compaction-anchor", "step-lists", "request-words", "planner-notes",
  "done-notes", "notes-any-task", "start-gate", "lean-tools", "interactive-answers", "typed-first-message", "task-wording", "file-first"];
const LEAK = /benchmark|harness|grading|hidden test/i;

async function make(file, opts = {}, dir = fs.mkdtempSync(path.join(os.tmpdir(), "otd-v421-")), client = { session: {} }) {
  delete process.env.OPENCODE_TASK_DRIVER;
  const mod = await import(pathToFileURL(file).href);
  const hooks = await mod.TaskDriver({ client, directory: "/nonexistent-dir" }, { dir, delivery: "file", ...V422_OFF, ...opts });
  return { hooks, dir };
}
const ev = (type, properties) => ({ event: { type, properties } });
const ctx = (sid = SID, messageID = "msg_tool") => ({ sessionID: sid, messageID, agent: "build" });
const events = (dir) => fs.readFileSync(path.join(dir, ".events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
const stateOf = (dir, sid = SID) => JSON.parse(fs.readFileSync(path.join(dir, sid + ".json"), "utf8"));
const say = (hooks, text, sid = SID) => hooks["chat.message"]({ sessionID: sid, agent: "build", model: { providerID: "p", modelID: "m" } }, { message: {}, parts: [{ type: "text", text }] });
async function request(hooks, sid = SID) {
  await hooks["experimental.chat.messages.transform"]({}, { messages: [{ info: { id: "msg_x", sessionID: sid, role: "user", time: { created: 4e12 } }, parts: [{ id: "px", type: "text", text: "go" }] }] });
  const out = { system: ["You are opencode, an interactive CLI tool."] };
  await hooks["experimental.chat.system.transform"]({ sessionID: sid, model: {} }, out);
  return out.system;
}
async function definitions(hooks) {
  const out = {};
  for (const [id, t] of Object.entries(hooks.tool)) {
    const d = { description: t.description, parameters: t.args };
    if (hooks["tool.definition"]) await hooks["tool.definition"]({ toolID: id }, d);
    out[id] = { d: d.description, a: t.args };
  }
  return out;
}
// one model request of the session (opencode 1.18.34 runs messages.transform once per request): the calls after it are that step's
async function step(hooks, sid = SID) {
  await hooks["experimental.chat.messages.transform"]({}, { messages: [{ info: { id: "msg_x", sessionID: sid, role: "user", time: { created: 4e12 } }, parts: [{ id: "px", type: "text", text: "go" }] }] });
}
// what opencode 1.18.34 does before a tool's execute: trigger tool.execute.before({tool, sessionID, callID}, {args}); a throw is the
// call's error. Each call is its own step (a response with one call) unless `same` (a call made in parallel with the one before).
let calls = 0;
async function before(hooks, tool, sid = SID, { args = {}, same = false } = {}) {
  if (!same) await step(hooks, sid);
  const callID = `call_${++calls}`;
  if (!hooks["tool.execute.before"]) return { ran: true, callID };
  try { await hooks["tool.execute.before"]({ tool, sessionID: sid, callID }, { args }); return { ran: true, callID }; }
  catch (e) { return { ran: false, error: e instanceof Error ? e.message : String(e) }; }
}
const ran = (r) => ({ ran: r.ran, ...(r.error ? { error: r.error } : {}) });
// opencode's `invalid` stand-in for a malformed call: before, its execute (opencode's own error as the output), after
async function invalid(hooks, meant, error = "JSON Parse error: Unterminated string", sid = SID) {
  const b = await before(hooks, "invalid", sid, { args: { tool: meant, error } });
  if (!b.ran) return b;
  const out = { title: "Invalid Tool", output: `The arguments provided to the tool are invalid: ${error}`, metadata: {} };
  if (hooks["tool.execute.after"]) await hooks["tool.execute.after"]({ tool: "invalid", sessionID: sid, callID: b.callID, args: { tool: meant, error } }, out);
  return { ran: true, output: out.output };
}

for (const [impl, file] of Object.entries(IMPLS)) {
  test(`[${impl}] v4.2.1 is the default focus: 0.4.2's features + task-wording + file-first, and the tool.execute.before hook`, async () => {
    const { hooks, dir } = await make(file);
    const loaded = events(dir)[0];
    assert.equal(loaded.version, process.env.OTD_IMPL || process.env.OTD_IMPL_FILE ? loaded.version : "0.4.3-2"); assert.equal(loaded.mode, "focus");
    assert.deepEqual(loaded.features, FEATURES);
    assert.equal(typeof hooks["tool.execute.before"], "function");
    assert.equal(hooks.tool.start_task_list.description, START);
  });

  test(`[${impl}] task wording: the one line before a list, start_task_list's instructions (no planner-notes line), the tool texts`, async () => {
    const { hooks, dir } = await make(file);
    await say(hooks, REQUEST);
    const pre = await request(hooks);
    assert.deepEqual(pre, [`You are opencode, an interactive CLI tool.\n\n${PRE}`]);
    const r = await hooks.tool.start_task_list.execute({}, ctx());
    assert.equal(r, ["Task list started.", ...START_LINES].join("\n"));
    assert.doesNotMatch(r, /A task can also carry notes on what you saw in the code/);
    const sys = await request(hooks);
    assert.deepEqual(sys, [`You are opencode, an interactive CLI tool.\n\n${["<task_planning>", ...START_LINES, "</task_planning>"].join("\n")}`]);
    const defs = await definitions(hooks);       // started: the full texts
    const all = JSON.stringify(defs);
    assert.doesNotMatch(all, /problem/i, "no tool text calls the request's items problems");
    assert.doesNotMatch(all, LEAK);
    assert.equal(defs.file_tasks.d, "Split the user's request into separate tasks, one for each separate task in the request, and keep them in a task list outside the conversation. Call it before starting work when the request contains more than one separate task. For each task, give a short title and the request's own words about that task. A task can also carry notes on what you saw in the code for it. List the tasks so that a task comes after any task it depends on. Returns the first task.");
    assert.equal(defs.file_tasks.a.tasks.description, "One entry per separate task, in the order to work on them.");
    assert.equal(defs.file_tasks.a.tasks.items.properties.title.description, "A short name for the task.");
    assert.equal(defs.file_tasks.a.tasks.items.properties.details.description, "The request's own words about this task.");
    assert.ok(defs.file_tasks.a.tasks.items.properties.notes, "file_tasks keeps its optional notes field");
    assert.deepEqual(defs.file_tasks.a.tasks.items.required, ["title", "details"]);
    assert.equal(defs.add_task.d, "Add one more task to the task list, for a separate task found while working.");
    assert.equal(defs.add_task.a.details.description, "What the task is.");
    await hooks.tool.file_tasks.execute({ tasks: TASKS }, ctx());
    const work = (await request(hooks))[0];
    assert.match(work, /add_task if you find another separate task, and list_tasks/);
    assert.doesNotMatch(work.slice(work.indexOf("</request>")), /problem/i, "the driver's own lines (the request itself says problems)");
    assert.doesNotMatch(JSON.stringify(events(dir)), LEAK);
  });

  test(`[${impl}] file first: after start_task_list every other tool is refused with the text, until file_tasks files the list`, async () => {
    const { hooks, dir } = await make(file);
    await say(hooks, REQUEST);
    assert.deepEqual(ran(await before(hooks, "bash")), { ran: true }, "before start_task_list nothing is refused");
    assert.deepEqual(ran(await before(hooks, "read")), { ran: true });
    await hooks.tool.start_task_list.execute({}, ctx());
    assert.deepEqual(await before(hooks, "read"), { ran: false, error: BLOCKED });
    for (const t of ["file_tasks", "list_tasks", "add_task"]) assert.deepEqual(ran(await before(hooks, t)), { ran: true }, t);
    assert.deepEqual(await before(hooks, "start_task_list"), { ran: false, error: AGAIN }, "starting again: how to file (it counts)");
    const blocks = events(dir).filter((e) => e.event === "blocked");
    assert.deepEqual(blocks.map((e) => [e.session, e.tool, e.n]), [[SID, "read", 1], [SID, "start_task_list", 2]]);
    const ff = stateOf(dir).file_first;
    assert.deepEqual([ff.blocked, ff.round, ff.failed, ff.failed_round, ff.blocked_tools, ff.cancelled], [2, 2, 0, 0, ["read", "start_task_list"], null]);
    assert.ok(!events(dir).some((e) => e.event === "error"), "a refusal is not an error of the plugin");
    const filed = await hooks.tool.file_tasks.execute({ tasks: TASKS }, ctx());
    assert.ok(filed.startsWith("Filed 3 tasks:"), filed);
    for (const t of ["bash", "read", "edit", "todowrite", "task_note", "invalid"]) assert.deepEqual(ran(await before(hooks, t)), { ran: true }, `filed: ${t} runs`);
    assert.equal(events(dir).filter((e) => e.event === "blocked").length, 2);
  });

  test(`[${impl}] file first: add_task files the list too; a sub-agent session and a session that never started are never refused`, async () => {
    const a = await make(file);
    await say(a.hooks, REQUEST);
    await a.hooks.tool.start_task_list.execute({}, ctx());
    assert.equal((await before(a.hooks, "grep")).ran, false);
    const added = await a.hooks.tool.add_task.execute({ title: "Another", details: "Another thing." }, ctx());
    assert.equal(added, "Added task 1 of 1: Another. It is now the current task. If the request has other separate tasks, add each of them with add_task before you start on this one.");
    assert.deepEqual(stateOf(a.dir).tasks.map((t) => [t.id, t.title, !!t.implicit]), [[1, "Another", false]], "the added task took over from the request");
    assert.equal(stateOf(a.dir).request, REQUEST);
    assert.deepEqual(ran(await before(a.hooks, "grep")), { ran: true });
    const b = await make(file);
    await say(b.hooks, REQUEST);
    await b.hooks.tool.start_task_list.execute({}, ctx());
    await b.hooks.event(ev("session.created", { info: { id: "ses_child", parentID: SID } }));
    await say(b.hooks, "sub-agent prompt", "ses_child");
    assert.deepEqual(ran(await before(b.hooks, "bash", "ses_child")), { ran: true });
    const c = await make(file);
    await say(c.hooks, "config.txt must read `limit = 10`.");
    for (let i = 0; i < 6; i++) assert.deepEqual(ran(await before(c.hooks, "bash")), { ran: true }, "single request, no list started");
    assert.ok(!fs.readFileSync(path.join(c.dir, ".events.jsonl"), "utf8").includes('"blocked"'));
  });

  test(`[${impl}] deadlock guard: the third refusal cancels the list; the request is worked in the no-list state, no re-arm`, async () => {
    const { hooks, dir } = await make(file);
    await say(hooks, REQUEST);
    const lean = await definitions(hooks);
    await hooks.tool.start_task_list.execute({}, ctx());
    for (let i = 1; i <= 2; i++) assert.deepEqual(await before(hooks, "bash"), { ran: false, error: BLOCKED }, `call ${i}`);
    assert.deepEqual(await before(hooks, "bash"), { ran: false, error: CANCELLED }, "the third: the list is gone, make the call again");
    assert.deepEqual(ran(await before(hooks, "bash")), { ran: true }, "the fourth runs");
    const s = stateOf(dir);
    assert.deepEqual([s.tasks.length, s.tasks[0].implicit, s.tasks[0].details, s.tasks[0].status], [1, true, REQUEST, "open"], "nothing filed: the request is task 1");
    assert.equal(s.started, null);
    assert.deepEqual([s.file_first.blocked, s.file_first.cancelled.blocked, s.file_first.cancelled.task, s.file_first.cancelled.via, s.file_first.cancelled.why], [3, 3, 1, "start_task_list", "refused"]);
    const cancels = events(dir).filter((e) => e.event === "list-cancelled");
    assert.deepEqual(cancels.map((e) => [e.session, e.why, e.blocked, e.failed, e.task]), [[SID, "refused", 3, 0, 1]]);
    assert.deepEqual(events(dir).filter((e) => e.event === "blocked").map((e) => e.n), [1, 2, 3]);
    assert.equal(events(dir).findIndex((e) => e.event === "list-cancelled"), events(dir).findIndex((e) => e.event === "blocked" && e.n === 3) + 1, "logged right after the 3rd refusal");
    for (let i = 0; i < 5; i++) assert.deepEqual(ran(await before(hooks, "edit")), { ran: true }, "work goes on");
    assert.deepEqual(await request(hooks), ["You are opencode, an interactive CLI tool."], "the normal prompt: nothing added");
    assert.deepEqual(await definitions(hooks), lean, "the one-line tool texts again");
    assert.deepEqual(ran(await before(hooks, "start_task_list")), { ran: true });
    assert.equal(await hooks.tool.start_task_list.execute({}, ctx()), NO_LIST);
    assert.equal(stateOf(dir).started, null, "not re-armed");
    assert.deepEqual(ran(await before(hooks, "bash")), { ran: true });
    assert.deepEqual(await request(hooks), ["You are opencode, an interactive CLI tool."]);
    assert.ok(!events(dir).some((e) => e.event === "error"));
  });

  test(`[${impl}] deadlock guard: the count and the cancellation are kept in the state file, across opencode processes`, async () => {
    const one = await make(file);
    await say(one.hooks, REQUEST);
    await one.hooks.tool.start_task_list.execute({}, ctx());
    assert.equal((await before(one.hooks, "bash")).ran, false);
    assert.equal((await before(one.hooks, "read")).ran, false);
    const two = await make(file, {}, one.dir);         // the next `opencode run --session` turn
    assert.deepEqual(await before(two.hooks, "glob"), { ran: false, error: CANCELLED });
    assert.deepEqual(ran(await before(two.hooks, "glob")), { ran: true });
    const three = await make(file, {}, one.dir);
    assert.deepEqual(ran(await before(three.hooks, "bash")), { ran: true });
    assert.deepEqual(await request(three.hooks), ["You are opencode, an interactive CLI tool."]);
    assert.equal(stateOf(one.dir).file_first.cancelled.blocked, 3);
  });

  test(`[${impl}] fileFirst off: nothing is refused (no hook); taskWording off: 0.4.2's texts`, async () => {
    const off = await make(file, { fileFirst: false });
    assert.equal(off.hooks["tool.execute.before"], undefined);
    assert.ok(!events(off.dir)[0].features.includes("file-first"));
    const w = await make(file, { taskWording: false });
    await say(w.hooks, REQUEST);
    assert.match((await request(w.hooks))[0], /If the user's request contains more than one separate problem/);
    const r = await w.hooks.tool.start_task_list.execute({}, ctx());
    assert.ok(r.startsWith("Task list started.\nCall file_tasks now, with one task per separate problem in the request."), r);
    assert.match(r, /A task can also carry notes on what you saw in the code for it/);
    assert.equal((await before(w.hooks, "bash")).ran, false, "fileFirst still on");
  });

  test(`[${impl}] one strike per step: a response of four parallel calls is refused once, not cancelled (some servers batch 2-4 calls per response)`, async () => {
    const { hooks, dir } = await make(file);
    await say(hooks, REQUEST);
    await hooks.tool.start_task_list.execute({}, ctx());
    const first = await before(hooks, "glob");
    const rest = [await before(hooks, "read", SID, { same: true }), await before(hooks, "read", SID, { same: true }), await before(hooks, "read", SID, { same: true })];
    assert.deepEqual([first, ...rest].map(ran), Array(4).fill({ ran: false, error: BLOCKED }), "every call of the response is refused, with how to file");
    assert.deepEqual(events(dir).filter((e) => e.event === "blocked").map((e) => [e.tool, e.n, !!e.same_step]), [["glob", 1, false], ["read", 1, true], ["read", 1, true], ["read", 1, true]]);
    assert.ok(!events(dir).some((e) => e.event === "list-cancelled"));
    assert.ok(stateOf(dir).started, "still started");
    assert.equal((await before(hooks, "read")).error, BLOCKED, "the next response: strike 2");
    assert.equal((await before(hooks, "read")).error, CANCELLED, "strike 3");
  });

  test(`[${impl}] a malformed file_tasks runs with opencode's own error, then how to file; the 3rd failed filing cancels the list`, async () => {
    const { hooks, dir } = await make(file);
    await say(hooks, REQUEST);
    await hooks.tool.start_task_list.execute({}, ctx());
    const one = await invalid(hooks, "file_tasks");
    assert.deepEqual(one, { ran: true, output: `The arguments provided to the tool are invalid: JSON Parse error: Unterminated string\n\n${BAD_JSON}\n\n${HOW}` }, "why in plain words, then how");
    await step(hooks);
    const err = await hooks.tool.file_tasks.execute({ tasks: [] }, ctx());   // parseable, but no tasks: the driver's own error
    assert.equal(err, `Error: tasks must be a non-empty list of {title, details} objects\n\n${RETRY}`);
    assert.ok(stateOf(dir).started, "two failed filings: still started");
    const three = await invalid(hooks, "add_task", "Invalid input: expected string, received undefined");
    assert.deepEqual(three, { ran: true, output: `The arguments provided to the tool are invalid: Invalid input: expected string, received undefined\n\n${BAD_FIELDS} ${CANCEL_NOTE}` });
    const ev = events(dir);
    assert.deepEqual(ev.filter((e) => e.event === "filing-failed").map((e) => [e.tool, e.why, e.n]), [["file_tasks", "malformed", 1], ["file_tasks", "error", 2], ["add_task", "malformed", 3]]);
    assert.deepEqual(ev.filter((e) => e.event === "list-cancelled").map((e) => [e.why, e.blocked, e.failed, e.task]), [["failed", 0, 3, 1]]);
    assert.ok(!ev.some((e) => e.event === "blocked" || e.event === "error"));
    const s = stateOf(dir);
    assert.deepEqual([s.started, s.file_first.failed, s.file_first.failed_round, s.file_first.cancelled.why], [null, 3, 3, "failed"]);
    assert.deepEqual(await invalid(hooks, "file_tasks"), { ran: true, output: "The arguments provided to the tool are invalid: JSON Parse error: Unterminated string" }, "after the cancel: opencode's error alone");
    assert.deepEqual(await request(hooks), ["You are opencode, an interactive CLI tool."]);
    const filed = await hooks.tool.file_tasks.execute({ tasks: TASKS }, ctx());
    assert.ok(filed.startsWith("Filed 3 tasks:"), "the model may still file after the cancel");
  });

  test(`[${impl}] every refusal and failed-filing reply describes the call in words: no example call, no placeholder to copy`, async () => {
    const { hooks } = await make(file);
    await say(hooks, REQUEST);
    await hooks.tool.start_task_list.execute({}, ctx());
    const texts = [(await before(hooks, "read")).error, (await before(hooks, "start_task_list")).error, (await invalid(hooks, "file_tasks")).output];
    await step(hooks);
    texts.push(await hooks.tool.file_tasks.execute({ tasks: [{ title: "A", details: " " }] }, ctx()));
    assert.match(texts[3], /^Error: task 1 \("A"\) has no details: write out everything from the request that matters for it\n\nThe tasks are not filed yet\. /, "why, then how");
    for (const t of texts) {
      assert.match(t, /Call file_tasks with `tasks`, a list with one entry for each separate task in the request\./);
      assert.doesNotMatch(t.replace(/^The arguments provided[^\n]*\n\n/, ""), /\.\.\.|[{}\[\]]|shape|example/i);
    }
  });

  test(`[${impl}] a malformed call of another tool is refused as that tool (a refusal, not a failed filing)`, async () => {
    const { hooks, dir } = await make(file);
    await say(hooks, REQUEST);
    await hooks.tool.start_task_list.execute({}, ctx());
    assert.deepEqual(await invalid(hooks, "bash"), { ran: false, error: BLOCKED });
    assert.deepEqual(events(dir).filter((e) => e.event === "blocked").map((e) => [e.tool, e.n]), [["invalid:bash", 1]]);
  });

  test(`[${impl}] a request filed as a single task: the task context shows it once (the request, a pointer under the title)`, async () => {
    const { hooks } = await make(file);
    const one = "config.txt must read `limit = 10`; requests over 5 fail with \"429 Too Many Requests\".";
    await say(hooks, one);
    await hooks.tool.start_task_list.execute({}, ctx());
    await hooks.tool.file_tasks.execute({ tasks: [{ title: "Raise the limit", details: "config.txt must read `limit = 10`." }] }, ctx());
    const [sys] = await request(hooks);
    assert.equal(sys.split("config.txt must read `limit = 10`").length, 2, "the request's words once");
    assert.ok(sys.includes(`We received the request below. It is worked as a single task: task 1 in the list after it.\n\n<request>\n${one}\n</request>`), sys);
    assert.ok(sys.includes("The current task is task 1 of 1: Raise the limit\n\nThis task is the request above, in full."), sys);
    assert.doesNotMatch(sys, /the parts of it outside the current task are separate tasks/);
  });
}
