// 0.4.4-cb (candidate B, cand-1201; Kyle 12-01 "agreed on 1-3"): the plan line in start_single_task's reply, one short closing message
// instead of two turns, and singleCheck (off by default: one last check after a one-task request's final message). The three off =
// 0.4.4-c2 exactly (test/cb-compat.test.js). Failing-first: OTD_IMPL_FILE=test/fixtures/opencode-task-driver-0.4.4-c2.js.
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
const PLAN = "Noted: work on the request as one task.";
const CLOSE = (n) => `All tasks are closed (${n}).\nRun the project's tests once and fix what your changes broke. Then give your final summary, built from the tasks' reports.`;
const CHECK = "One last check: compare each requirement of the request with your changes. Fix only a gap you find and make no other changes, then give your final message.";
const LEAK = /benchmark|harness|grading|hidden test|graded/i;
const SID = "ses_cb", ctx = { sessionID: SID, messageID: "m", agent: "build" };
const ev = (type, properties) => ({ event: { type, properties } });
async function make(file, opts = {}, dir = fs.mkdtempSync(path.join(os.tmpdir(), "otd-cb-"))) {
  delete process.env.OPENCODE_TASK_DRIVER;
  const mod = await import(pathToFileURL(file).href);
  return { hooks: await mod.TaskDriver({ client: { session: {} }, directory: "/nonexistent-dir" }, { dir, delivery: "file", mode: "focus", continueTexts: ["Please continue."], investigateFirst: false, collectedClose: false, ...opts }), dir };
}
const say = (hooks, text) => hooks["chat.message"]({ sessionID: SID, agent: "build" }, { message: {}, parts: [{ type: "text", text }] });
const events = (dir) => fs.readFileSync(path.join(dir, ".events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
const state = (dir) => JSON.parse(fs.readFileSync(path.join(dir, SID + ".json"), "utf8"));
const kinds = (dir) => events(dir).filter((e) => e.event === "followup").map((e) => e.kind);
const reply = async (hooks, finish = "stop", error) => hooks.event(ev("message.updated", { info: { role: "assistant", sessionID: SID, time: { created: 1, completed: 2 }, finish, ...(error ? { error: { name: error } } : {}) } }));
const idle = async (hooks, finish = "stop", error) => { await hooks.event(ev("session.status", { sessionID: SID, status: { type: "busy" } })); await reply(hooks, finish, error); await hooks.event(ev("session.status", { sessionID: SID, status: { type: "idle" } })); };
const view = async (hooks) => { const msgs = [{ info: { id: "msg_0", sessionID: SID, role: "user", time: { created: 1 } }, parts: [{ id: "p", type: "text", text: "Fix A. Also B." }] }]; await hooks["experimental.chat.messages.transform"]({}, { messages: msgs }); return msgs.map((m) => m.parts.map((p) => p.text).join("")).join("\n"); };
async function single(file, opts) { const x = await make(file, opts); await say(x.hooks, "Fix it."); x.ack = await x.hooks.tool.start_single_task.execute({}, ctx); return x; }
async function filed(file, opts, n = 2) {
  const x = await make(file, opts); await say(x.hooks, "Fix A. Also B.");
  await x.hooks.tool.start_multi_task.execute({}, ctx);
  await x.hooks.tool.file_tasks.execute({ tasks: [{ title: "A", details: "a" }, { title: "B", details: "b" }].slice(0, n) }, ctx);
  return x;
}
async function closed(file, opts, n = 2) { const x = await filed(file, opts, n); for (let i = 1; i <= n; i++) x.last = await x.hooks.tool.finish_task.execute({ id: i, handoff: "h", report: "r" }, ctx); return x; }
const pass = async (x, k = 4) => { for (let i = 0; i < k; i++) { await idle(x.hooks); const p = state(x.dir).pending; if (p) await say(x.hooks, p.text); } };

for (const [impl, file] of Object.entries(IMPLS)) {
  test(`[${impl}] the features: the plan line and the short close on, two steps and the single check off`, async () => {
    const f = events((await make(file)).dir)[0];
    if (!process.env.OTD_IMPL_FILE) assert.equal(f.version, "0.4.6");
    assert.deepEqual(["plan-line", "short-close", "two-step-close", "single-check"].map((k) => f.features.includes(k)), [true, true, false, false]);
    const feats = async (o) => { const g = events((await make(file, o)).dir)[0].features; return ["plan-line", "short-close", "two-step-close", "single-check"].map((k) => g.includes(k)); };
    assert.deepEqual(await feats({ singleCheck: true }), [true, true, false, true]);
    assert.deepEqual(await feats({ planLine: false, shortClose: false }), [false, false, true, false], "c2's");
    assert.deepEqual(await feats({ twoStepClose: true }), [true, true, false, false], "the short close replaces the two steps");
    assert.deepEqual(await feats({ todo: true }), [false, true, false, false], "with the todo option its own guidance is the reply");
    assert.deepEqual(await feats({ shortClose: false, twoStepClose: false }), [true, false, false, false]);
    for (const t of [PLAN, CLOSE("1 done"), CHECK]) assert.doesNotMatch(t, LEAK);
  });

  test(`[${impl}] the plan line is start_single_task's whole reply: no refusal, no todo, no follow-up`, async () => {
    const x = await single(file); assert.equal(x.ack, PLAN);
    await x.hooks["tool.execute.before"]({ tool: "bash", sessionID: SID, callID: "c" }, { args: { command: "ls" } });   // runs: nothing forced first
    await pass(x); assert.deepEqual(kinds(x.dir), []);
    assert.equal(await x.hooks.tool.start_single_task.execute({}, ctx), "Already noted: work on the request as one task.");
    assert.equal((await single(file, { planLine: false })).ack, "Noted: work on the request as one task.");
    assert.match((await single(file, { todo: true })).ack, /^Start a todo list \(todowrite\)/);
  });

  test(`[${impl}] one closing message as the last task closes: the result and the closing view; nothing after it`, async () => {
    const x = await closed(file);
    assert.equal(x.last, `Task 2 marked done.\n\n${CLOSE("2 done")}`);
    assert.equal(await view(x.hooks), CLOSE("2 done")); assert.equal(state(x.dir).final_pass, "tool"); assert.equal("closing" in state(x.dir), false);
    await pass(x); assert.deepEqual(kinds(x.dir), []); assert.equal(events(x.dir).some((e) => /^closing-/.test(e.event)), false);
    const g = await filed(file, {}, 1);
    assert.equal(await g.hooks.tool.give_up_task.execute({ id: 1, reason: "no", handoff: "h", report: "r" }, ctx), `Task 1 marked as given up.\n\n${CLOSE("0 done, 1 given up")}`);
  });

  test(`[${impl}] the last task set aside: the same message as the one follow-up; a resumed process sends nothing more`, async () => {
    const x = await filed(file, {}, 1);
    for (let i = 0; i < 2; i++) { await idle(x.hooks); assert.equal(state(x.dir).pending.kind, "nudge"); await say(x.hooks, state(x.dir).pending.text); }
    await idle(x.hooks); const p = state(x.dir).pending;
    assert.deepEqual([p.kind, p.text], ["final", `Task 1 of 1 (A) is set aside as unfinished.\n${CLOSE("0 done, 1 set aside unfinished")}`]);
    await say(x.hooks, p.text); await x.hooks.dispose();
    const y = await make(file, {}, x.dir); await pass({ hooks: y.hooks, dir: x.dir });
    assert.deepEqual(kinds(x.dir), ["nudge", "nudge", "final"]);
  });

  test(`[${impl}] a compaction and an added task in the closing keep the one message`, async () => {
    const x = await closed(file);
    await x.hooks["experimental.session.compacting"]({ sessionID: SID }, { context: [] }); await x.hooks.event(ev("session.compacted", { sessionID: SID }));
    assert.equal(await view(x.hooks), CLOSE("2 done"));
    await x.hooks.tool.add_task.execute({ title: "C", details: "c" }, ctx);
    assert.equal(await x.hooks.tool.finish_task.execute({ id: 3, handoff: "h", report: "r" }, ctx), "Task 3 marked done.\n\nAll tasks are closed.");
    await pass(x); assert.deepEqual(kinds(x.dir), []);
  });

  test(`[${impl}] an interactive session has the same one message`, async () => {
    const key = Symbol.for("opencode.interaction-mode"), had = globalThis[key];
    try { globalThis[key] = new Map([[SID, "interactive"]]); const x = await closed(file); assert.ok(x.last.endsWith(CLOSE("2 done"))); await pass(x); assert.deepEqual(kinds(x.dir), []); }
    finally { if (had === undefined) delete globalThis[key]; else globalThis[key] = had; }
  });

  test(`[${impl}] singleCheck off (the default): a one-task request never gets a closing or a check`, async () => {
    const x = await single(file); await pass(x); assert.deepEqual(kinds(x.dir), []); assert.equal("single_check" in state(x.dir).tasks[0], false);
  });

  test(`[${impl}] singleCheck on: one check after the final message, then nothing; the same across processes`, async () => {
    const x = await single(file, { singleCheck: true }); assert.equal(x.ack, PLAN);
    await idle(x.hooks); assert.deepEqual([state(x.dir).pending.kind, state(x.dir).pending.text], ["single-check", CHECK]); await x.hooks.dispose();
    const y = await make(file, { singleCheck: true }, x.dir); await say(y.hooks, CHECK); await pass({ hooks: y.hooks, dir: x.dir }); await y.hooks.dispose();
    const z = await make(file, { singleCheck: true }, x.dir); await say(z.hooks, "Please continue."); await pass({ hooks: z.hooks, dir: x.dir });
    assert.deepEqual(kinds(x.dir), ["single-check"]); assert.ok(events(x.dir).some((e) => e.event === "delivered" && e.kind === "single-check"));
  });

  test(`[${impl}] singleCheck on: not delivered (something else said) is not sent again; a new one-task request has its own`, async () => {
    const x = await single(file, { singleCheck: true }); await idle(x.hooks); await say(x.hooks, "Please continue."); await pass(x);
    assert.deepEqual(kinds(x.dir), ["single-check"]);
    await say(x.hooks, "Now rename the helper."); await x.hooks.tool.start_single_task.execute({}, ctx); await pass(x);
    assert.deepEqual(kinds(x.dir), ["single-check", "single-check"]);
  });

  test(`[${impl}] singleCheck on: not after a cap, an error or an abort; the next normal stop has it; the follow-up cap applies`, async () => {
    for (const [finish, error] of [["length"], ["content-filter"], ["stop", "MessageAbortedError"], ["stop", "APIError"]]) {
      const x = await single(file, { singleCheck: true }); await idle(x.hooks, finish, error);
      assert.equal(state(x.dir).pending, null, `${finish} ${error}`); assert.deepEqual(kinds(x.dir), []);
      await say(x.hooks, "Please continue."); await idle(x.hooks); assert.equal(state(x.dir).pending.kind, "single-check");
    }
    const y = await single(file, { singleCheck: true, maxPrompts: 0 }); await pass(y, 2); assert.deepEqual(kinds(y.dir), []);
  });

  test(`[${impl}] singleCheck on: never on a task list, before a choice, or where no follow-up is sent`, async () => {
    const x = await closed(file, { singleCheck: true }); await pass(x); assert.deepEqual(kinds(x.dir), []);
    const s = await make(file, { singleCheck: true }); await say(s.hooks, "Fix A. Also B."); await s.hooks.tool.start_multi_task.execute({}, ctx); await pass(s, 2);
    assert.equal(kinds(s.dir).includes("single-check"), false, "started, nothing filed");
    const n = await make(file, { singleCheck: true }); await say(n.hooks, "Fix it."); await pass(n); assert.deepEqual(kinds(n.dir), ["choice"], "no choice and no call made: not a task that was worked");
    const key = Symbol.for("opencode.interaction-mode"), had = globalThis[key];
    try { globalThis[key] = new Map([[SID, "interactive"]]); const i = await single(file, { singleCheck: true }); await pass(i); assert.deepEqual(kinds(i.dir), []); }
    finally { if (had === undefined) delete globalThis[key]; else globalThis[key] = had; }
  });

  test(`[${impl}] singleCheck on: a request that went on as one task after refusals has it; with the todo list its end check comes first`, async () => {
    const x = await make(file, { singleCheck: true }); await say(x.hooks, "Fix it.");
    for (let i = 0; i < 3; i++) {
      await x.hooks["experimental.chat.messages.transform"]({}, { messages: [{ info: { id: "msg_x", sessionID: SID, role: "user", time: { created: 4e15 } }, parts: [{ id: "px", type: "text", text: "go" }] }] });
      await assert.rejects(x.hooks["tool.execute.before"]({ tool: "bash", sessionID: SID, callID: "c" + i }, { args: {} }), /^Error: Not run: /);
    }
    const c = state(x.dir).choices[0]; assert.deepEqual([c.choice, c.via], ["no_choice", "refusals"]);
    await pass(x); assert.deepEqual(kinds(x.dir), ["single-check"]);
    const t = await single(file, { singleCheck: true, todo: true });
    await t.hooks.event(ev("todo.updated", { sessionID: SID, todos: [{ content: "one", status: "pending" }] }));
    await pass(t, 6); assert.deepEqual(kinds(t.dir), ["todo-check", "todo-check", "single-check"]);
  });
}
