// 0.4.5 (direct_path, on by default; off = 0.4.4d exactly, test/v4-off.mjs V45_OFF):
// a third start choice, start_direct, for a request that needs no todo list and no task list (an answer, a lookup).
//   - the choice asks for one of three: start_direct / start_single_task / start_multi_task;
//   - after start_direct, reads, searches and commands run with no todo list or task list;
//   - after start_direct, a file-changing call is refused until start_single_task (or start_multi_task) is called;
//   - start_single_task after start_direct replaces the choice and the normal single-task gates apply.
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

const SID = "ses_v45", ctx = { sessionID: SID, messageID: "m", agent: "build" };
const say = (hooks, text) => hooks["chat.message"]({ sessionID: SID, agent: "build" }, { message: {}, parts: [{ type: "text", text }] });
const state = (dir) => JSON.parse(fs.readFileSync(path.join(dir, SID + ".json"), "utf8"));
async function make(file, opts = {}) {
  delete process.env.OPENCODE_TASK_DRIVER;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "otd-v45-"));
  const mod = await import(pathToFileURL(file).href + "?" + Math.random());
  const hooks = await mod.TaskDriver({ client: { session: {} }, directory: "/nonexistent-dir" }, { dir, delivery: "file", mode: "focus", continueTexts: ["Please continue."], ...opts });
  return { hooks, dir };
}
let n = 0;
// -> "RAN" when the call goes through, else the refusal text
async function call(hooks, tool, args = {}) {
  const id = "c" + (++n);
  try { await hooks["tool.execute.before"]({ tool, sessionID: SID, callID: id }, { args }); } catch (e) { return String(e.message || e); }
  await hooks["tool.execute.after"]({ tool, sessionID: SID, callID: id, args }, { title: "", output: "ok", metadata: {} });
  return "RAN";
}
// the planning block reaches the system prompt after the messages transform, as in a real request
let clock = 1;
const userMsg = (id) => ({ info: { id, sessionID: SID, role: "user", time: { created: clock++ } }, parts: [{ id: id + "p", type: "text", text: id }] });
async function system(hooks) {
  await hooks["experimental.chat.messages.transform"]({}, { messages: [userMsg("msg_" + clock)] });
  const sys = { system: ["Base system prompt."] };
  await hooks["experimental.chat.system.transform"]({ sessionID: SID }, sys);
  return sys.system.join("\n\n");
}
const DIRECT_REFUSED = /^Not run: this is a direct answer, with no file changes\. Call start_single_task\(\) to make changes\./;

for (const [impl, file] of Object.entries(IMPLS)) {
  test(`[${impl}] the choice names all three starts and start_direct is a registered tool`, async () => {
    const x = await make(file);
    await say(x.hooks, "What is running right now?");
    const block = await system(x.hooks);
    assert.match(block, /start_direct\(\)/);
    assert.match(block, /start_single_task\(\)/);
    assert.match(block, /start_multi_task\(\)/);
    assert.ok(x.hooks.tool.start_direct, "start_direct is a tool");
  });

  test(`[${impl}] direct: reads and commands run with no list; a file change is refused with the direct text`, async () => {
    const x = await make(file);
    await say(x.hooks, "What is running right now?");
    assert.match(await call(x.hooks, "read", {}), /^Not run: before anything else, call start_direct/, "before any choice, a read is refused");
    const reply = await x.hooks.tool.start_direct.execute({}, ctx);
    assert.match(String(reply), /no todo list or task list/);
    assert.equal(state(x.dir).choices.at(-1).choice, "direct");
    for (const t of ["read", "grep", "bash"]) assert.equal(await call(x.hooks, t, { command: "ls" }), "RAN", t);
    assert.match(await call(x.hooks, "edit", {}), DIRECT_REFUSED);
    assert.match(await call(x.hooks, "bash", { command: "echo hi > /home/nobody/out.txt" }), DIRECT_REFUSED, "a bash write");
  });

  test(`[${impl}] direct, then start_single_task: the change is allowed through the single-task gates, not the direct refusal`, async () => {
    const x = await make(file);
    await say(x.hooks, "Fix the typo in the readme.");
    await x.hooks.tool.start_direct.execute({}, ctx);
    assert.match(await call(x.hooks, "edit", {}), DIRECT_REFUSED);
    await x.hooks.tool.start_single_task.execute({}, ctx);
    assert.equal(state(x.dir).choices.at(-1).choice, "single");
    const r = await call(x.hooks, "edit", {});
    assert.doesNotMatch(r, DIRECT_REFUSED, "no longer the direct refusal");
  });

  test(`[${impl}] start_direct again says so, and start_single_task before it is an ordinary single choice`, async () => {
    const x = await make(file);
    await say(x.hooks, "Explain the gate.");
    await x.hooks.tool.start_direct.execute({}, ctx);
    const again = await x.hooks.tool.start_direct.execute({}, ctx);
    assert.match(String(again), /Already noted/);
    assert.equal(state(x.dir).choices.at(-1).choice, "direct");
  });

  test(`[${impl}] directPath off: no start_direct tool, and the choice is the 0.4.4d two-way one`, async () => {
    const x = await make(file, { directPath: false });
    await say(x.hooks, "What is running right now?");
    assert.equal(x.hooks.tool.start_direct, undefined);
    const block = await system(x.hooks);
    assert.doesNotMatch(block, /start_direct/);
    assert.match(block, /call one of these two tools/);
  });
}
