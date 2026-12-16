// 0.4.4d (multi_turn_reset, on by default; off = 0.4.4c exactly):
// In long-running sessions, once every task of a filed list is closed, a new user turn resets the finished batch cleanly
// so:
//   - `<task_planning>` choice (start_single_task vs start_multi_task) asks again cleanly;
//   - calling `file_tasks` with a new batch replaces the cleared list starting at task 1 instead of appending onto finished tasks;
//   - `add_task` still appends tasks while a batch has open work;
//   - `file_tasks` still refuses to wipe an in-progress batch while tasks are still open;
//   - `LIMITS.tasks` (40) never fills up across many consecutive completed turns.
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runScript } from "./script.mjs";
import { V45_OFF } from "./v4-off.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const V44C = path.join(HERE, "fixtures/opencode-task-driver-0.4.4c.js");
const IMPLS = process.env.OTD_IMPL_FILE
  ? { [path.basename(process.env.OTD_IMPL_FILE)]: path.resolve(process.env.OTD_IMPL_FILE) }
  : { src: path.join(HERE, "../src/plugin.js"), dist: path.join(HERE, "../dist/opencode-task-driver.js") };

const SID = "ses_v44d", ctx = { sessionID: SID, messageID: "m", agent: "build" };
const ev = (type, properties) => ({ event: { type, properties } });
const say = (hooks, text, sid = SID) => hooks["chat.message"]({ sessionID: sid, agent: "build" }, { message: {}, parts: [{ type: "text", text }] });
const state = (dir, sid = SID) => JSON.parse(fs.readFileSync(path.join(dir, sid + ".json"), "utf8"));
const events = (dir) => fs.readFileSync(path.join(dir, ".events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
const idle = async (hooks) => {
  await hooks.event(ev("session.status", { sessionID: SID, status: { type: "busy" } }));
  await hooks.event(ev("message.updated", { info: { role: "assistant", sessionID: SID, time: { created: 1, completed: 2 }, finish: "stop" } }));
  await hooks.event(ev("session.status", { sessionID: SID, status: { type: "idle" } }));
};
async function make(file, opts = {}, dir = fs.mkdtempSync(path.join(os.tmpdir(), "otd-v44d-"))) {
  delete process.env.OPENCODE_TASK_DRIVER;
  const mod = await import(pathToFileURL(file).href + "?" + Math.random());
  return { hooks: await mod.TaskDriver({ client: { session: {} }, directory: "/nonexistent-dir" }, { dir, delivery: "file", mode: "focus", continueTexts: ["Please continue."], ...V45_OFF, ...opts }), dir };
}
let n = 0;
async function call(hooks, tool, args = {}) {
  const id = "c" + (++n);
  try { await hooks["tool.execute.before"]({ tool, sessionID: SID, callID: id }, { args }); } catch { return "REFUSED"; }
  await hooks["tool.execute.after"]({ tool, sessionID: SID, callID: id, args }, { title: "", output: "ok", metadata: {} });
  return "RAN";
}
async function view(hooks, msgs) {
  await hooks["experimental.chat.messages.transform"]({}, { messages: msgs });
  const sys = { system: ["Base system prompt."] };
  await hooks["experimental.chat.system.transform"]({ sessionID: SID }, sys);
  return sys.system.join("\n\n");
}
const steps = { todos: [{ content: "work", status: "in_progress", priority: "high" }] };
async function settle(x, k = 6) { for (let i = 0; i < k; i++) { await idle(x.hooks); const p = state(x.dir).pending; if (!p) return; await say(x.hooks, p.text); } }

for (const [impl, file] of Object.entries(IMPLS)) {
  test(`[${impl}] Turn 2 after completed multi-task Turn 1 clears finished list on new set, resets choice & closing pass, and preserves add_task mid-batch`, async () => {
    const x = await make(file);

    // Turn 1: file 2 tasks, complete both cleanly
    await say(x.hooks, "Turn 1: fix A and fix B.");
    const msg1 = [{ info: { id: "m1", sessionID: SID, role: "user", time: { created: 10 } }, parts: [{ id: "p1", type: "text", text: "Turn 1: fix A and fix B." }] }];
    assert.match(await view(x.hooks, msg1), /start_multi_task\(\)/);
    await x.hooks.tool.start_multi_task.execute({}, ctx);
    await x.hooks.tool.file_tasks.execute({ tasks: [{ title: "Fix A", details: "Fix A." }, { title: "Fix B", details: "Fix B." }] }, ctx);
    await call(x.hooks, "todowrite", steps);
    await call(x.hooks, "edit", { filePath: "a.js" });
    await x.hooks.tool.finish_task.execute({ id: 1, handoff: "done A", report: "fixed A" }, ctx);
    await call(x.hooks, "todowrite", steps);
    await call(x.hooks, "edit", { filePath: "b.js" });
    await x.hooks.tool.finish_task.execute({ id: 2, handoff: "done B", report: "fixed B" }, ctx);
    await settle(x);

    const afterTurn1 = state(x.dir);
    assert.equal(afterTurn1.tasks.length, 2);
    assert.ok(afterTurn1.tasks.every((t) => t.status === "done"));
    const boundaryAfterTurn1 = afterTurn1.boundary.n;

    // Turn 2: new user prompt arrives after Turn 1 completed
    await say(x.hooks, "Turn 2: now implement X, Y, and also Z.");
    const t2 = afterTurn1.boundary.at + 1;
    const m2 = { info: { id: "m2", sessionID: SID, role: "user", time: { created: t2 } }, parts: [{ id: "p2", type: "text", text: "Turn 2: now implement X, Y, and also Z." }] };
    const msg2 = [
      ...msg1,
      { info: { id: "a1_close", sessionID: SID, role: "assistant", time: { created: t2 - 1 } }, parts: [{ id: "pa1", type: "text", text: "Turn 1 final summary." }] },
      m2,
    ];
    const sys2 = await view(x.hooks, msg2);
    assert.match(sys2, /start_multi_task\(\)/, "fresh start choice shown on Turn 2");
    assert.doesNotMatch(sys2, /Fix A|Fix B/, "completed Turn 1 tasks cleared from system block");
    assert.deepEqual(msg2.map((m) => m.info.id), ["m2"], "Turn 1 messages and closing assistant reply remain pruned from context on Turn 2");
    // hide_tools: task tools hidden again until start_multi_task
    assert.equal(m2.info.tools.file_tasks, false);

    // Mid-batch append + refusal check on Turn 2
    await x.hooks.tool.start_multi_task.execute({}, ctx);
    await x.hooks.tool.file_tasks.execute({ tasks: [{ title: "Impl X", details: "Implement X." }, { title: "Impl Y", details: "Implement Y." }] }, ctx);
    const sMid = state(x.dir);
    assert.deepEqual(sMid.tasks.map((t) => [t.id, t.title]), [[1, "Impl X"], [2, "Impl Y"]], "Turn 2 starts at task 1 with old list cleared");
    assert.match(sMid.request, /Turn 2: now implement X/);

    // Attempting file_tasks while Turn 2 still has open tasks refuses (does not wipe active work)
    const errRes = await x.hooks.tool.file_tasks.execute({ tasks: [{ title: "Oops", details: "No." }] }, ctx);
    assert.match(errRes, /^Error: 2 tasks are already filed; use add_task/);

    // Explicit append via add_task works mid-batch
    const addRes = await x.hooks.tool.add_task.execute({ title: "Impl Z", details: "Implement Z." }, ctx);
    assert.match(addRes, /^Added task 3 of 3: Impl Z\./);

    await call(x.hooks, "todowrite", steps);
    await call(x.hooks, "edit", { filePath: "x.js" });
    await new Promise((r) => setTimeout(r, 5));
    await x.hooks.tool.finish_task.execute({ id: 1, handoff: "done X", report: "X" }, ctx);
    const sTask2 = state(x.dir);
    assert.ok(sTask2.boundary.n > boundaryAfterTurn1, "boundary id advances monotonically across turns");

    await call(x.hooks, "todowrite", steps);
    await call(x.hooks, "edit", { filePath: "y.js" });
    await x.hooks.tool.finish_task.execute({ id: 2, handoff: "done Y", report: "Y" }, ctx);
    await call(x.hooks, "todowrite", steps);
    await call(x.hooks, "edit", { filePath: "z.js" });
    const close3 = await x.hooks.tool.finish_task.execute({ id: 3, handoff: "done Z", report: "Z" }, ctx);
    assert.match(close3, /Run the project's tests once/, "Turn 2 gets its own fresh closing pass");
    await settle(x);

    // Turn 3: switching back to a single task after a multi-task Turn 2 works cleanly
    await say(x.hooks, "Turn 3: quick question, what port does it listen on?");
    const t3 = state(x.dir).boundary.at + 1;
    const msg3 = [...msg2, { info: { id: "m3", sessionID: SID, role: "user", time: { created: t3 } }, parts: [{ id: "p3", type: "text", text: "Turn 3: quick question, what port does it listen on?" }] }];
    assert.match(await view(x.hooks, msg3), /start_multi_task\(\)/);
    assert.deepEqual(msg3.map((m) => m.info.id), ["m3"], "Turn 2 messages remain pruned on Turn 3");
    await x.hooks.tool.start_single_task.execute({}, ctx);
    assert.equal(state(x.dir).tasks.length, 1);
    assert.equal(state(x.dir).tasks[0].implicit, true);
  });

  test(`[${impl}] Summarizer view also stays bounded across multi-turn resets (never leaks old turns into compaction)`, async () => {
    const x = await make(file);
    await say(x.hooks, "Batch 1: work.");
    const m1 = { info: { id: "m1", sessionID: SID, role: "user", time: { created: 10 } }, parts: [{ id: "p1", type: "text", text: "Batch 1" }] };
    const a1 = { info: { id: "a1", sessionID: SID, role: "assistant", time: { created: 20 } }, parts: [{ id: "pa1", type: "text", text: "Huge history".repeat(500) }] };
    await x.hooks.tool.start_multi_task.execute({}, ctx);
    await x.hooks.tool.file_tasks.execute({ tasks: [{ title: "T1", details: "T1." }] }, ctx);
    await call(x.hooks, "todowrite", steps);
    await call(x.hooks, "edit", { filePath: "a.js" });
    await x.hooks.tool.finish_task.execute({ id: 1, handoff: "done", report: "done" }, ctx);
    await settle(x);
    const bAt = state(x.dir).boundary.at;

    await say(x.hooks, "Batch 2: next wake.");
    const m2 = { info: { id: "m2", sessionID: SID, role: "user", time: { created: bAt + 100 } }, parts: [{ id: "p2", type: "text", text: "Batch 2" }] };
    const msgs = [m1, a1, m2];
    await x.hooks["experimental.session.compacting"]({ sessionID: SID }, { context: [] });
    await x.hooks["experimental.chat.messages.transform"]({}, { messages: msgs });
    assert.deepEqual(msgs.map((m) => m.info.id), ["m2"]);
  });

  test(`[${impl}] Long multi-turn session does not hit LIMITS.tasks (40) across many completed turns`, async () => {
    const x = await make(file);
    for (let turn = 1; turn <= 6; turn++) {
      await say(x.hooks, `Turn ${turn}: run 10 tasks.`);
      await x.hooks.tool.start_multi_task.execute({}, ctx);
      const batch = Array.from({ length: 10 }, (_, i) => ({ title: `T${turn}-${i + 1}`, details: `Do ${turn}-${i + 1}` }));
      const filed = await x.hooks.tool.file_tasks.execute({ tasks: batch }, ctx);
      assert.match(filed, /^Filed 10 tasks:/, `turn ${turn} filed cleanly`);
      for (let i = 1; i <= 10; i++) {
        await call(x.hooks, "todowrite", steps);
        await call(x.hooks, "edit", { filePath: `f${turn}_${i}.js` });
        await x.hooks.tool.finish_task.execute({ id: i, handoff: "h", report: "r" }, ctx);
      }
      await settle(x);
    }
    const evs = events(x.dir).filter((e) => e.event === "implicit-task");
    assert.equal(evs.length, 6);
    assert.ok(evs.every((e) => e.id === 1), "each completed turn restarted cleanly at id 1 (60 tasks total > 40 cap)");
  });

  test(`[${impl}] multiTurnReset: false + V45_OFF matches 0.4.4c script records and feature set`, async () => {
    const on = events((await make(file)).dir)[0];
    assert.ok(on.features.includes("multi-turn-reset"));
    assert.equal(on.version, "0.4.6");
    const off = events((await make(file, { multiTurnReset: false })).dir)[0];
    assert.ok(!off.features.includes("multi-turn-reset"));
    for (const delivery of ["prompt", "file"]) {
      const old = await runScript(V44C, "focus", delivery, {});
      const cur = await runScript(file, "focus", delivery, { multiTurnReset: false, ...V45_OFF });
      assert.equal(cur.length, old.length);
      for (let i = 0; i < old.length; i++) assert.deepEqual(cur[i], old[i], `${delivery} step ${i}: ${old[i][0]}`);
    }
  });
}

test("the 0.4.4c fixture is the v0.4.4c build (sha256 pinned)", () => {
  assert.equal(crypto.createHash("sha256").update(fs.readFileSync(V44C)).digest("hex"), "92b316a04cdda30731b8d3c0c8dc1af16ccf074f6efa2720c73c9cfc54c77697");
});
