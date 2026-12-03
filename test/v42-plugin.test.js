// 0.4.2 (v4.2) through the opencode adapter: the start gate (one line before any list, start_task_list), short tool
// descriptions until the list is started (opencode 1.18.34's tool.definition hook, called on every step with only the
// tool's id), the note texts, the interaction mode read from a shared in-process key, and the typed first message.
// The interaction-mode cases first show what the frozen 0.4.1 build does (the failures v4.2 fixes), then v4.2.
// 0.4.2.1 (v4.2.1) is the default since; these cases pin 0.4.2 with its two options off (V421_OFF, in make()).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { V421_OFF } from "./v4-off.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const IMPLS = { src: path.join(HERE, "../src/plugin.js"), dist: path.join(HERE, "../dist/opencode-task-driver.js") };
const V041 = path.join(HERE, "fixtures/opencode-task-driver-0.4.1.js");
const KEY = Symbol.for("opencode.interaction-mode");
const SID = "ses_v42p";
const REQUEST = "There are three problems:\n1. config.txt must read `limit = 10`.\n2. cache entries must expire after 60 s.\n3. page.txt needs `title: Home`.";
const TASKS = [{ title: "Problem 1", details: "Details 1: ERR-1." }, { title: "Problem 2", details: "Details 2: ERR-2." }, { title: "Problem 3", details: "Details 3: ERR-3." }];
const PRE = "<task_planning>\nIf the user's request contains more than one separate problem (for example several bugs, or several changes that can each be made on their own), call start_task_list before you start working. Otherwise just do the work.\n</task_planning>";
const FEATURES = ["file-map", "test-rule", "requirements-check", "implicit-tasks", "compaction-anchor", "step-lists", "request-words", "planner-notes",
  "done-notes", "notes-any-task", "start-gate", "lean-tools", "interactive-answers", "typed-first-message"];
const LEAN = {
  file_tasks: "File the tasks for a task list started with start_task_list. Returns the first task.",
  add_task: "Add one more task to the task list.",
  task_note: "Record a note for a task.",
  finish_task: "Mark a task done.",
  give_up_task: "Mark a task as one that cannot be done, with the reason.",
  list_tasks: "Show the task list.",
};
const START = "Start a task list for a request that contains more than one separate problem. Call it before you start working; it returns how to file the tasks.";
const NOTE_FULL = "Record a progress note for a task while working: a finding, what you changed, what is left. Notes are kept with the task list outside the conversation, so they are still there if the conversation is summarized. A note can go on any task, including a later one: something learned now that a later task will need; it shows when that task starts. A note does not finish a task: when a task is finished, call finish_task, and put the completion summary in its handoff.";
const NOTE_041 = "Record a finding or a progress note for a task: what you found, what you changed, what is left. Notes are kept with the task list outside the conversation, so they are still there if the conversation is summarized.";

