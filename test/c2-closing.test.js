// 0.4.4-c2 (candidate cand-1130; Kyle 11-30 "yes to two step version"): the multi path's closing request is two turns. Step 1 (as the last
// task closes): check the request against the changes. Step 2, only after step 1 ended in a normal stop: the tests, then the summary.
// twoStepClose off = 0.4.4-c1 exactly (test/c2-compat.test.js). Failing-first: OTD_IMPL_FILE=test/fixtures/opencode-task-driver-0.4.4-c1.js.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { CB_OFF } from "./v4-off.mjs";   // 0.4.4-cb: this file checks the builds before it, at their values

const HERE = path.dirname(fileURLToPath(import.meta.url));
const IMPLS = process.env.OTD_IMPL_FILE ? { [path.basename(process.env.OTD_IMPL_FILE)]: path.resolve(process.env.OTD_IMPL_FILE) }
  : { src: path.join(HERE, "../src/plugin.js"), dist: path.join(HERE, "../dist/opencode-task-driver.js") };
const STEP1 = (n) => `All tasks are closed (${n}).\nWhich requirement or example of the original request is not covered yet? Re-read the request (it is in the task context), check each one against the changes, and fix any gap you find. If there is none, answer "none".`;
const STEP2 = "Run the project's full test suite (and any build or lint step, or the closest equivalent) once, and fix anything the changes broke. Then give your final summary for the user: build it from the tasks' reports in the task context, brought up to date with anything found or changed since.";
const ONE = /As a last step, re-read the original request/;
const LEAK = /benchmark|harness|grading|hidden test|graded/i;
const SID = "ses_c2", ctx = { sessionID: SID, messageID: "m", agent: "build" };
const ev = (type, properties) => ({ event: { type, properties } });
async function make(file, opts = {}, dir = fs.mkdtempSync(path.join(os.tmpdir(), "otd-c2-"))) {
  delete process.env.OPENCODE_TASK_DRIVER;
  const mod = await import(pathToFileURL(file).href);
  return { hooks: await mod.TaskDriver({ client: { session: {} }, directory: "/nonexistent-dir" }, { dir, delivery: "file", mode: "focus", continueTexts: ["Please continue."], ...CB_OFF, ...opts }), dir };
}
const say = (hooks, text) => hooks["chat.message"]({ sessionID: SID, agent: "build" }, { message: {}, parts: [{ type: "text", text }] });
const events = (dir) => fs.readFileSync(path.join(dir, ".events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
const state = (dir) => JSON.parse(fs.readFileSync(path.join(dir, SID + ".json"), "utf8"));
const steps = (dir) => events(dir).filter((e) => /^closing-step-/.test(e.event)).map((e) => [e.event, e.via]);
const reply = async (hooks, finish = "stop", error) => hooks.event(ev("message.updated", { info: { role: "assistant", sessionID: SID, time: { created: 1, completed: 2 }, finish, ...(error ? { error: { name: error } } : {}) } }));
const idle = async (hooks, finish = "stop", error) => { await hooks.event(ev("session.status", { sessionID: SID, status: { type: "busy" } })); await reply(hooks, finish, error); await hooks.event(ev("session.status", { sessionID: SID, status: { type: "idle" } })); };
const view = async (hooks) => { const msgs = [{ info: { id: "msg_0", sessionID: SID, role: "user", time: { created: 1 } }, parts: [{ id: "p", type: "text", text: "Fix A. Also B." }] }]; await hooks["experimental.chat.messages.transform"]({}, { messages: msgs }); return msgs.map((m) => m.parts.map((p) => p.text).join("")).join("\n"); };
async function closed(file, opts, n = 1) {
  const x = await make(file, opts); await say(x.hooks, "Fix A. Also B.");
  await x.hooks.tool.start_multi_task.execute({}, ctx);
  await x.hooks.tool.file_tasks.execute({ tasks: [{ title: "A", details: "a" }, { title: "B", details: "b" }].slice(0, n) }, ctx);
  for (let i = 1; i <= n; i++) x.last = await x.hooks.tool.finish_task.execute({ id: i, handoff: "h", report: "r" }, ctx);
  return x;
}

for (const [impl, file] of Object.entries(IMPLS)) {
  test(`[${impl}] the features: c1's + two-step-close`, async () => {
    const f = events((await make(file)).dir)[0];
    assert.equal(f.version, process.env.OTD_IMPL_FILE ? f.version : "0.4.4c");
    assert.ok(f.features.includes("two-step-close"));
    assert.equal(events((await make(file, { twoStepClose: false })).dir)[0].features.includes("two-step-close"), false);
  });

  test(`[${impl}] step 1 as the last task closes; step 2 as the next turn, never in one message; then nothing more`, async () => {
    const { hooks, dir, last } = await closed(file, {}, 2);
    assert.equal(last, `Task 2 marked done.\n\n${STEP1("2 done")}`);
    assert.equal(await view(hooks), STEP1("2 done"), "the closing view starts with it");
    assert.doesNotMatch(STEP1("2 done"), /test|summary|report|lint|build/i);
    assert.doesNotMatch(STEP2, /re-read|requirement/i);
    assert.equal(state(dir).pending, null);
    await idle(hooks);
    assert.deepEqual([state(dir).pending.kind, state(dir).pending.text], ["closing-2", STEP2]);
    await say(hooks, STEP2);
    for (let i = 0; i < 3; i++) await idle(hooks);
    assert.equal(state(dir).pending, null);
    assert.deepEqual(steps(dir), [["closing-step-1", "tool"], ["closing-step-2", "followup"]]);
    for (const e of events(dir).filter((x) => /^closing-step-/.test(x.event))) assert.ok(e.t > 1e12 && e.session === SID);
    assert.ok(events(dir).find((e) => e.event === "closing-step-2").after_ms >= 0);
    assert.deepEqual(events(dir).filter((e) => e.event === "followup").map((e) => e.kind), ["closing-2"]);
    assert.ok(events(dir).some((e) => e.event === "delivered" && e.kind === "closing-2"));
    assert.doesNotMatch(STEP1("1 done") + STEP2, LEAK);
  });

  test(`[${impl}] the last task set aside: step 1 is a turn of its own, step 2 follows only once step 1 was delivered`, async () => {
    const x = await make(file); await say(x.hooks, "Fix A. Also B.");
    await x.hooks.tool.start_multi_task.execute({}, ctx); await x.hooks.tool.file_tasks.execute({ tasks: [{ title: "A", details: "a" }] }, ctx);
    for (let i = 0; i < 2; i++) { await idle(x.hooks); assert.equal(state(x.dir).pending.kind, "nudge"); await say(x.hooks, state(x.dir).pending.text); }
    await idle(x.hooks);
    const p = state(x.dir).pending;
    assert.equal(p.kind, "closing-1");
    assert.equal(p.text, `Task 1 of 1 (A) is set aside as unfinished.\n${STEP1("0 done, 1 set aside unfinished")}`);
    await say(x.hooks, p.text); await idle(x.hooks);
    assert.equal(state(x.dir).pending.kind, "closing-2");
    assert.deepEqual(steps(x.dir), [["closing-step-1", "followup"], ["closing-step-2", "followup"]]);
    // never delivered (something else was said): no step 2, no second step 1
    const y = await make(file); await say(y.hooks, "Fix A. Also B.");
    await y.hooks.tool.start_multi_task.execute({}, ctx); await y.hooks.tool.file_tasks.execute({ tasks: [{ title: "A", details: "a" }] }, ctx);
    for (let i = 0; i < 2; i++) { await idle(y.hooks); await say(y.hooks, state(y.dir).pending.text); }
    await idle(y.hooks); await say(y.hooks, "Please continue.");
    for (let i = 0; i < 3; i++) await idle(y.hooks);
    assert.equal(state(y.dir).pending, null);
    assert.deepEqual(steps(y.dir), [["closing-step-1", "followup"]]);
  });

  test(`[${impl}] a resumed process between the steps, and between deciding and sending step 2: once each`, async () => {
    const a = await closed(file); await a.hooks.dispose();
    const b = await make(file, {}, a.dir); await say(b.hooks, "Please continue."); await idle(b.hooks);
    assert.equal(state(a.dir).pending.kind, "closing-2"); await b.hooks.dispose();
    const c = await make(file, {}, a.dir); await say(c.hooks, STEP2); await idle(c.hooks); await c.hooks.dispose();
    const d = await make(file, {}, a.dir); await say(d.hooks, "Please continue."); await idle(d.hooks);
    assert.equal(state(a.dir).pending, null);
    assert.deepEqual(steps(a.dir), [["closing-step-1", "tool"], ["closing-step-2", "followup"]]);
  });

  test(`[${impl}] a compaction between the steps: step 2 once, after the stop`, async () => {
    const { hooks, dir } = await closed(file);
    await hooks["experimental.session.compacting"]({ sessionID: SID }, { context: [] });
    await hooks["experimental.chat.messages.transform"]({}, { messages: [{ info: { id: "x", sessionID: SID, role: "user", time: { created: 4e15 } }, parts: [] }] });
    await hooks.event(ev("session.compacted", { sessionID: SID }));
    assert.equal(state(dir).pending, null);
    await idle(hooks); assert.equal(state(dir).pending.kind, "closing-2"); await say(hooks, STEP2);
    await hooks["experimental.session.compacting"]({ sessionID: SID }, { context: [] }); await hooks.event(ev("session.compacted", { sessionID: SID }));
    await idle(hooks); assert.equal(state(dir).pending, null);
    assert.equal(steps(dir).length, 2);
  });

  // a compaction drops the turn's own message; the view must then open with the step being worked, not with the one already answered
  const T = 4e15, um = (id, parts, o = 0) => ({ info: { id, sessionID: SID, role: "user", time: { created: T + o } }, parts });
  const after = (...more) => [um("c", [{ id: "cp", type: "compaction", auto: true }]), { info: { id: "s", sessionID: SID, role: "assistant", summary: true, parentID: "c", time: { created: T + 1 } }, parts: [{ id: "sp", type: "text", text: "SUMMARY" }] }, ...more];
  const seen = async (hooks, msgs) => { const m = msgs.slice(); await hooks["experimental.chat.messages.transform"]({}, { messages: m }); return m.map((x) => (x.parts || []).map((p) => p.text || "").join("")).join("\n"); };
  test(`[${impl}] a compaction inside step 2: the view opens with step 2, not with step 1 again`, async () => {
    const head2 = `All tasks are closed (1 done).\n${STEP2}`;
    const { hooks, dir } = await closed(file); await idle(hooks);
    assert.ok((await seen(hooks, after())).startsWith(STEP1("1 done")), "decided, not delivered yet: step 1");
    await say(hooks, STEP2);
    const uncompacted = await seen(hooks, [um("u", [{ id: "t", type: "text", text: STEP2 }], 5)]);
    assert.ok(uncompacted.startsWith(STEP1("1 done")), "nothing compacted away: the view (and the cached prompt) is unchanged");
    const tail = await seen(hooks, after(um("u", [{ id: "t", type: "text", text: JSON.stringify(STEP2) }], 5)));
    assert.ok(tail.startsWith(STEP1("1 done")) && tail.split("Run the project's").length === 2, "step 2's own message still there: not said twice");
    const gone = await seen(hooks, after(um("n", [{ id: "k", type: "text", text: "Continue with the task.", synthetic: true }], 6)));
    assert.ok(gone.startsWith(head2), gone.slice(0, 120)); assert.doesNotMatch(gone, /Which requirement/);
    await hooks.dispose(); const b = await make(file, {}, dir);
    assert.ok((await seen(b.hooks, after())).startsWith(head2), "another process: the same");
    await say(b.hooks, "Now rename it."); assert.doesNotMatch(await seen(b.hooks, after()), /Run the project's full test suite/);
  });

  test(`[${impl}] step 1 ended by a cap, an error or an abort: no step 2 for that stop; the next normal stop has it`, async () => {
    for (const [finish, error] of [["length"], ["content-filter"], ["stop", "MessageAbortedError"], ["stop", "APIError"]]) {
      const { hooks, dir } = await closed(file);
      await idle(hooks, finish, error);
      assert.equal(state(dir).pending, null, `${finish} ${error}`);
      assert.deepEqual(steps(dir).length, 1);
      await say(hooks, "Please continue."); await idle(hooks);
      assert.equal(state(dir).pending.kind, "closing-2", `${finish} ${error}`);
    }
  });

  test(`[${impl}] the follow-up cap applies; no step is sent twice when one is not delivered`, async () => {
    const { hooks, dir } = await closed(file, { maxPrompts: 0 });
    for (let i = 0; i < 2; i++) await idle(hooks);
    assert.equal(state(dir).pending, null); assert.match(state(dir).stopped, /follow-up cap/);
    const y = await closed(file); await idle(y.hooks);
    await idle(y.hooks); await idle(y.hooks);                      // never sent: dropped at the next stop, not decided again
    assert.equal(state(y.dir).pending, null); assert.equal(steps(y.dir).length, 2);
    const z = await closed(file); await idle(z.hooks); await say(z.hooks, "Please continue."); await idle(z.hooks);
    assert.equal(state(z.dir).pending, null); assert.equal(steps(z.dir).length, 2);
  });

  test(`[${impl}] a new request instead of step 2 is the user's: no step 2 after it`, async () => {
    const { hooks, dir } = await closed(file);
    await say(hooks, "Never mind the rest, rename it."); for (let i = 0; i < 2; i++) await idle(hooks);
    assert.deepEqual(steps(dir).length, 1); assert.equal(state(dir).pending, null);
  });

  test(`[${impl}] step 1 finds a gap and adds a task: it is worked, step 1 is not said again, then step 2 once`, async () => {
    const { hooks, dir } = await closed(file);
    await hooks.tool.add_task.execute({ title: "C", details: "c" }, ctx);
    await idle(hooks); assert.equal(state(dir).pending.kind, "nudge"); await say(hooks, state(dir).pending.text);
    assert.equal(await hooks.tool.finish_task.execute({ id: 2, handoff: "h", report: "r" }, ctx), "Task 2 marked done.\n\nAll tasks are closed.");
    assert.doesNotMatch(await view(hooks), /Which requirement/);
    await idle(hooks); assert.equal(state(dir).pending.kind, "closing-2"); await say(hooks, STEP2); await idle(hooks);
    assert.equal(steps(dir).length, 2); assert.equal(state(dir).pending, null);
  });

  test(`[${impl}] a task added during step 1 and then set aside: step 2 still comes, once`, async () => {
    const { hooks, dir } = await closed(file);
    await hooks.tool.add_task.execute({ title: "C", details: "c" }, ctx);
    for (let i = 0; i < 2; i++) { await idle(hooks); assert.equal(state(dir).pending.kind, "nudge"); await say(hooks, state(dir).pending.text); }
    await idle(hooks); assert.equal(state(dir).pending.kind, "closing-2"); await say(hooks, STEP2); await idle(hooks);
    assert.equal(state(dir).pending, null); assert.equal(steps(dir).length, 2);
  });

  test(`[${impl}] singles (and no choice) get neither`, async () => {
    for (const how of ["start_single_task", null]) {
      const { hooks, dir } = await make(file); await say(hooks, "Fix it.");
      if (how) await hooks.tool[how].execute({}, ctx);
      await hooks.tool.finish_task.execute({ id: 1, handoff: "h", report: "r" }, ctx);
      for (let i = 0; i < 4; i++) { await idle(hooks); if (state(dir).pending) await say(hooks, state(dir).pending.text); }
      assert.deepEqual(steps(dir), []);
      assert.deepEqual(events(dir).filter((e) => e.event === "followup").map((e) => e.kind), how ? [] : ["choice"]);
    }
  });

  test(`[${impl}] where no follow-up can be sent (an interactive session) the closing request stays the one message`, async () => {
    const key = Symbol.for("opencode.interaction-mode"), had = globalThis[key];
    try {
      globalThis[key] = new Map([[SID, "interactive"]]);
      const { hooks, dir, last } = await closed(file);
      assert.match(last, ONE); assert.doesNotMatch(last, /Which requirement/);
      for (let i = 0; i < 2; i++) await idle(hooks);
      assert.equal(state(dir).pending, null); assert.deepEqual(steps(dir), []);
    } finally { if (had === undefined) delete globalThis[key]; else globalThis[key] = had; }
  });

  test(`[${impl}] off: c1's one message, no step, no follow-up`, async () => {
    const { hooks, dir, last } = await closed(file, { twoStepClose: false });
    assert.match(last, ONE); await idle(hooks);
    assert.equal(state(dir).pending, null); assert.deepEqual(steps(dir), []); assert.equal("closing" in state(dir), false);
  });
}
