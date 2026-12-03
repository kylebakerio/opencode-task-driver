// 0.4.0 (v4) through the opencode adapter: the request becomes task 1 at chat.message (state saved from the first message),
// new messages become tasks (the plugin's own follow-ups, continue texts and opencode's synthetic messages do not), the
// todo list is mirrored per task, the compaction anchor (summarizer prompt; the view after a summary; never the
// summarizer's own view), filing over the implicit task, and the tool texts.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { V41_OFF } from "./v4-off.mjs";   // 0.4.1: these checks pin 0.4.0's focus; plannerNotes off (test/v41-compat.test.js)

const IMPLS = { src: "../src/plugin.js", dist: "../dist/opencode-task-driver.js" };
const SID = "ses_v4p";
const REQUEST = "The importer drops the last row of every CSV.\nIt must keep it, and the row count in the log must match.";
const T = (n) => ({ title: `Problem ${n}`, details: `Details ${n}: ERR-${n}` });
const STOP_ASK = "Continue if you have next steps, or stop and ask for clarification if you are unsure how to proceed.";
const CONT = "Please continue the work on your own according to your own best judgement, I'll come back to check your work when you're done.";
const KYLE_FILE_TASKS = "Split the user's request into separate tasks, one per problem, and keep them in a task list outside the conversation. Call it before starting work when the request contains more than one separate problem. For each task, give a short title and the request's own words about that problem. List the tasks so that a task comes after any task it depends on. Returns the first task.";
const KYLE_DETAILS = "The request's own words about this problem.";

async function make(impl, { opts = {}, directory = "/nonexistent-dir", messages = null, delivery = "file" } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "otd-v4-"));
  const sent = [];
  const client = { session: {
    promptAsync: async (req) => { sent.push(req); return { data: undefined }; },
    ...(messages ? { messages: async () => ({ data: messages }) } : {}),
  } };
  delete process.env.OPENCODE_TASK_DRIVER;
  const mod = await import(IMPLS[impl]);
  const hooks = await mod.TaskDriver({ client, directory }, { dir, delivery, ...V41_OFF, ...opts });
  return { hooks, dir, sent };
}
const ev = (type, properties) => ({ event: { type, properties } });
const ctx = (messageID = "msg_tool", sessionID = SID) => ({ sessionID, messageID, agent: "build" });
const stateOf = (dir, sid = SID) => JSON.parse(fs.readFileSync(path.join(dir, sid + ".json"), "utf8"));
const hasState = (dir, sid = SID) => fs.existsSync(path.join(dir, sid + ".json"));
const events = (dir) => fs.readFileSync(path.join(dir, ".events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
const say = (hooks, text, extra = {}, sid = SID) => hooks["chat.message"]({ sessionID: sid, agent: "build", model: { providerID: "p", modelID: "m" } }, { message: {}, parts: [{ type: "text", text, ...extra }] });
const msg = (id, role, created, text, extra = {}) => ({ info: { id, sessionID: SID, role, time: { created }, ...extra }, parts: [{ id: id + "-p", type: "text", text }] });
async function request(hooks, msgs, sid = SID) {
  await hooks["experimental.chat.messages.transform"]({}, { messages: msgs });
  const out = { system: ["You are opencode, an interactive CLI tool."] };
  await hooks["experimental.chat.system.transform"]({ sessionID: sid, model: {} }, out);
  return { msgs, system: out.system };
}
async function idle(hooks, sid = SID) {
  await hooks.event(ev("session.status", { sessionID: sid, status: { type: "busy" } }));
  await hooks.event(ev("message.updated", { info: { role: "assistant", sessionID: sid, finish: "stop", time: { created: 1, completed: 2 } } }));
  await hooks.event(ev("session.status", { sessionID: sid, status: { type: "idle" } }));
  await hooks.event(ev("session.idle", { sessionID: sid }));
  await new Promise((r) => setImmediate(r));
}
const todo = (hooks, ...st) => hooks.event(ev("todo.updated", { sessionID: SID, todos: st.map((status, i) => ({ id: `t${i}`, content: `step ${i + 1}`, status, priority: "high" })) }));
const afterCompaction = (tail = []) => [
  { info: { id: "msg_c", sessionID: SID, role: "user", time: { created: 100 } }, parts: [{ id: "pc", type: "compaction", auto: true }] },
  { info: { id: "msg_s", sessionID: SID, role: "assistant", time: { created: 101 }, summary: true, parentID: "msg_c" }, parts: [{ id: "ps", type: "text", text: "## Task checklist\n- [in progress] keep the last row\n\n## Objective\n- x" }] },
  { info: { id: "msg_k", sessionID: SID, role: "user", time: { created: 102 } }, parts: [{ id: "pk", type: "text", text: STOP_ASK, synthetic: true, metadata: { compaction_continue: true } }] },
  ...tail,
];
function gitRepo() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "otd-v4git-"));
  const g = (...a) => spawnSync("git", a, { cwd: d, encoding: "utf8" });
  g("init", "-q"); fs.writeFileSync(path.join(d, "a.txt"), "one\n"); g("add", "-A"); g("-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-qm", "base");
  return d;
}

