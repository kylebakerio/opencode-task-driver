// 0.4.4c (v4.4c, Kyle 12-08 evening: make the "easy improvements" closing line standard):
//  (1) improveCheck (on by default): after the edge-check turn (0.4.4b), ONE more closing follow-up when the request changed a file:
//        "Did you see any obvious candidates for easy improvements to the code you had your hands in? If so, propose them to the
//         user as optional follow-up tasks."
//      Nothing follows it for that request. With edgeCheck off it is the first (and only) closing turn.
//  (2) continueLast (on by default): opencode's own post-compaction turn ("Continue if you have next steps, or stop and ask ...")
//      never reaches the model. In its place: 'Continue with the last request: "<the last request, quoted>" If it is already
//      done, give a short status summary instead.' -- the last request being the last user-side message (the user's words or
//      the driver's own delivered follow-up, the closing lines included); a filed task list with an open task names it
//      ("Continue with: task N: <title>. ..."). The pilot's bug: a compaction inside the proposals turn plus opencode's "Continue
//      if you have next steps" made the model implement its own proposals.
// Both off = 0.4.4b exactly (the frozen fixture). Failing-first: OTD_IMPL_FILE=test/fixtures/opencode-task-driver-0.4.4b.js.
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runScript } from "./script.mjs";
import { V44D_OFF } from "./v4-off.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const V44B = path.join(HERE, "fixtures/opencode-task-driver-0.4.4b.js");
const IMPLS = process.env.OTD_IMPL_FILE ? { [path.basename(process.env.OTD_IMPL_FILE)]: path.resolve(process.env.OTD_IMPL_FILE) }
  : { src: path.join(HERE, "../src/plugin.js"), dist: path.join(HERE, "../dist/opencode-task-driver.js") };
