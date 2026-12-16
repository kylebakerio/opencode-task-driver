// 0.4.5 (collected_close, on by default; off = 0.4.4d closing behavior via V45_OFF):
//   - edgeCheck stays ON by default (fixes edge cases before improve-check), while edge-check findings are NOT
//     included in the collected final response;
//   - when a multi-task (or single-task write) request closes with improve-check, the closing summary and the
//     suggested improvements are collected and returned in one collected output response with Markdown headers:
//       "## Summary" and "## Suggested improvements".
//   - when a multi-task list changed no files, the closing prompt asks for both Markdown sections directly.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const IMPLS = process.env.OTD_IMPL_FILE
  ? { [path.basename(process.env.OTD_IMPL_FILE)]: path.resolve(process.env.OTD_IMPL_FILE) }
  : { src: path.join(HERE, "../src/plugin.js"), dist: path.join(HERE, "../dist/opencode-task-driver.js") };

const EDGE = "Are there any edge cases you might have missed in this implementation? Check them and fix any you find. If you find nothing, leave the code as it is and say so.";
const IMPROVE = "Did you see any obvious candidates for easy improvements to the code you had your hands in? If so, propose them to the user as optional follow-up tasks.";
const SID = "ses_v45col", ctx = { sessionID: SID, messageID: "m", agent: "build" };
const ev = (type, properties) => ({ event: { type, properties } });
const say = (hooks, text) => hooks["chat.message"]({ sessionID: SID, agent: "build" }, { message: {}, parts: [{ type: "text", text }] });
const state = (dir) => JSON.parse(fs.readFileSync(path.join(dir, SID + ".json"), "utf8"));
const events = (dir) => fs.readFileSync(path.join(dir, ".events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
const kinds = (dir) => events(dir).filter((e) => e.event === "followup").map((e) => e.kind);

async function make(file, opts = {}) {
  delete process.env.OPENCODE_TASK_DRIVER;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "otd-v45col-"));
  const mod = await import(pathToFileURL(file).href + "?" + Math.random());
  return {
    hooks: await mod.TaskDriver({ client: { session: {} }, directory: "/nonexistent-dir" }, { dir, delivery: "file", mode: "focus", continueTexts: ["Please continue."], ...opts }),
    dir,
  };
}

let callSeq = 0;
async function call(hooks, tool, args = {}) {
  const id = "c" + (++callSeq);
  try { await hooks["tool.execute.before"]({ tool, sessionID: SID, callID: id }, { args }); } catch (e) { return String(e.message || e); }
  await hooks["tool.execute.after"]({ tool, sessionID: SID, callID: id, args }, { title: "", output: "ok", metadata: {} });
  return "RAN";
}
const steps = { todos: [{ content: "step", status: "in_progress", priority: "high" }] };

async function emitAssistantText(hooks, messageID, text) {
  await hooks.event(ev("session.status", { sessionID: SID, status: { type: "busy" } }));
  await hooks.event(ev("message.updated", { info: { id: messageID, role: "assistant", sessionID: SID, time: { created: 1, completed: 2 }, finish: "stop" } }));
  const out = { text };
  await hooks["experimental.text.complete"]({ sessionID: SID, messageID, partID: `${messageID}_p0` }, out);
  await hooks.event(ev("session.status", { sessionID: SID, status: { type: "idle" } }));
  return out.text;
}

