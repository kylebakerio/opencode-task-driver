// 0.4.1 (v4.1) through the opencode adapter: file_tasks' items take an optional `notes` field (what the model saw in the
// code), on by default (plannerNotes); the notes go into the task context of their own task only, labelled as not
// verified, inside opencode's one system message, and stay there after a compaction. Off: the tools are 0.4.0's.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { V42_OFF } from "./v4-off.mjs";   // 0.4.2: these checks pin 0.4.1's focus; the v4.2 options off (test/v42-compat.test.js)

const IMPLS = { src: "../src/plugin.js", dist: "../dist/opencode-task-driver.js" };
const SID = "ses_v41p";
const HEAD = "Notes from a first look at the code (not verified; check before relying on them):";
const NOTE2 = "src/pass.js: grantPass() runs in the browser; the server never checks it.";
const TASKS = [
  { title: "Problem 1", details: "Details 1: ERR-1." },
  { title: "Problem 2", details: "Details 2: ERR-2.", notes: NOTE2 },
  { title: "Problem 3", details: "Details 3: ERR-3." },
];
const V40_FILE_TASKS = "Split the user's request into separate tasks, one per problem, and keep them in a task list outside the conversation. Call it before starting work when the request contains more than one separate problem. For each task, give a short title and the request's own words about that problem. List the tasks so that a task comes after any task it depends on. Returns the first task.";
const V41_FILE_TASKS = "Split the user's request into separate tasks, one per problem, and keep them in a task list outside the conversation. Call it before starting work when the request contains more than one separate problem. For each task, give a short title and the request's own words about that problem. A task can also carry notes on what you saw in the code for it. List the tasks so that a task comes after any task it depends on. Returns the first task.";
const V41_NOTES = "Optional. What you saw in the code for this problem: the files, functions and constraints that matter. Only what you saw in the code.";

