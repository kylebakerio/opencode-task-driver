// 0.4.4-cb3 (candidate B3, cand-1203b3; Kyle 12-03: "lets try making it required before writes for both singles and composites"):
// todoBeforeWrite, on unless the todo option is. todowrite is in the model's tool list again; in the current task (a request worked as
// one task, or the current task of a task list) a file change (edit, write, multiedit, patch, apply_patch) is refused until a todowrite
// with an open item was made for THIS task; reading, searching, commands, todowrite and the driver's tools stay free; the 3rd strike (one
// per step) lets its call run (todo_skipped). 0.4.3-2's step lists come with it (a task list's step-list line, the per-task list, the
// summary's list, the one open-items follow-up for the list's implicit task) and the single path's end check; start_single_task's reply
// stays B2's. Off = 0.4.4-cb2 exactly (test/cb3-compat.test.js). Failing-first: OTD_IMPL_FILE=test/fixtures/opencode-task-driver-0.4.4-cb2.js.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
// 0.4.4-cb4: this file checks the builds before it, at their values (investigateFirst: false in make)

const HERE = path.dirname(fileURLToPath(import.meta.url));
const IMPLS = process.env.OTD_IMPL_FILE ? { [path.basename(process.env.OTD_IMPL_FILE)]: path.resolve(process.env.OTD_IMPL_FILE) }
  : { src: path.join(HERE, "../src/plugin.js"), dist: path.join(HERE, "../dist/opencode-task-driver.js") };