for (const [impl, file] of Object.entries(IMPLS)) {
  test(`[${impl}] 0.4.5 defaults: collected-close, edge-check, and improve-check are all on by default`, async () => {
    const x = await make(file);
    const loaded = events(x.dir)[0];
    assert.equal(loaded.version, "0.4.6");
    assert.ok(loaded.features.includes("collected-close"));
    assert.ok(loaded.features.includes("edge-check"));
    assert.ok(loaded.features.includes("improve-check"));
  });

  test(`[${impl}] multi-task with file edits: runs edge-check then improve-check, collects Turn 1 summary + improvements under ## headers`, async () => {
    const x = await make(file);
    await say(x.hooks, "Fix A ~!@ Fix B");
    await call(x.hooks, "todowrite", steps);
    await call(x.hooks, "edit", { filePath: "a.js" });
    await x.hooks.tool.finish_task.execute({ id: 1, handoff: "A done", report: "Fixed A" }, ctx);
    await call(x.hooks, "todowrite", steps);
    await call(x.hooks, "edit", { filePath: "b.js" });
    const closeMsg = await x.hooks.tool.finish_task.execute({ id: 2, handoff: "B done", report: "Fixed B" }, ctx);
    assert.match(closeMsg, /Run the project's tests once/);

    const turn1 = await emitAssistantText(x.hooks, "msg_a1", "Updated a.js and b.js; all 12 tests pass.");
    assert.equal(turn1, "Updated a.js and b.js; all 12 tests pass.");
    assert.deepEqual([state(x.dir).pending.kind, state(x.dir).pending.text], ["edge-check", EDGE]);

    await say(x.hooks, EDGE);
    const turn2 = await emitAssistantText(x.hooks, "msg_a2", "No edge cases found.");
    assert.equal(turn2, "No edge cases found.");
    assert.deepEqual([state(x.dir).pending.kind, state(x.dir).pending.text], ["improve-check", IMPROVE]);
    assert.deepEqual(kinds(x.dir), ["edge-check", "improve-check"]);

    await say(x.hooks, IMPROVE);
    const turn3 = await emitAssistantText(x.hooks, "msg_a3", "1. Extract shared helper in a.js.");
    assert.equal(
      turn3,
      "## Summary\nUpdated a.js and b.js; all 12 tests pass.\n\n## Suggested improvements\n1. Extract shared helper in a.js."
    );
    assert.equal(state(x.dir).pending, null);
    assert.ok(events(x.dir).some((e) => e.event === "collected-close"));
  });

  test(`[${impl}] edgeCheck: false skips edge-check and still collects ## Summary and ## Suggested improvements`, async () => {
    const x = await make(file, { edgeCheck: false });
    await say(x.hooks, "Fix A ~!@ Fix B");
    await call(x.hooks, "todowrite", steps);
    await call(x.hooks, "edit", { filePath: "a.js" });
    await x.hooks.tool.finish_task.execute({ id: 1, handoff: "A done", report: "Fixed A" }, ctx);
    await x.hooks.tool.finish_task.execute({ id: 2, handoff: "B done", report: "Fixed B" }, ctx);

    await emitAssistantText(x.hooks, "msg_b1", "Summary of A and B.");
    assert.deepEqual(kinds(x.dir), ["improve-check"]);
    await say(x.hooks, IMPROVE);
    const turn2 = await emitAssistantText(x.hooks, "msg_b2", "None.");
    assert.equal(turn2, "## Summary\nSummary of A and B.\n\n## Suggested improvements\nNone.");
  });

  test(`[${impl}] multi-task with no assistant summary text falls back to task reports for ## Summary`, async () => {
    const x = await make(file, { edgeCheck: false });
    await say(x.hooks, "Fix A ~!@ Fix B");
    await call(x.hooks, "todowrite", steps);
    await call(x.hooks, "edit", { filePath: "a.js" });
    await x.hooks.tool.finish_task.execute({ id: 1, handoff: "h1", report: "Fixed A in a.js" }, ctx);
    await call(x.hooks, "todowrite", steps);
    await x.hooks.tool.finish_task.execute({ id: 2, handoff: "h2", report: "Verified B" }, ctx);

    await hooksIdleOnly(x.hooks);
    assert.equal(state(x.dir).pending.kind, "improve-check");
    await say(x.hooks, IMPROVE);
    const turn2 = await emitAssistantText(x.hooks, "msg_a2", "None.");
    assert.match(turn2, /^## Summary\n- 1\. Fix A: Fixed A in a\.js\n- 2\. Fix B: Verified B\n\n## Suggested improvements\nNone\.$/);
  });

  test(`[${impl}] multi-task with no file changes asks directly for ## Summary and ## Suggested improvements`, async () => {
    const x = await make(file);
    await say(x.hooks, "Check A ~!@ Check B");
    await x.hooks.tool.finish_task.execute({ id: 1, handoff: "h1", report: "Checked A" }, ctx);
    const closeMsg = await x.hooks.tool.finish_task.execute({ id: 2, handoff: "h2", report: "Checked B" }, ctx);
    assert.match(closeMsg, /## Summary/);
    assert.match(closeMsg, /## Suggested improvements/);
    await hooksIdleOnly(x.hooks);
    assert.deepEqual(kinds(x.dir), []);
  });

  test(`[${impl}] single-task with file edits also collects ## Summary and ## Suggested improvements`, async () => {
    const x = await make(file);
    await say(x.hooks, "Fix bug in app.js.");
    await x.hooks.tool.start_single_task.execute({}, ctx);
    await call(x.hooks, "todowrite", steps);
    await call(x.hooks, "edit", { filePath: "app.js" });
    await emitAssistantText(x.hooks, "msg_s1", "Fixed the null check in app.js.");
    await say(x.hooks, EDGE);
    await emitAssistantText(x.hooks, "msg_s2", "No edge cases found.");
    await say(x.hooks, IMPROVE);
    const turn3 = await emitAssistantText(x.hooks, "msg_s3", "Add unit tests for null inputs.");
    assert.equal(
      turn3,
      "## Summary\nFixed the null check in app.js.\n\n## Suggested improvements\nAdd unit tests for null inputs."
    );
  });

  test(`[${impl}] idempotent if model already emits ## Summary and ## Suggested improvements headings`, async () => {
    const x = await make(file, { edgeCheck: false });
    await say(x.hooks, "Fix bug in app.js.");
    await x.hooks.tool.start_single_task.execute({}, ctx);
    await call(x.hooks, "todowrite", steps);
    await call(x.hooks, "edit", { filePath: "app.js" });
    await emitAssistantText(x.hooks, "msg_s1", "Fixed app.js.");
    await say(x.hooks, IMPROVE);
    const modelAlreadyFormatted = "## Summary\nFixed app.js.\n\n## Suggested improvements\nNone.";
    const turn2 = await emitAssistantText(x.hooks, "msg_s2", modelAlreadyFormatted);
    assert.equal(turn2, modelAlreadyFormatted);
  });
}

async function hooksIdleOnly(hooks) {
  await hooks.event(ev("session.status", { sessionID: SID, status: { type: "busy" } }));
  await hooks.event(ev("message.updated", { info: { id: "msg_empty", role: "assistant", sessionID: SID, time: { created: 1, completed: 2 }, finish: "stop" } }));
  await hooks.event(ev("session.status", { sessionID: SID, status: { type: "idle" } }));
}
