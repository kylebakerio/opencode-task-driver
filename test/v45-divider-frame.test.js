// 0.4.5 (divider_split and resume_frame, on by default; off = 0.4.4d exactly, test/v4-off.mjs V45_OFF):
//   - a user message with the divider `~!@` makes a task list: one task per part, in order, text before the first divider is
//     task 1; with a list already open, each part is added with add_task (so it waits until the end);
//   - while a list is open, a user message is given the whole list, the current task and what a new message can mean, on
//     each step of that request (not stored in the conversation).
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

const SID = "ses_v45div", ctx = { sessionID: SID, messageID: "m", agent: "build" };
const say = (hooks, text) => hooks["chat.message"]({ sessionID: SID, agent: "build" }, { message: {}, parts: [{ type: "text", text }] });
const state = (dir) => JSON.parse(fs.readFileSync(path.join(dir, SID + ".json"), "utf8"));
async function make(file, opts = {}) {
  delete process.env.OPENCODE_TASK_DRIVER;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "otd-v45div-"));
  const mod = await import(pathToFileURL(file).href + "?" + Math.random());
  const hooks = await mod.TaskDriver({ client: { session: {} }, directory: "/nonexistent-dir" }, { dir, delivery: "file", mode: "focus", continueTexts: ["Please continue."], ...opts });
  return { hooks, dir };
}
let clock = 1;
const userMsg = (id, text) => ({ info: { id, sessionID: SID, role: "user", time: { created: clock++ } }, parts: [{ id: id + "p", type: "text", text }] });
// the last user message as the model sees it on one step
async function viewOfLastUser(hooks, text) {
  const msgs = [userMsg("msg_" + clock, text)];
  await hooks["experimental.chat.messages.transform"]({}, { messages: msgs });
  return msgs[msgs.length - 1].parts.map((p) => p.text).join("\n");
}

for (const [impl, file] of Object.entries(IMPLS)) {
  test(`[${impl}] a divider message files one task per part, in order; text before the first divider is task 1`, async () => {
    const x = await make(file);
    await say(x.hooks, "Fix the login bug ~!@ Add a test for logout ~!@ Update the docs");
    const tasks = state(x.dir).tasks;
    assert.equal(tasks.length, 3);
    assert.equal(tasks[0].details, "Fix the login bug");
    assert.equal(tasks[1].details, "Add a test for logout");
    assert.equal(tasks[2].details, "Update the docs");
    assert.equal(state(x.dir).choices.at(-1).choice, "multi", "no choice gate asks again");
  });

  test(`[${impl}] with a list open, a divider message adds each part with add_task, at the end`, async () => {
    const x = await make(file);
    await say(x.hooks, "First job ~!@ Second job");
    assert.equal(state(x.dir).tasks.length, 2);
    await say(x.hooks, "A deferred piece ~!@ Another deferred piece");
    const tasks = state(x.dir).tasks;
    assert.equal(tasks.length, 4);
    assert.equal(tasks[2].details, "A deferred piece");
    assert.equal(tasks[3].details, "Another deferred piece");
  });

  test(`[${impl}] divider_split off: the message files nothing`, async () => {
    const x = await make(file, { dividerSplit: false });
    await say(x.hooks, "One ~!@ Two");
    const s = state(x.dir);
    assert.equal(s.choices ? s.choices.filter((c) => c.choice === "multi").length : 0, 0);
    assert.ok(!s.tasks.some((t) => t.details === "One"), "no task from the divider");
  });

  test(`[${impl}] resume_frame: with a list open, the user's next message carries the list and what to do with a new message`, async () => {
    const x = await make(file);
    await say(x.hooks, "Fix A ~!@ Fix B");
    await say(x.hooks, "also check the logs");
    const view = await viewOfLastUser(x.hooks, "also check the logs");
    assert.match(view, /You are in the middle of this task list:/);
    assert.match(view, /1\. \[/);
    assert.match(view, /2\. \[/);
    assert.match(view, /call add_task\(task\)/);
    assert.match(view, /task_note/);
  });

  test(`[${impl}] resume_frame: no frame with no list open, and no frame on the divider message itself`, async () => {
    const x = await make(file);
    await say(x.hooks, "hello there");
    assert.doesNotMatch(await viewOfLastUser(x.hooks, "hello there"), /middle of this task list/);
    await say(x.hooks, "Task one ~!@ Task two");
    assert.doesNotMatch(await viewOfLastUser(x.hooks, "Task one ~!@ Task two"), /middle of this task list/);
  });

  test(`[${impl}] resume_frame off: no frame is added while a list is open`, async () => {
    const x = await make(file, { resumeFrame: false });
    await say(x.hooks, "Fix A ~!@ Fix B");
    await say(x.hooks, "also check the logs");
    assert.doesNotMatch(await viewOfLastUser(x.hooks, "also check the logs"), /middle of this task list/);
  });
}