const CB2 = path.join(HERE, "fixtures/opencode-task-driver-0.4.4-cb2.js");     // candidate B2's build (sha pinned in cb3-compat)
const REAL = JSON.parse(fs.readFileSync(path.join(HERE, "fixtures/opencode-1.18.34-tools.json"), "utf8")).tools;
const SIX = ["file_tasks", "add_task", "task_note", "finish_task", "give_up_task", "list_tasks"];
const WRITES = ["edit", "write", "multiedit", "patch", "apply_patch"];
const FREE = ["read", "bash", "grep", "glob", "list", "webfetch", "skill", "todowrite", "task_note"];
const REFUSED = "Not run: before your first change, write a short step list for this task with todowrite.";
const STEPS_TASK = "For a task with several steps, start a short step list for it in the todo list (todowrite), replacing any earlier items, and update it as you go.";
const ACK = "Noted: work on the request as one task.";
const LEAK = /benchmark|harness|grading|hidden test|graded/i;
const SID = "ses_cb3";
const ev = (type, properties) => ({ event: { type, properties } });
const ctx = (sid = SID) => ({ sessionID: sid, messageID: "m", agent: "build" });
let clock = 1000;
async function make(file, opts = {}, dir = fs.mkdtempSync(path.join(os.tmpdir(), "otd-cb3-"))) {
  delete process.env.OPENCODE_TASK_DRIVER;
  const mod = await import(pathToFileURL(file).href);
  const hooks = await mod.TaskDriver({ client: { session: {} }, directory: "/nonexistent-dir" }, { dir, delivery: "file", mode: "focus", continueTexts: ["Please continue."], investigateFirst: false, plainToolDesc: false, ...opts });
  if (hooks.config) await hooks.config({ permission: { bash: "allow", question: "deny" }, tools: {} });
  return { hooks, dir };
}
const say = (hooks, text, sid = SID) => hooks["chat.message"]({ sessionID: sid, agent: "build" }, { message: {}, parts: [{ type: "text", text }] });
const user = (id, extra = {}, sid = SID) => ({ info: { id, sessionID: sid, role: "user", time: { created: clock++ }, ...extra }, parts: [{ id: id + "p", type: "text", text: id }] });
const events = (dir) => fs.readFileSync(path.join(dir, ".events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
const state = (dir, sid = SID) => { try { return JSON.parse(fs.readFileSync(path.join(dir, sid + ".json"), "utf8")); } catch { return null; } };
const ALL_TOOLS = (hooks) => [...Object.keys(hooks.tool), "bash", "read", "edit", "write", "todowrite", "task", "invalid"];
// one model request in opencode 1.18.34's order (as test/c1-plugin.test.js): the tool definitions, messages.transform, system.transform,
// chat.params with the newest user message, then the filter (user.tools[name] === false is not sent). Each request is a new step.
async function request(hooks, { msgs = [user("msg_u")], sid = SID } = {}) {
  const x = msgs.filter((m) => m.info.role === "user").reduce((a, m) => (!a || m.info.time.created > a.time.created || (m.info.time.created === a.time.created && m.info.id > a.id) ? m.info : a), null);
  const defs = {};
  for (const id of ALL_TOOLS(hooks)) {
    const d = { description: REAL[id] ? REAL[id].description : hooks.tool[id] ? hooks.tool[id].description : "d " + id, parameters: { of: id } };
    if (hooks["tool.definition"]) await hooks["tool.definition"]({ toolID: id }, d);
    defs[id] = d.description;
  }
  await hooks["experimental.chat.messages.transform"]({}, { messages: msgs });
  const out = { system: ["You are opencode"] };
  await hooks["experimental.chat.system.transform"]({ sessionID: sid, model: {} }, out);
  if (hooks["chat.params"]) await hooks["chat.params"]({ sessionID: sid, agent: "build", model: {}, provider: {}, message: x }, { temperature: 1, topP: 1, topK: 1, options: {} });
  const names = ALL_TOOLS(hooks).filter((n) => n !== "invalid" && !(x.tools && x.tools[n] === false));
  return { names, defs, system: out.system[0], msgs: msgs.map((m) => m.parts.map((p) => (typeof p.text === "string" ? p.text : `<${p.type}>`))) };
}
// a tool call as opencode makes it: tool.execute.before (a throw = refused: its message is the call's result), then null when it runs
const call = async (hooks, tool, args = {}, sid = SID) => { try { await hooks["tool.execute.before"]({ tool, sessionID: sid, callID: "c" }, { args }); return null; } catch (e) { return e.message; } };
const TODOS = (...items) => items.map(([content, status], i) => ({ id: String(i), content, status, priority: "high" }));
// the model's todowrite: the call (before hook), then opencode's todo.updated event
async function todowrite(hooks, items, sid = SID) { const r = await call(hooks, "todowrite", { todos: TODOS(...items) }, sid); if (r === null) await hooks.event(ev("todo.updated", { sessionID: sid, todos: TODOS(...items) })); return r; }
async function idle(hooks, dir) {
  await hooks.event(ev("session.status", { sessionID: SID, status: { type: "busy" } }));
  await hooks.event(ev("message.updated", { info: { role: "assistant", sessionID: SID, time: { created: 1, completed: 2 }, finish: "stop" } }));
  await hooks.event(ev("session.status", { sessionID: SID, status: { type: "idle" } }));
  const p = (state(dir) || {}).pending;
  if (p) await say(hooks, p.text);
  return p ? [p.kind, p.text] : null;
}
const gateEvents = (dir) => events(dir).filter((e) => e.gate === "write").map((e) => { const o = { ...e }; delete o.t; delete o.session; return o; });
async function single(file, opts) { const x = await make(file, opts); await say(x.hooks, "Fix it."); await request(x.hooks); x.ack = await x.hooks.tool.start_single_task.execute({}, ctx()); await request(x.hooks); return x; }
async function filed(file, opts) {
  const x = await make(file, opts); await say(x.hooks, "Fix A. Also B."); await request(x.hooks);
  await x.hooks.tool.start_multi_task.execute({}, ctx()); await request(x.hooks);
  x.filed = await x.hooks.tool.file_tasks.execute({ tasks: [{ title: "A", details: "Fix A." }, { title: "B", details: "Fix B." }] }, ctx()); await request(x.hooks);
  return x;
}

for (const [impl, file] of Object.entries(IMPLS)) {
  test(`[${impl}] the features: todo-before-write with 0.4.3-2's step lists and end check, todowrite shown; no list-first gate; off = B2's list`, async () => {
    const feats = async (f, o) => events((await make(f, o)).dir)[0].features;
    const f = await feats(file, { edgeCheck: false, improveCheck: false, continueLast: false, multiTurnReset: false, directPath: false, dividerSplit: false, resumeFrame: false, collectedClose: false, plainToolDesc: false });   // 0.4.4b-d options off
    if (!process.env.OTD_IMPL_FILE) assert.equal(events((await make(file)).dir)[0].version, "0.4.6");
    for (const k of ["todo-before-write", "step-lists", "single-todo-end-check", "hide-tools", "single-inert", "choice-gate", "short-close", "plan-line"]) assert.ok(f.includes(k), k);
    for (const k of ["todo-off", "single-todo-first", "single-check", "two-step-close"]) assert.equal(f.includes(k), false, k);
    const b2 = await feats(CB2);
    assert.deepEqual(await feats(file, { todoBeforeWrite: false, edgeCheck: false, improveCheck: false, continueLast: false, multiTurnReset: false, directPath: false, dividerSplit: false, resumeFrame: false, collectedClose: false, plainToolDesc: false }), b2, "off: B2's features exactly");
    assert.deepEqual([f.filter((k) => !b2.includes(k)).sort(), b2.filter((k) => !f.includes(k))], [["bash-write-gate", "single-todo-end-check", "step-lists", "todo-before-write"], ["todo-off"]]);
    assert.deepEqual(await feats(file, { todo: true, edgeCheck: false, improveCheck: false, continueLast: false, multiTurnReset: false, directPath: false, dividerSplit: false, resumeFrame: false, collectedClose: false, plainToolDesc: false }), await feats(CB2, { todo: true }), "the todo option on: 0.4.3-2's todo mode, no write gate");
    for (const t of [REFUSED]) assert.doesNotMatch(t, LEAK);
  });

  test(`[${impl}] one task: todowrite in the list from the first request; B2's reply; reads, commands and the list run, a change is refused until a list`, async () => {
    const x = await make(file); await say(x.hooks, "Fix it.");
    const first = await request(x.hooks);
    assert.ok(first.names.includes("todowrite")); assert.deepEqual(SIX.filter((n) => first.names.includes(n)), []);
    assert.equal(await x.hooks.tool.start_single_task.execute({}, ctx()), ACK);
    const r = await request(x.hooks); assert.ok(r.names.includes("todowrite")); assert.equal(r.system, "You are opencode", "no todo text anywhere");
    for (const t of FREE.filter((n) => n !== "todowrite")) assert.equal(await call(x.hooks, t, {}), null, t);
    for (const t of WRITES) assert.equal(await call(x.hooks, t, {}), REFUSED, t);      // one step: one strike, every change refused
    await request(x.hooks);
    assert.equal(await call(x.hooks, "edit", {}), REFUSED);
    await request(x.hooks);
    assert.equal(await todowrite(x.hooks, [["find the cause", "completed"], ["fix it", "in_progress"]]), null, "todowrite runs");
    await request(x.hooks);
    for (const t of WRITES) assert.equal(await call(x.hooks, t, {}), null, t);
    const g = state(x.dir).tasks[0].write_gate;
    assert.deepEqual([g.listed, g.outcome, g.strikes, g.refused], [true, "written", 2, 6]);
    assert.deepEqual(gateEvents(x.dir).map((e) => [e.event, e.outcome || e.tool, e.same_step || false]), [
      ["todo-refused", "edit", false], ["todo-refused", "write", true], ["todo-refused", "multiedit", true], ["todo-refused", "patch", true], ["todo-refused", "apply_patch", true],
      ["todo-refused", "edit", false], ["todo-first", "written", false]]);
  });

  test(`[${impl}] what opens the gate: a list with an open item, from the call itself or the todo.updated event; a list of done items does not`, async () => {
    const a = await single(file);
    assert.equal(await call(a.hooks, "todowrite", { todos: TODOS(["done already", "completed"]) }), null);
    await a.hooks.event(ev("todo.updated", { sessionID: SID, todos: TODOS(["done already", "completed"]) })); await request(a.hooks);
    assert.equal(await call(a.hooks, "edit", {}), REFUSED, "nothing open");
    const b = await single(file);   // the list and the change in one response: the call marks it before the event
    assert.equal(await call(b.hooks, "todowrite", { todos: TODOS(["fix it", "pending"]) }), null); assert.equal(await call(b.hooks, "edit", {}), null);
    const c = await single(file);   // only the event (a list written another way)
    await c.hooks.event(ev("todo.updated", { sessionID: SID, todos: TODOS(["fix it", "in_progress"]) })); await request(c.hooks);
    assert.equal(await call(c.hooks, "write", {}), null);
    const d = await single(file);   // listed, then everything completed before the first change: still open
    await todowrite(d.hooks, [["fix it", "pending"]]); await todowrite(d.hooks, [["fix it", "completed"]]); await request(d.hooks);
    assert.equal(await call(d.hooks, "edit", {}), null);
  });

  test(`[${impl}] the escape: two strikes refused, the third step's change runs (todo_skipped), then every change runs`, async () => {
    const x = await single(file);
    assert.equal(await call(x.hooks, "edit", {}), REFUSED); assert.equal(await call(x.hooks, "write", {}), REFUSED, "same step");
    await request(x.hooks); assert.equal(await call(x.hooks, "edit", {}), REFUSED);
    await request(x.hooks); assert.equal(await call(x.hooks, "edit", {}), null, "the 3rd strike runs"); assert.equal(await call(x.hooks, "write", {}), null);
    await request(x.hooks); assert.equal(await call(x.hooks, "edit", {}), null);
    const g = state(x.dir).tasks[0].write_gate; assert.deepEqual([g.outcome, g.strikes, g.refused, g.listed], ["skipped", 3, 3, false]);
    assert.deepEqual(gateEvents(x.dir).at(-1), { event: "todo-first", gate: "write", outcome: "skipped", task: 1, refused: 3, tool: "edit" });
  });

  test(`[${impl}] one task: the end check names the open items at a stop (at most two), then nothing`, async () => {
    const x = await single(file);
    await todowrite(x.hooks, [["fix it", "completed"], ["test it", "pending"]]); await request(x.hooks); assert.equal(await call(x.hooks, "edit", {}), null);
    assert.deepEqual(await idle(x.hooks, x.dir), ["todo-check", "Before you finish: these items on your todo list are still open: test it. Finish them, or, if they are done or no longer needed, update the list."]);
    assert.equal((await idle(x.hooks, x.dir))[0], "todo-check"); assert.equal(await idle(x.hooks, x.dir), null);
    const y = await single(file); assert.equal(await idle(y.hooks, y.dir), null, "no list: nothing to check");
  });

  test(`[${impl}] a composite: the choice and file-first gates first; then each task needs its own list -- task 1's does not open task 2`, async () => {
    const x = await make(file, { directPath: false, dividerSplit: false, resumeFrame: false, collectedClose: false }); await say(x.hooks, "Fix A. Also B."); await request(x.hooks);
    assert.match(await call(x.hooks, "edit", {}), /^Not run: before anything else, call start_single_task\(\) or start_multi_task\(\)/, "the choice gate's text");
    await x.hooks.tool.start_multi_task.execute({}, ctx()); await request(x.hooks);
    assert.match(await call(x.hooks, "edit", {}), /^Not run: the task list is started and its tasks are not filed yet/, "the file-first gate's text");
    await x.hooks.tool.file_tasks.execute({ tasks: [{ title: "A", details: "Fix A." }, { title: "B", details: "Fix B." }] }, ctx());
    const t1 = await request(x.hooks); assert.ok(t1.system.includes(STEPS_TASK)); assert.ok(t1.names.includes("todowrite"));
    for (const t of ["read", "bash", "grep"]) assert.equal(await call(x.hooks, t, {}), null, t);
    assert.equal(await call(x.hooks, "edit", {}), REFUSED);
    await request(x.hooks); await todowrite(x.hooks, [["fix A", "in_progress"], ["test A", "pending"]]);
    await request(x.hooks); assert.equal(await call(x.hooks, "edit", {}), null);
    await x.hooks.tool.finish_task.execute({ id: 1, handoff: "h", report: "r" }, ctx());
    const t2 = await request(x.hooks); assert.match(t2.system, /The current task is task 2/); assert.ok(t2.system.includes(STEPS_TASK));
    assert.equal(await call(x.hooks, "write", {}), REFUSED, "task 1's list (still in opencode's todo list) does not count for task 2");
    await request(x.hooks); await todowrite(x.hooks, [["fix B", "in_progress"]]);
    await request(x.hooks); assert.equal(await call(x.hooks, "write", {}), null);
    const st = state(x.dir);
    assert.deepEqual(st.tasks.map((t) => [t.write_gate.outcome, t.write_gate.refused, t.steps.length]), [["written", 1, 2], ["written", 1, 1]]);
    await x.hooks.tool.finish_task.execute({ id: 2, handoff: "h", report: "r" }, ctx()); await request(x.hooks);
    assert.equal(await call(x.hooks, "edit", {}), null, "every task closed: the closing work is not gated");
    assert.deepEqual(gateEvents(x.dir).map((e) => [e.event, e.task, e.outcome || e.tool]), [["todo-refused", 1, "edit"], ["todo-first", 1, "written"], ["todo-refused", 2, "write"], ["todo-first", 2, "written"]]);
  });

  test(`[${impl}] a composite with lists before its changes is B2 with the todo option (0.4.3-2's todo behaviour), string for string`, async () => {
    const run = async (f, opts) => {
      clock = 1000;
      const x = await make(f, opts), rec = [], put = (k, v) => rec.push([k, v]);
      await say(x.hooks, "Fix A. Also B.");
      put("first", await request(x.hooks));
      put("start", await x.hooks.tool.start_multi_task.execute({}, ctx())); put("started", await request(x.hooks));
      put("file", await x.hooks.tool.file_tasks.execute({ tasks: [{ title: "A", details: "Fix A." }, { title: "B", details: "Fix B." }] }, ctx()));
      put("task 1", await request(x.hooks));
      put("list", await todowrite(x.hooks, [["find A", "completed"], ["fix A", "in_progress"], ["test A", "pending"]]));
      put("edit", await call(x.hooks, "edit", {}));
      const out = { context: [], prompt: undefined }; await x.hooks["experimental.session.compacting"]({ sessionID: SID }, out); put("compaction", out.context);
      await x.hooks.event(ev("session.compacted", { sessionID: SID }));
      const t = 4e12;
      put("after the summary", await request(x.hooks, { msgs: [
        { info: { id: "msg_c", sessionID: SID, role: "user", time: { created: t } }, parts: [{ id: "pc", type: "compaction" }] },
        { info: { id: "msg_s", sessionID: SID, role: "assistant", summary: true, time: { created: t + 1 } }, parts: [{ id: "ps", type: "text", text: "## Task checklist\n- [in progress] A" }] },
        { info: { id: "msg_k", sessionID: SID, role: "user", time: { created: t + 2 } }, parts: [{ id: "pk", type: "text", synthetic: true, text: "Continue if you have next steps, or stop and ask for clarification if you are unsure how to proceed." }] }] }));
      put("idle", await idle(x.hooks, x.dir));
      put("finish 1", await x.hooks.tool.finish_task.execute({ id: 1, handoff: "h", report: "r" }, ctx())); put("task 2", await request(x.hooks));
      put("list 2", await todowrite(x.hooks, [["fix B", "in_progress"]])); put("write", await call(x.hooks, "write", {}));
      put("finish 2", await x.hooks.tool.finish_task.execute({ id: 2, handoff: "h", report: "r" }, ctx())); put("closed", await request(x.hooks));
      put("idle closed", await idle(x.hooks, x.dir));
      await say(x.hooks, "Now also C."); put("later", await request(x.hooks));
      put("list 3", await todowrite(x.hooks, [["fix C", "in_progress"], ["test C", "pending"]])); put("edit 3", await call(x.hooks, "edit", {}));
      put("idle later", await idle(x.hooks, x.dir)); put("idle later 2", await idle(x.hooks, x.dir));
      put("steps", state(x.dir).tasks.map((t) => t.steps));
      return rec;
    };
    const a = await run(file, { improveCheck: false, continueLast: false, multiTurnReset: false, directPath: false, dividerSplit: false, resumeFrame: false, collectedClose: false }), b = await run(CB2, { todo: true });   // 0.4.4c/d options off: cb2 parity
    assert.equal(a.length, b.length);
    for (let i = 0; i < a.length; i++) assert.deepEqual(a[i], b[i], `step ${i}: ${a[i][0]}`);
    const at = (k) => a.find(([y]) => y === k)[1];
    assert.match(at("after the summary").msgs.flat().join("\n"), /Todo list when this summary was written:[\s\S]*Next: use the todowrite tool/);
    assert.equal(at("idle")[0], "nudge"); assert.equal(at("idle later")[0], "steps"); assert.equal(at("idle later 2"), null);
  });

  test(`[${impl}] a second process on the same state keeps each task's gate; a sub-agent session is never gated`, async () => {
    const one = await single(file); await todowrite(one.hooks, [["fix it", "pending"]]); await one.hooks.dispose();
    const two = await make(file, {}, one.dir); await request(two.hooks); assert.equal(await call(two.hooks, "edit", {}), null);
    const r = await single(file); assert.equal(await call(r.hooks, "edit", {}), REFUSED); await r.hooks.dispose();
    const s = await make(file, {}, r.dir); await request(s.hooks); assert.equal(await call(s.hooks, "edit", {}), REFUSED);
    assert.equal(state(r.dir).tasks[0].write_gate.strikes, 2, "the strikes carry over");
    const k = await single(file); await k.hooks.event(ev("session.created", { info: { id: "ses_kid", parentID: SID } }));
    assert.equal(await call(k.hooks, "edit", {}, "ses_kid"), null);
  });

  test(`[${impl}] todoBeforeWrite: false is B2: todowrite hidden, no gate, no step list`, async () => {
    const x = await single(file, { todoBeforeWrite: false });
    for (const t of WRITES) assert.equal(await call(x.hooks, t, {}), null, t);
    assert.equal((await request(x.hooks)).names.includes("todowrite"), false); assert.equal(x.ack, ACK);
    const y = await filed(file, { todoBeforeWrite: false });
    assert.equal(await call(y.hooks, "edit", {}), null); const r = await request(y.hooks);
    assert.equal(r.names.includes("todowrite"), false); assert.equal(r.system.includes(STEPS_TASK), false);
  });
}