for (const impl of Object.keys(IMPLS)) {
  test(`[${impl}] v4 (0.4.1 with plannerNotes off): its features are on, the tool texts are the request's-own-words wording`, async () => {
    const { hooks, dir } = await make(impl);
    const loaded = events(dir)[0];
    assert.equal(loaded.version, "0.4.3-2"); assert.equal(loaded.mode, "focus");   // 0.4.3-2's build (plannerNotes and the v4.2 options off: 0.4.0's focus)
    assert.deepEqual(loaded.features, ["file-map", "test-rule", "requirements-check", "implicit-tasks", "compaction-anchor", "step-lists", "request-words"]);
    assert.equal(hooks.tool.file_tasks.description, KYLE_FILE_TASKS);
    assert.equal(hooks.tool.file_tasks.args.tasks.items.properties.details.description, KYLE_DETAILS);
    assert.equal(hooks.tool.add_task.description, "Add one more task to the task list, for a separate problem found while working.");
    assert.equal(hooks.tool.add_task.args.details.description, "What the problem is.");
    // the handoff: 0.3.2's file-map wording (facts only, no "none")
    assert.equal(hooks.tool.finish_task.args.handoff.description, "Where things are and what you changed, focused and terse: the files and functions that matter for the remaining tasks, how they connect, and any gotchas. No test-status report (the task list tracks status).");
    const all = JSON.stringify(Object.fromEntries(Object.entries(hooks.tool).map(([k, t]) => [k, { d: t.description, a: t.args }])));
    assert.doesNotMatch(all, /losslessly|completely|written out in full|\bnone\b/i);
    assert.doesNotMatch(all, /plugin|opencode|task.driver|\bdriver\b|state file|follow-up|nudge|benchmark/i);
    // switched off, each text is 0.3.2's
    const off = await make(impl, { opts: { requestWords: false } });
    assert.match(off.hooks.tool.file_tasks.description, /Write each task completely/);
    assert.equal(off.hooks.tool.add_task.description, "Add one more task to the task list, for a separate problem found while working. Write it as completely as file_tasks asks.");
  });

  test(`[${impl}] the first message is task 1 (state saved at once); the planning block rides in the one system message`, async () => {
    const { hooks, dir } = await make(impl);
    await say(hooks, `"${REQUEST.replace(/"/g, '\\"')}"`);                 // as `opencode run` stores it
    const s = stateOf(dir);
    assert.deepEqual(s.tasks.map((t) => [t.id, t.implicit, t.status, t.details]), [[1, true, "open", REQUEST]]);
    assert.ok(events(dir).some((e) => e.event === "implicit-task" && e.id === 1 && e.session === SID));
    const r = await request(hooks, [msg("msg_u0", "user", 1, REQUEST)]);
    assert.equal(r.system.length, 1);
    assert.ok(r.system[0].startsWith("You are opencode, an interactive CLI tool.\n\n<task_planning>\n"));
    assert.ok(r.system[0].endsWith("For work with several steps, keep a short step list in the todo list (todowrite) and update it as you go.\n</task_planning>"));
    assert.equal(r.msgs.length, 1, "the conversation is not changed");
    assert.equal((await request(hooks, [msg("msg_u0", "user", 1, REQUEST)])).system[0], r.system[0], "byte-stable");
  });

  test(`[${impl}] what is not a new task: the plugin's own follow-up, continue texts, opencode's synthetic turns, sub-agents`, async () => {
    const { hooks, dir } = await make(impl, { opts: { continueTexts: [CONT] } });
    await say(hooks, REQUEST);
    await todo(hooks, "completed", "pending");
    await idle(hooks);
    const p = stateOf(dir).pending;
    assert.equal(p.kind, "steps");
    await say(hooks, `"${p.text}"`);                                        // the follow-up arrives (opencode run quoting)
    let s = stateOf(dir);
    assert.equal(s.delivered, 1); assert.equal(s.tasks.length, 1);
    await say(hooks, CONT);
    await say(hooks, STOP_ASK);
    await hooks["chat.message"]({ sessionID: SID }, { message: {}, parts: [{ type: "text", text: "Continue with the task.", synthetic: true }] });
    await hooks["chat.message"]({ sessionID: SID }, { message: {}, parts: [{ type: "compaction", auto: false }] });
    await say(hooks, "(The original task is repeated below; continue working on it.)\n\n" + REQUEST);
    s = stateOf(dir);
    assert.equal(s.tasks.length, 1);
    assert.equal(events(dir).filter((e) => e.event === "continued").length, 3);
    await hooks.event(ev("session.created", { info: { id: "ses_child", parentID: SID } }));
    await say(hooks, "sub-agent prompt", {}, "ses_child");
    assert.ok(!hasState(dir, "ses_child"));
    // a different message: task 2 (a pending follow-up it replaces counts as superseded)
    await idle(hooks);
    await say(hooks, "Now make the log line say how many rows were skipped.");
    s = stateOf(dir);
    assert.deepEqual(s.tasks.map((t) => [t.id, t.status]), [[1, "done"], [2, "open"]]);
  });

  test(`[${impl}] steps: todo.updated is mirrored into the current task; one follow-up per task at most`, async () => {
    const { hooks, dir } = await make(impl);
    await say(hooks, REQUEST);
    await todo(hooks, "completed", "in_progress", "pending");
    assert.deepEqual(stateOf(dir).tasks[0].steps.map((x) => x.status), ["completed", "in_progress", "pending"]);
    await idle(hooks);
    let s = stateOf(dir);
    assert.equal(s.pending.kind, "steps"); assert.equal(s.pending.task, 1);
    assert.equal(s.pending.text, "Your todo list still has open items:\n- [in_progress] step 2\n- [pending] step 3\n\nContinue working on them. If an item is already done or no longer needed, update the todo list to say so.");
    await say(hooks, s.pending.text);
    await idle(hooks);
    s = stateOf(dir);
    assert.equal(s.pending, null); assert.equal(s.prompts, 1);
    const fu = events(dir).filter((e) => e.event === "followup");
    assert.deepEqual(fu.map((e) => [e.kind, e.task]), [["steps", 1]]);
  });

  test(`[${impl}] steps follow-ups are sent by the plugin itself under delivery "prompt"`, async () => {
    const { hooks, sent } = await make(impl, { delivery: "prompt" });
    await say(hooks, REQUEST);
    await todo(hooks, "pending");
    await idle(hooks);
    assert.equal(sent.length, 1); assert.match(sent[0].body.parts[0].text, /^Your todo list still has open items:\n- \[pending\] step 1/);
  });

  test(`[${impl}] compaction: the summarizer gets the checklist ask for the current task (opencode's template, or our own prompt)`, async () => {
    const { hooks, dir } = await make(impl);
    await say(hooks, REQUEST);
    await todo(hooks, "in_progress");
    const out = { context: [], prompt: undefined };
    await hooks["experimental.session.compacting"]({ sessionID: SID }, out);
    assert.equal(out.prompt, undefined);
    assert.equal(out.context.length, 1, "no task-list context for an implicit task");
    assert.ok(out.context[0].startsWith('Additional requirement for this summary, which takes precedence over the template above: start the summary with a section "## Task checklist", placed before "## Objective"'));
    assert.ok(out.context[0].includes(`<original-request>\n${REQUEST}\n</original-request>\n\n<todo-list>\n- [in_progress] step 1\n</todo-list>`));
    assert.deepEqual(stateOf(dir).anchor.todos, [{ content: "step 1", status: "in_progress" }]);
    assert.ok(events(dir).some((e) => e.event === "anchor-asked" && e.task === 1 && e.todos === 1));
    // the summarizer's own view is never anchored
    const head = [msg("msg_u0", "user", 1, REQUEST), msg("msg_w", "assistant", 2, "work")];
    const sv = await request(hooks, head);
    assert.equal(sv.msgs.length, 2); assert.equal(sv.msgs[0].parts.length, 1);
    await hooks.event(ev("session.compacted", { sessionID: SID }));
    // filed tasks, a compaction after a boundary: our prompt carries the ask with its own section name
    const f = await make(impl, { messages: [msg("msg_u0", "user", 1, REQUEST)] });
    await say(f.hooks, REQUEST);
    await f.hooks.tool.file_tasks.execute({ tasks: [T(1), T(2)] }, ctx("msg_file"));
    let o = { context: [], prompt: undefined };
    await f.hooks["experimental.session.compacting"]({ sessionID: SID }, o);
    assert.equal(o.context.length, 2);
    assert.match(o.context[0], /^This session keeps a task list outside the conversation/);
    assert.ok(o.context[1].includes("<current-task>\nTask 1 of 2: Problem 1\n\nDetails 1: ERR-1\n</current-task>"));
    await f.hooks.event(ev("session.compacted", { sessionID: SID }));
    await request(f.hooks, [msg("msg_x", "assistant", 4e12, "x")]);
    await new Promise((r) => setTimeout(r, 5));
    await f.hooks.tool.finish_task.execute({ id: 1, handoff: "h" }, ctx("msg_close"));
    o = { context: [], prompt: undefined };
    await f.hooks["experimental.session.compacting"]({ sessionID: SID }, o);
    assert.match(o.prompt, /^Summarize the conversation below so that another coding agent can continue the work\./);
    assert.ok(o.prompt.includes('start the summary with a section "## Task checklist", placed before "## Goal"'));
    assert.ok(o.prompt.endsWith("<current-task>\nTask 2 of 2: Problem 2\n\nDetails 2: ERR-2\n</current-task>"));
  });

  test(`[${impl}] after a summary the model's view carries the request, the step list, the todo-list line and the plain continue`, async () => {
    const { hooks, dir } = await make(impl);
    await say(hooks, REQUEST);
    await todo(hooks, "completed", "pending");
    await hooks["experimental.session.compacting"]({ sessionID: SID }, { context: [], prompt: undefined });
    await request(hooks, [msg("msg_u0", "user", 1, REQUEST)]);           // the summarizer's request
    await hooks.event(ev("session.compacted", { sessionID: SID }));
    const r = await request(hooks, afterCompaction());
    assert.equal(r.system.length, 1);
    assert.equal(r.msgs[0].parts[0].text, `My original request, repeated word for word from the start of this conversation:\n\n${REQUEST}\n\n`);
    assert.equal(r.msgs[1].parts[1].text, "\n\nTodo list when this summary was written:\n- [completed] step 1\n- [pending] step 2");
    assert.match(r.msgs[1].parts[2].text, /^\n\nNext: use the todowrite tool to make the todo list match the task checklist above, one item per line/);
    assert.equal(r.msgs[2].parts[0].text, "Continue with the task.");
    const shown = events(dir).filter((e) => e.event === "anchor-shown");
    assert.equal(shown.length, 1); assert.deepEqual([shown[0].reinsert, shown[0].todos, shown[0].checklist], [true, 2, true]);
    await request(hooks, afterCompaction());
    assert.equal(events(dir).filter((e) => e.event === "anchor-shown").length, 1, "logged once per summary");
    // compactionAnchor off: opencode's view as it is
    const off = await make(impl, { opts: { compactionAnchor: false } });
    await say(off.hooks, REQUEST);
    const oc = { context: [], prompt: undefined };
    await off.hooks["experimental.session.compacting"]({ sessionID: SID }, oc);
    assert.deepEqual(oc.context, []);
    await off.hooks.event(ev("session.compacted", { sessionID: SID }));
    const ro = await request(off.hooks, afterCompaction());
    assert.equal(ro.msgs[0].parts.length, 1); assert.equal(ro.msgs[2].parts[0].text, STOP_ASK);
  });

  test(`[${impl}] filing after the request became task 1: the list takes over in the same conversation, with the git snapshot`, async () => {
    const ws = gitRepo();
    const { hooks, dir } = await make(impl, { directory: ws });
    await say(hooks, REQUEST);
    await hooks["tool.execute.after"]({ tool: "read", sessionID: SID, callID: "c", args: { filePath: `${ws}/a.txt` } }, { title: "", output: "", metadata: {} });
    assert.deepEqual(stateOf(dir).tasks[0].reads, ["a.txt"]);
    const out = await hooks.tool.file_tasks.execute({ tasks: [T(1), T(2)] }, ctx("msg_file"));
    assert.match(out, /^Filed 2 tasks:/);
    const s = stateOf(dir);
    assert.equal(s.request, REQUEST); assert.ok(s.git && s.git.base); assert.deepEqual(s.files, []);
    assert.equal(s.boundary, null, "task 1 continues in the conversation it was filed in");
    assert.deepEqual(s.tasks.map((t) => [t.id, !!t.implicit]), [[1, false], [2, false]]);
    assert.deepEqual(s.tasks[0].reads, ["a.txt"]);
    const r = await request(hooks, [msg("msg_u0", "user", 1, REQUEST), msg("msg_file", "assistant", 2, "filing")]);
    assert.equal(r.msgs.length, 2);
    assert.ok(r.system[0].includes("<task_context>") && r.system[0].includes("For a task with several steps, start a short step list for it in the todo list (todowrite), replacing any earlier items, and update it as you go."));
  });

  test(`[${impl}] filing after the model closed the request itself: no clean slate (the list starts in this conversation)`, async () => {
    const { hooks, dir } = await make(impl);
    await say(hooks, REQUEST);
    assert.equal(await hooks.tool.finish_task.execute({ id: 1, handoff: "h" }, ctx("msg_f1")), "Task 1 marked done.");
    await hooks.tool.file_tasks.execute({ tasks: [T(1), T(2)] }, ctx("msg_file"));
    const s = stateOf(dir);
    assert.equal(s.boundary, null);
    assert.deepEqual(s.tasks.map((t) => [t.id, t.status]), [[1, "done"], [2, "open"], [3, "open"]]);
    const r = await request(hooks, [msg("msg_u0", "user", 1, REQUEST), msg("msg_file", "assistant", 2, "filing")]);
    assert.equal(r.msgs.length, 2);
  });

  test(`[${impl}] a message seen only by the view (no chat.message) still becomes task 1`, async () => {
    const { hooks, dir } = await make(impl);
    await request(hooks, [msg("msg_u0", "user", 1, REQUEST)]);
    assert.deepEqual(stateOf(dir).tasks.map((t) => t.details), [REQUEST]);
  });

  test(`[${impl}] v4 switched off entirely: nothing is saved for an unfiled session (0.3.2's behaviour)`, async () => {
    const { hooks, dir } = await make(impl, { opts: { implicitTasks: false, compactionAnchor: false, stepLists: false, requestWords: false } });
    await say(hooks, REQUEST);
    await todo(hooks, "pending");
    await idle(hooks);
    assert.ok(!hasState(dir));
    assert.deepEqual(events(dir)[0].features, ["file-map", "test-rule", "requirements-check"]);
  });
}