async function make(impl, opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "otd-v41-"));
  delete process.env.OPENCODE_TASK_DRIVER;
  const mod = await import(IMPLS[impl]);
  const hooks = await mod.TaskDriver({ client: { session: {} }, directory: "/nonexistent-dir" }, { dir, delivery: "file", ...V42_OFF, ...opts });
  return { hooks, dir };
}
const ev = (type, properties) => ({ event: { type, properties } });
const ctx = (messageID = "msg_tool") => ({ sessionID: SID, messageID, agent: "build" });
const events = (dir) => fs.readFileSync(path.join(dir, ".events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
const stateOf = (dir) => JSON.parse(fs.readFileSync(path.join(dir, SID + ".json"), "utf8"));
const say = (hooks, text) => hooks["chat.message"]({ sessionID: SID, agent: "build", model: { providerID: "p", modelID: "m" } }, { message: {}, parts: [{ type: "text", text }] });
async function request(hooks) {
  await hooks["experimental.chat.messages.transform"]({}, { messages: [{ info: { id: "msg_x", sessionID: SID, role: "user", time: { created: 4e12 } }, parts: [{ id: "px", type: "text", text: "go" }] }] });
  const out = { system: ["You are opencode, an interactive CLI tool."] };
  await hooks["experimental.chat.system.transform"]({ sessionID: SID, model: {} }, out);
  return out.system;
}
const count = (s, sub) => s.split(sub).length - 1;

for (const impl of Object.keys(IMPLS)) {
  test(`[${impl}] v4.1 is the default focus: planner-notes on, file_tasks' items take an optional notes field`, async () => {
    const { hooks, dir } = await make(impl);
    const loaded = events(dir)[0];
    assert.equal(loaded.version, "0.4.3-2"); assert.equal(loaded.mode, "focus");   // 0.4.3-2's build, the v4.2 options off
    assert.deepEqual(loaded.features, ["file-map", "test-rule", "requirements-check", "implicit-tasks", "compaction-anchor", "step-lists", "request-words", "planner-notes"]);
    assert.equal(hooks.tool.file_tasks.description, V41_FILE_TASKS);
    const item = hooks.tool.file_tasks.args.tasks.items;
    assert.deepEqual(Object.keys(item.properties), ["title", "details", "notes"]);
    assert.deepEqual(item.properties.notes, { type: "string", description: V41_NOTES });
    assert.deepEqual(item.required, ["title", "details"], "notes stay optional");
    assert.equal(item.properties.details.description, "The request's own words about this problem.");
    // add_task, finish_task, give_up_task, task_note, list_tasks: 0.4.0's
    assert.deepEqual(Object.keys(hooks.tool.add_task.args), ["title", "details"]);
    const all = JSON.stringify(Object.fromEntries(Object.entries(hooks.tool).map(([k, t]) => [k, { d: t.description, a: t.args }])));
    assert.doesNotMatch(all, /losslessly|completely|written out in full|\bnone\b|if nothing|guess|benchmark|harness/i);
  });

  test(`[${impl}] plannerNotes: false -- the tools and the loaded features are 0.4.0's`, async () => {
    const { hooks, dir } = await make(impl, { plannerNotes: false });
    assert.deepEqual(events(dir)[0].features, ["file-map", "test-rule", "requirements-check", "implicit-tasks", "compaction-anchor", "step-lists", "request-words"]);
    assert.equal(hooks.tool.file_tasks.description, V40_FILE_TASKS);
    assert.deepEqual(Object.keys(hooks.tool.file_tasks.args.tasks.items.properties), ["title", "details"]);
    await hooks.tool.file_tasks.execute({ tasks: TASKS }, ctx());
    assert.ok(stateOf(dir).tasks.every((t) => !("planner_notes" in t)), "notes dropped like any unknown field");
  });

  test(`[${impl}] the notes reach their task's context only, in one system message, and stay after a compaction`, async () => {
    const { hooks, dir } = await make(impl);
    await say(hooks, "There are three problems: 1 ... 2 ... 3 ...");
    const r0 = await request(hooks);
    assert.equal(r0.length, 1); assert.ok(r0[0].includes("<task_planning>"));
    const filedOut = await hooks.tool.file_tasks.execute({ tasks: TASKS }, ctx("msg_file"));
    assert.ok(!filedOut.includes(NOTE2) && !filedOut.includes(HEAD), "the file_tasks result is 0.4.0's (no notes)");
    const st = stateOf(dir);
    assert.deepEqual(st.tasks.map((t) => t.planner_notes), [undefined, NOTE2, undefined]);
    assert.equal(st.features.planner_notes, true);
    const r1 = await request(hooks);
    assert.equal(r1.length, 1); assert.ok(r1[0].includes("The current task is task 1 of 3"));
    assert.ok(!r1[0].includes(HEAD) && !r1[0].includes(NOTE2), "task 1's context: none of task 2's notes");
    const next = await hooks.tool.finish_task.execute({ id: 1, handoff: "h1" }, ctx("msg_fin1"));
    assert.ok(!next.includes(NOTE2), "finish_task's result names the next task without the notes");
    const r2 = await request(hooks);
    assert.equal(r2.length, 1, "one system message");
    assert.ok(r2[0].startsWith("You are opencode, an interactive CLI tool.\n\n<task_context>"));
    assert.equal(count(r2[0], HEAD), 1); assert.equal(count(r2[0], NOTE2), 1);
    assert.ok(r2[0].includes(`The current task is task 2 of 3: Problem 2\n\nDetails 2: ERR-2.\n\n${HEAD}\n${NOTE2}\n`));
    // a compaction inside task 2: the summarizer's prompt has no notes; the task context after it still has them
    const out = { context: [], prompt: undefined };
    await hooks["experimental.session.compacting"]({ sessionID: SID }, out);
    assert.ok(![...out.context, out.prompt || ""].some((t) => t.includes(NOTE2) || t.includes(HEAD)), JSON.stringify(out));
    await hooks.event(ev("session.compacted", { sessionID: SID }));
    const r2c = await request(hooks);
    assert.equal(r2c.length, 1); assert.equal(count(r2c[0], HEAD), 1); assert.equal(count(r2c[0], NOTE2), 1);
    const list = await hooks.tool.list_tasks.execute({}, ctx("msg_list"));
    assert.ok(!list.includes(NOTE2));
    await hooks.tool.finish_task.execute({ id: 2, handoff: "h2" }, ctx("msg_fin2"));
    const r3 = await request(hooks);
    assert.ok(r3[0].includes("The current task is task 3 of 3") && !r3[0].includes(HEAD) && !r3[0].includes(NOTE2));
    await hooks.tool.finish_task.execute({ id: 3, handoff: "h3" }, ctx("msg_fin3"));
    const rc = await request(hooks);
    assert.ok(rc[0].includes("The tasks, all now closed:") && !rc[0].includes(NOTE2));
  });
}