const EDGE = "Are there any edge cases you might have missed in this implementation? Check them and fix any you find. If you find nothing, leave the code as it is and say so.";
const IMPROVE = "Did you see any obvious candidates for easy improvements to the code you had your hands in? If so, propose them to the user as optional follow-up tasks.";
const STOP_ASK = "Continue if you have next steps, or stop and ask for clarification if you are unsure how to proceed.";
const TAIL = "If it is already done, give a short status summary instead.";
const LEAK = /benchmark|harness|grading|hidden test|graded/i;
const SID = "ses_close", ctx = { sessionID: SID, messageID: "m", agent: "build" };
const ev = (type, properties) => ({ event: { type, properties } });
async function make(file, opts = {}, dir = fs.mkdtempSync(path.join(os.tmpdir(), "otd-close-"))) {
  delete process.env.OPENCODE_TASK_DRIVER;
  const mod = await import(pathToFileURL(file).href + "?" + Math.random());
  return { hooks: await mod.TaskDriver({ client: { session: {} }, directory: "/nonexistent-dir" }, { dir, delivery: "file", mode: "focus", continueTexts: ["Please continue."], ...V44D_OFF, ...opts }), dir };
}
const say = (hooks, text, sid = SID) => hooks["chat.message"]({ sessionID: sid, agent: "build" }, { message: {}, parts: [{ type: "text", text }] });
const events = (dir) => fs.readFileSync(path.join(dir, ".events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
const state = (dir) => JSON.parse(fs.readFileSync(path.join(dir, SID + ".json"), "utf8"));
const kinds = (dir) => events(dir).filter((e) => e.event === "followup").map((e) => e.kind);
const idle = async (hooks) => {
  await hooks.event(ev("session.status", { sessionID: SID, status: { type: "busy" } }));
  await hooks.event(ev("message.updated", { info: { role: "assistant", sessionID: SID, time: { created: 1, completed: 2 }, finish: "stop" } }));
  await hooks.event(ev("session.status", { sessionID: SID, status: { type: "idle" } }));
};
let n = 0;
async function call(hooks, tool, args = {}) {
  const id = "c" + (++n);
  try { await hooks["tool.execute.before"]({ tool, sessionID: SID, callID: id }, { args }); } catch (e) { return "REFUSED"; }
  await hooks["tool.execute.after"]({ tool, sessionID: SID, callID: id, args }, { title: "", output: "ok", metadata: {} });
  return "RAN";
}
const steps = { todos: [{ content: "fix it", status: "in_progress", priority: "high" }] };
async function settle(x, k = 6) { for (let i = 0; i < k; i++) { await idle(x.hooks); const p = state(x.dir).pending; if (!p) return; await say(x.hooks, p.text); } }
const REQUEST = "Fix the bug in a.js.";
async function singleWrite(file, opts, write = ["edit", { filePath: "a.js" }]) {
  const x = await make(file, opts); await say(x.hooks, REQUEST);
  await x.hooks.tool.start_single_task.execute({}, ctx);
  await call(x.hooks, "read", { filePath: "a.js" }); await call(x.hooks, "todowrite", steps);
  x.wrote = await call(x.hooks, write[0], write[1]);
  return x;
}
// the model's view right after a compaction: opencode's compaction request, the summary, its own continue turn
const afterCompaction = (sid = SID, cont = { id: "pk", type: "text", text: STOP_ASK, synthetic: true, metadata: { compaction_continue: true } }, t0 = 100) => [
  { info: { id: "msg_c", sessionID: sid, role: "user", time: { created: t0 } }, parts: [{ id: "pc", type: "compaction", auto: true }] },
  { info: { id: "msg_s", sessionID: sid, role: "assistant", time: { created: t0 + 1 }, summary: true, parentID: "msg_c" }, parts: [{ id: "ps", type: "text", text: "## Objective\n- x" }] },
  { info: { id: "msg_k", sessionID: sid, role: "user", time: { created: t0 + 2 } }, parts: [cont] },
];
async function view(hooks, msgs) { await hooks["experimental.chat.messages.transform"]({}, { messages: msgs }); return msgs; }
const textOf = (msgs) => msgs.flatMap((m) => (m.parts || []).filter((p) => p && p.type === "text").map((p) => p.text || "")).join("\n---\n");
const lastUser = (msgs) => { const u = [...msgs].reverse().find((m) => m.info.role === "user"); return (u.parts || []).filter((p) => p.type === "text").map((p) => p.text).join("\n"); };

test("the texts: the improvements line word for word; the continue line's tail; plain workflow words", () => {
  for (const t of [IMPROVE, TAIL, "Continue with the last request:"]) assert.doesNotMatch(t, LEAK);
});

for (const [impl, file] of Object.entries(IMPLS)) {
  test(`[${impl}] the features: improve-check and continue-last on by default, each off by its option; version 0.4.4c`, async () => {
    const f = async (o) => events((await make(file, o)).dir)[0];
    const on = await f(); assert.ok(on.features.includes("improve-check")); assert.ok(on.features.includes("continue-last"));
    if (!process.env.OTD_IMPL_FILE) assert.equal(on.version, "0.4.6");
    const off = await f({ improveCheck: false, continueLast: false });
    assert.deepEqual(off.features, on.features.filter((k) => k !== "improve-check" && k !== "continue-last"));
  });

  test(`[${impl}] one task that changed a file: the edge check, then the improvements line, then nothing`, async () => {
    const x = await singleWrite(file); assert.equal(x.wrote, "RAN");
    await idle(x.hooks); assert.deepEqual([state(x.dir).pending.kind, state(x.dir).pending.text], ["edge-check", EDGE]);
    await say(x.hooks, EDGE);
    await idle(x.hooks); assert.deepEqual([state(x.dir).pending.kind, state(x.dir).pending.text], ["improve-check", IMPROVE]);
    await say(x.hooks, IMPROVE); await settle(x);
    assert.deepEqual(kinds(x.dir), ["edge-check", "improve-check"]);
  });

  test(`[${impl}] edgeCheck off: the improvements line is the only closing turn; improveCheck off: 0.4.4b's edge check alone`, async () => {
    const a = await singleWrite(file, { edgeCheck: false }); await settle(a); assert.deepEqual(kinds(a.dir), ["improve-check"]);
    const b = await singleWrite(file, { improveCheck: false }); await settle(b); assert.deepEqual(kinds(b.dir), ["edge-check"]);
  });

  test(`[${impl}] a request that changed nothing gets neither; a new request with a change gets both again`, async () => {
    const x = await make(file); await say(x.hooks, "What does a.js do?");
    await x.hooks.tool.start_single_task.execute({}, ctx); await call(x.hooks, "read", { filePath: "a.js" });
    await settle(x); assert.deepEqual(kinds(x.dir), []);
    await say(x.hooks, "Now fix b.js.");
    await x.hooks.tool.start_single_task.execute({}, ctx); await call(x.hooks, "todowrite", steps); await call(x.hooks, "write", { filePath: "b.js" });
    await settle(x); assert.deepEqual(kinds(x.dir), ["edge-check", "improve-check"]);
  });

  test(`[${impl}] after a compaction the model never sees opencode's continue turn: it sees the last request, quoted, and the status-summary way out`, async () => {
    const x = await singleWrite(file); await call(x.hooks, "edit", { filePath: "a.js" });
    const m = await view(x.hooks, afterCompaction());
    assert.doesNotMatch(textOf(m), /Continue if you have next steps/);
    assert.equal(lastUser(m), `Continue with the last request: "${REQUEST}" ${TAIL}`);
  });

  test(`[${impl}] PROPOSALS THEN COMPACTION: a compaction inside the improvements turn restates the improvements line, never the task or "continue if you have next steps"`, async () => {
    const x = await singleWrite(file); await idle(x.hooks);                          // the final answer -> the edge check
    await say(x.hooks, EDGE); await idle(x.hooks); assert.equal(state(x.dir).pending.kind, "improve-check");
    await say(x.hooks, IMPROVE);                                                     // the improvements turn is under way ...
    const m = await view(x.hooks, afterCompaction());                               // ... and opencode compacts inside it
    const all = textOf(m);
    assert.doesNotMatch(all, /Continue if you have next steps/);
    assert.equal(lastUser(m), `Continue with the last request: "${IMPROVE}" ${TAIL}`);
    assert.doesNotMatch(lastUser(m), /Fix the bug/, "not the task: the model would go back to work on it");
    assert.doesNotMatch(all, /My latest request, repeated word for word:\n\nFix the bug/, "the anchor does not call the task the latest request");
  });

  test(`[${impl}] the closing lines sent as user messages (an outside driver's way) are the last request too`, async () => {
    const x = await singleWrite(file, { edgeCheck: false, improveCheck: false }); await settle(x);
    await say(x.hooks, IMPROVE);                                                     // an outside driver sends the line itself
    const m = await view(x.hooks, afterCompaction());
    assert.equal(lastUser(m), `Continue with the last request: "${IMPROVE}" ${TAIL}`);
  });

  test(`[${impl}] opencode's continue text sent as a typed message (an outside driver's compact-and-retry) is replaced too, and is no new request`, async () => {
    const x = await singleWrite(file);
    await say(x.hooks, STOP_ASK);
    const m = await view(x.hooks, afterCompaction(SID, { id: "pk", type: "text", text: STOP_ASK }));
    assert.equal(lastUser(m), `Continue with the last request: "${REQUEST}" ${TAIL}`);
  });

  test(`[${impl}] a continue line, once shown, never changes: a later request leaves the earlier turn as the model saw it (its history and the prompt cache stay)`, async () => {
    const x = await singleWrite(file); await idle(x.hooks);                          // the final answer -> the edge check pending
    const first = await view(x.hooks, afterCompaction());                            // a compaction before the edge check went out
    assert.equal(lastUser(first), `Continue with the last request: "${REQUEST}" ${TAIL}`);
    await say(x.hooks, EDGE);                                                        // the edge check delivered: the last request now
    const later = await view(x.hooks, [...afterCompaction(), { info: { id: "msg_e", sessionID: SID, role: "user", time: { created: 103 } }, parts: [{ id: "pe", type: "text", text: EDGE }] }]);
    const cont = later.find((m) => m.info.id === "msg_k");
    assert.equal(cont.parts[0].text, `Continue with the last request: "${REQUEST}" ${TAIL}`, "the earlier continue turn reads as it did");
    const again = await view(x.hooks, afterCompaction(SID, { id: "pk2", type: "text", text: STOP_ASK, synthetic: true, metadata: { compaction_continue: true } }, 500).map((m) => ({ ...m, info: { ...m.info, id: m.info.id + "2" } })));
    assert.equal(lastUser(again), `Continue with the last request: "${EDGE}" ${TAIL}`, "a new compaction's turn quotes the request of its time");
  });

  test(`[${impl}] a filed task list with an open task: "Continue with: task N: <title>."`, async () => {
    const x = await make(file); await say(x.hooks, "Fix A. Also B.");
    await x.hooks.tool.start_multi_task.execute({}, ctx);
    await x.hooks.tool.file_tasks.execute({ tasks: [{ title: "Fix A", details: "a" }, { title: "Fix B", details: "b" }] }, ctx);
    await call(x.hooks, "todowrite", steps); await call(x.hooks, "edit", { filePath: "a.js" });
    await x.hooks.tool.finish_task.execute({ id: 1, handoff: "h", report: "r" }, ctx);
    const m = await view(x.hooks, afterCompaction(SID, undefined, Date.now() + 60000));   // a compaction inside task 2
    assert.equal(lastUser(m), `Continue with: task 2: Fix B. ${TAIL}`);
  });

  test(`[${impl}] a long request is quoted clipped; a session with nothing on file (a sub-agent) gets the line without a quote`, async () => {
    const long = "Fix the bug in a.js. " + "Some more context about the bug. ".repeat(80);
    const x = await make(file); await say(x.hooks, long);
    await x.hooks.tool.start_single_task.execute({}, ctx);
    const m = await view(x.hooks, afterCompaction());
    const u = lastUser(m); assert.ok(u.startsWith('Continue with the last request: "Fix the bug in a.js.'), u.slice(0, 80));
    assert.ok(u.length < 800, `clipped: ${u.length}`); assert.ok(u.endsWith(TAIL));
    const child = await view(x.hooks, afterCompaction("ses_child"));
    assert.equal(lastUser(child), `Continue with the last request. ${TAIL}`);
  });

  test(`[${impl}] continueLast: false leaves 0.4.4b's view ("Continue with the task.")`, async () => {
    const x = await singleWrite(file, { continueLast: false });
    const m = await view(x.hooks, afterCompaction());
    assert.equal(lastUser(m), "Continue with the task.");
  });
}

test("the 0.4.4b fixture is the v0.4.4b release's build (sha256 pinned)", () => {
  assert.equal(crypto.createHash("sha256").update(fs.readFileSync(V44B)).digest("hex"), "0919b976f07b283057bb3e5049007723f9e42c9dc59fb896fb2eb6447d41edaf");
});

for (const [impl, file] of Object.entries(process.env.OTD_IMPL_FILE ? {} : IMPLS)) {
  for (const delivery of ["prompt", "file"]) {
    for (const [label, extra] of [["defaults", {}], ["edgeCheck off", { edgeCheck: false }], ["todo on", { todo: true }], ["shortClose off", { shortClose: false }]]) {
      test(`[${impl}] focus with improveCheck and continueLast off, ${label} (delivery ${delivery}): records exactly what 0.4.4b recorded`, async () => {
        const old = await runScript(V44B, "focus", delivery, extra);
        const cur = await runScript(file, "focus", delivery, { ...extra, improveCheck: false, continueLast: false, ...V44D_OFF });
        assert.equal(cur.length, old.length);
        for (let i = 0; i < old.length; i++) assert.deepEqual(cur[i], old[i], `step ${i}: ${old[i][0]}`);
      });
    }
  }
  test(`[${impl}] tasks and enforce are 0.4.4b's exactly`, async () => {
    for (const mode of ["tasks", "enforce"]) assert.deepEqual(await runScript(file, mode, "file"), await runScript(V44B, mode, "file"), mode);
  });
}