async function make(file, opts = {}, dir = fs.mkdtempSync(path.join(os.tmpdir(), "otd-v42-")), client = { session: {} }) {
  delete process.env.OPENCODE_TASK_DRIVER;
  const mod = await import(pathToFileURL(file).href);
  const hooks = await mod.TaskDriver({ client, directory: "/nonexistent-dir" }, { dir, delivery: "file", ...V421_OFF, ...opts });
  return { hooks, dir };
}
const ev = (type, properties) => ({ event: { type, properties } });
const ctx = (sid = SID, messageID = "msg_tool") => ({ sessionID: sid, messageID, agent: "build" });
const events = (dir) => fs.readFileSync(path.join(dir, ".events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
const stateOf = (dir, sid = SID) => JSON.parse(fs.readFileSync(path.join(dir, sid + ".json"), "utf8"));
const say = (hooks, text, sid = SID, extra = []) => hooks["chat.message"]({ sessionID: sid, agent: "build", model: { providerID: "p", modelID: "m" } }, { message: {}, parts: [{ type: "text", text }, ...extra] });
async function request(hooks, sid = SID) {
  await hooks["experimental.chat.messages.transform"]({}, { messages: [{ info: { id: "msg_x", sessionID: sid, role: "user", time: { created: 4e12 } }, parts: [{ id: "px", type: "text", text: "go" }] }] });
  const out = { system: ["You are opencode, an interactive CLI tool."] };
  await hooks["experimental.chat.system.transform"]({ sessionID: sid, model: {} }, out);
  return out.system;
}
// one step's tool list as opencode 1.18.34 builds it: each tool's registered description, then the tool.definition hook
async function definitions(hooks) {
  const out = {};
  for (const [id, t] of Object.entries(hooks.tool)) {
    const d = { description: t.description, parameters: t.args };
    if (hooks["tool.definition"]) await hooks["tool.definition"]({ toolID: id }, d);
    out[id] = d.description;
  }
  return out;
}
async function idle(hooks, dir, sid = SID) {
  await hooks.event(ev("session.status", { sessionID: sid, status: { type: "busy" } }));
  await hooks.event(ev("message.updated", { info: { role: "assistant", sessionID: sid, time: { created: 1, completed: 2 }, finish: "stop" } }));
  await hooks.event(ev("session.status", { sessionID: sid, status: { type: "idle" } }));
  const f = path.join(dir, sid + ".json");
  return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")).pending : null;
}
const withMode = async (mode, fn) => {
  const had = Object.prototype.hasOwnProperty.call(globalThis, KEY);
  globalThis[KEY] = new Map(mode ? [[SID, mode]] : []);
  try { return await fn(); } finally { if (had) {} else delete globalThis[KEY]; }
};

for (const [impl, file] of Object.entries(IMPLS)) {
  test(`[${impl}] v4.2 (0.4.2.1's options off): its six features, the start tool and the tool.definition hook`, async () => {
    const { hooks, dir } = await make(file);
    const loaded = events(dir)[0];
    assert.equal(loaded.version, "0.4.3-2"); assert.equal(loaded.mode, "focus");
    assert.deepEqual(loaded.features, FEATURES);
    assert.deepEqual(Object.keys(hooks.tool).sort(), ["add_task", "file_tasks", "finish_task", "give_up_task", "list_tasks", "start_task_list", "task_note"]);
    assert.equal(hooks.tool.start_task_list.description, START);
    assert.deepEqual(hooks.tool.start_task_list.args, {});
    assert.equal(typeof hooks["tool.definition"], "function");
    assert.equal(hooks.tool.task_note.description, NOTE_FULL, "registered: the full texts (an opencode without the hook shows these)");
    const all = JSON.stringify(Object.fromEntries(Object.entries(hooks.tool).map(([k, t]) => [k, { d: t.description, a: t.args }])));
    assert.doesNotMatch(all, /benchmark|harness|grading|hidden test/i);
  });

  test(`[${impl}] a single problem: one short line in the system prompt, short tool descriptions, nothing else`, async () => {
    const { hooks, dir } = await make(file);
    assert.deepEqual(await definitions(hooks), { ...LEAN, start_task_list: START }, "before any message: short");
    await say(hooks, "config.txt must read `limit = 10`.");
    const sys = await request(hooks);
    assert.equal(sys.length, 1);
    assert.equal(sys[0], `You are opencode, an interactive CLI tool.\n\n${PRE}`);
    assert.deepEqual(await definitions(hooks), { ...LEAN, start_task_list: START });
    assert.equal(stateOf(dir).tasks[0].implicit, true);
    assert.equal(stateOf(dir).started, null);
  });

  test(`[${impl}] start_task_list: the planning instructions as its result, the planning block, then full tool texts; a new process too`, async () => {
    const { hooks, dir } = await make(file);
    await say(hooks, REQUEST);
    const r = await hooks.tool.start_task_list.execute({}, ctx());
    assert.ok(r.startsWith("Task list started.\nCall file_tasks now, with one task per separate problem in the request."), r);
    const sys = await request(hooks);
    assert.equal(sys.length, 1);
    assert.ok(sys[0].endsWith("the files changed so far, and the task itself.\n</task_planning>"), sys[0]);
    const defs = await definitions(hooks);
    assert.equal(defs.task_note, NOTE_FULL);
    assert.equal(defs.file_tasks, hooks.tool.file_tasks.description);
    assert.ok(defs.file_tasks.startsWith("Split the user's request into separate tasks"));
    assert.equal(events(dir).filter((e) => e.event === "started").length, 1);
    // the next `opencode run --session` turn is a new process: its first message's session decides, from the state file
    const again = await make(file, { continueTexts: ["Please continue the work on your own according to your own best judgement, I'll come back to check your work when you're done."] }, dir);
    await say(again.hooks, "Please continue the work on your own according to your own best judgement, I'll come back to check your work when you're done.");
    assert.deepEqual(await definitions(again.hooks), Object.fromEntries(Object.entries(again.hooks.tool).map(([k, t]) => [k, t.description])));
    await again.hooks.tool.file_tasks.execute({ tasks: TASKS }, ctx());
    assert.match((await request(again.hooks))[0], /<task_context>/);
  });

  test(`[${impl}] lean tools: two main sessions in one process -> the short texts (the hook has no session id), logged once`, async () => {
    const { hooks, dir } = await make(file);
    await say(hooks, REQUEST);
    await hooks.tool.start_task_list.execute({}, ctx());
    await say(hooks, "something else", "ses_other");
    assert.deepEqual(await definitions(hooks), { ...LEAN, start_task_list: START });
    await definitions(hooks);
    assert.equal(events(dir).filter((e) => e.event === "lean-tools-ambiguous").length, 1);
    // a sub-agent session does not count
    const b = await make(file);
    await say(b.hooks, REQUEST);
    await b.hooks.tool.start_task_list.execute({}, ctx());
    await b.hooks.event(ev("session.created", { info: { id: "ses_child", parentID: SID } }));
    await say(b.hooks, "sub-agent prompt", "ses_child");
    assert.equal((await definitions(b.hooks)).task_note, NOTE_FULL);
    // the option off: no hook, the full texts
    const off = await make(file, { leanTools: false });
    assert.equal(off.hooks["tool.definition"], undefined);
  });

  test(`[${impl}] done notes through the adapter: the note result ends with the task's status`, async () => {
    const { hooks } = await make(file);
    await say(hooks, REQUEST);
    await hooks.tool.file_tasks.execute({ tasks: TASKS }, ctx());
    const r = await hooks.tool.task_note.execute({ id: 1, text: "Task 1 done. Root cause: parse()." }, ctx());
    assert.ok(r.endsWith("\n\nThis task is still open. When it is finished, call finish_task; its handoff is where the completion summary goes."), r);
    const later = await hooks.tool.task_note.execute({ id: 3, text: "needs the flag task 1 adds" }, ctx());
    assert.ok(later.startsWith("Noted for task 3 (Problem 3)."));
  });

  test(`[${impl}] the start gate off: 0.4.1's planning block and no start tool`, async () => {
    const { hooks } = await make(file, { startGate: false });
    assert.equal(hooks.tool.start_task_list, undefined);
    await say(hooks, "one problem");
    assert.ok((await request(hooks))[0].includes("call the file_tasks tool before you start working"));
  });

  // ---- the interaction mode (globalThis[Symbol.for("opencode.interaction-mode")]: sessionID -> mode) ----

  test(`[${impl}] interactive, before filing: 0.4.1 turns the answer into task 2 and loses the request; v4.2 adds it to the request`, async () => {
    await withMode("interactive", async () => {
      const old = await make(V041);
      await say(old.hooks, REQUEST);
      await say(old.hooks, "Use 10, not 12.");
      const o = stateOf(old.dir);
      assert.deepEqual(o.tasks.map((t) => [t.id, t.status, t.closed_by, t.details]), [[1, "done", "next-request", REQUEST], [2, "open", null, "Use 10, not 12."]]);
      const { hooks, dir } = await make(file);
      await say(hooks, REQUEST);
      await say(hooks, "Use 10, not 12.");
      const s = stateOf(dir);
      assert.deepEqual(s.tasks.map((t) => [t.id, t.status, t.details]), [[1, "open", `${REQUEST}\n\nAdded later:\nUse 10, not 12.`]]);
      assert.ok(events(dir).some((e) => e.event === "answer-added" && e.task === 1));
      await hooks.tool.file_tasks.execute({ tasks: TASKS }, ctx());
      assert.equal(stateOf(dir).request, `${REQUEST}\n\nAdded later:\nUse 10, not 12.`);
    });
  });

  test(`[${impl}] interactive, mid-task: 0.4.1 nudges past the question and files the late answer as a new task; v4.2 does neither`, async () => {
    await withMode("interactive", async () => {
      const old = await make(V041);
      await say(old.hooks, REQUEST);
      await old.hooks.tool.file_tasks.execute({ tasks: TASKS }, ctx());
      const p = await idle(old.hooks, old.dir);          // the model asked a question and stopped
      assert.equal(p && p.kind, "nudge", "0.4.1: a follow-up is queued before the user can answer");
      await say(old.hooks, "Keep the old format.");
      assert.deepEqual(stateOf(old.dir).tasks.map((t) => [t.id, t.details]).slice(3), [[4, "Keep the old format."]]);
      const { hooks, dir } = await make(file);
      await say(hooks, REQUEST);
      await hooks.tool.file_tasks.execute({ tasks: TASKS }, ctx());
      assert.equal(await idle(hooks, dir), null, "no follow-up after a text-only turn");
      assert.equal(stateOf(dir).tasks[0].nudges, 0, "nothing counted either");
      await say(hooks, "Keep the old format.");
      const s = stateOf(dir);
      assert.equal(s.tasks.length, 3);
      assert.deepEqual(s.tasks[0].notes, [{ text: "From the user: Keep the old format.", by: "user" }]);
      assert.ok(events(dir).some((e) => e.event === "idle-interactive"));
    });
  });

  test(`[${impl}] no key, no entry or "autonomous": exactly the autonomous behaviour (follow-ups, a new message is a new task)`, async () => {
    for (const mode of [null, "autonomous", undefined]) {
      const run = async () => {
        const { hooks, dir } = await make(file);
        await say(hooks, REQUEST);
        await hooks.tool.file_tasks.execute({ tasks: TASKS }, ctx());
        assert.equal((await idle(hooks, dir)).kind, "nudge");
        await say(hooks, "Keep the old format.");
        assert.equal(stateOf(dir).tasks.length, 4);
        assert.ok(!("plan_phase" in stateOf(dir)));
      };
      if (mode === undefined) await run(); else await withMode(mode, run);
    }
  });

  test(`[${impl}] plan-first (the mode's owner flips the key): quiet and answers join the request while it reads plan-first; either hook order`, async () => {
    const setMode = (m) => globalThis[KEY].set(SID, m);
    // the owner's chat.message runs first and flips the key on the answer itself
    await withMode("plan-first", async () => {
      const { hooks, dir } = await make(file);
      await say(hooks, REQUEST);
      assert.equal(await idle(hooks, dir), null, "the question round: no follow-up");
      setMode("autonomous");
      await say(hooks, "Use 10.");
      const s = stateOf(dir);
      assert.deepEqual(s.tasks.map((t) => [t.id, t.status, t.details]), [[1, "open", `${REQUEST}\n\nAdded later:\nUse 10.`]]);
      assert.equal(s.plan_phase.ended.why, "answer");
      assert.ok(events(dir).some((e) => e.event === "plan-phase-ended" && e.why === "answer"));
      await hooks.tool.file_tasks.execute({ tasks: TASKS }, ctx());
      assert.equal((await idle(hooks, dir)).kind, "nudge", "autonomous after the window");
    });
    // the driver sees the answer while the key still reads plan-first
    await withMode("plan-first", async () => {
      const { hooks, dir } = await make(file);
      await say(hooks, REQUEST);
      await say(hooks, "Use 10.");
      assert.equal(stateOf(dir).tasks.length, 1);
      await say(hooks, "And keep 5 for guests.");                   // still plan-first: joins the request too
      assert.equal(stateOf(dir).tasks.length, 1);
      assert.ok(stateOf(dir).tasks[0].details.endsWith("Added later:\nAnd keep 5 for guests."));
      setMode("autonomous");
      await say(hooks, "Also do X.");
      assert.equal(stateOf(dir).tasks.length, 2, "autonomous: a new task (0.4.1)");
    });
    // the owner closes the window at a tool call: recorded at the next hook; this plugin records a file change itself
    await withMode("plan-first", async () => {
      const { hooks, dir } = await make(file);
      await say(hooks, REQUEST);
      await hooks["tool.execute.after"]({ tool: "edit", sessionID: SID, callID: "c1", args: { filePath: "/nonexistent-dir/config.txt" } }, { title: "", output: "", metadata: {} });
      assert.equal(stateOf(dir).plan_phase.ended.why, "changed");
      setMode("autonomous");
      await say(hooks, "Also do X.");
      assert.equal(stateOf(dir).tasks.length, 2);
      const b = await make(file);
      setMode("plan-first");                                        // a fresh session in plan-first
      await say(b.hooks, REQUEST);
      setMode("autonomous");                                        // e.g. a question-tool answer closed it
      await b.hooks.tool.file_tasks.execute({ tasks: TASKS }, ctx());
      assert.equal((await idle(b.hooks, b.dir)).kind, "nudge");
      assert.ok(["window-closed", "filed"].includes(stateOf(b.dir).plan_phase.ended.why));
    });
    assert.equal(globalThis[Symbol.for("opencode.plan-phase")], undefined, "nothing else is published");
  });

  test(`[${impl}] typed first message: the request kept for the task context leaves out synthetic text parts`, async () => {
    const syn = [{ type: "text", text: "Called the Read tool with the following input: {\"filePath\":\"a.txt\"}", synthetic: true }];
    const opts = { implicitTasks: false, compactionAnchor: false, stepLists: false, requestWords: false, plannerNotes: false, startGate: false };
    const { hooks } = await make(file, opts);
    await say(hooks, "fix a and b", SID, syn);
    await hooks.tool.file_tasks.execute({ tasks: TASKS.slice(0, 2) }, ctx());
    const sys = (await request(hooks))[0];
    assert.ok(sys.includes("<request>\nfix a and b\n</request>"), sys);
    const off = await make(file, { ...opts, typedFirstMessage: false });
    await say(off.hooks, "fix a and b", SID, syn);
    await off.hooks.tool.file_tasks.execute({ tasks: TASKS.slice(0, 2) }, ctx());
    assert.ok((await request(off.hooks))[0].includes("<request>\nfix a and b\nCalled the Read tool"), "off: 0.4.1 keeps them");
  });
}
