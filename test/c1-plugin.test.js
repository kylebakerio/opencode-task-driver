// 0.4.4-c1 (candidate cand-1129; Kyle 11-29 "let's build it."), through the adapter as opencode 1.18.34 calls it. Base 0.4.3-2 + four
// options, on by default: todo off (no todo text, no forced list, todowrite hidden), hideTools (the six task-list tools are not in the
// request's tool list until a list is started: experimental.chat.messages.transform marks them off on the latest user message, every
// step), singleInert (those tools do nothing outside a task list; a one-task request never gets the closing request), shortBash.
// Failing-first: OTD_IMPL_FILE=test/fixtures/opencode-task-driver-0.4.3-2.js fails these.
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
const REAL = JSON.parse(fs.readFileSync(path.join(HERE, "fixtures/opencode-1.18.34-tools.json"), "utf8")).tools;
const SIX = ["file_tasks", "add_task", "task_note", "finish_task", "give_up_task", "list_tasks"];
const START = ["start_multi_task", "start_single_task"];
const ACK = "Noted: work on the request as one task.";
const INERT = "Not run: this request is worked as one task.";
const NEXT = "Not run: this tool is available from your next message on.";
const LEAK = /benchmark|harness|grading|hidden test|graded/i;
const SID = "ses_c1";
const ev = (type, properties) => ({ event: { type, properties } });
const ctx = (sid = SID) => ({ sessionID: sid, messageID: "m", agent: "build" });
let clock = 1000;
async function make(file, opts = {}, dir = fs.mkdtempSync(path.join(os.tmpdir(), "otd-c1-"))) {
  delete process.env.OPENCODE_TASK_DRIVER;
  const mod = await import(pathToFileURL(file).href);
  const hooks = await mod.TaskDriver({ client: { session: {} }, directory: "/nonexistent-dir" }, { dir, delivery: "file", mode: "focus", ...CB_OFF, ...opts });
  if (hooks.config) await hooks.config({ permission: { bash: "allow", question: "deny" }, tools: {} });
  return { hooks, dir };
}
const say = (hooks, text, sid = SID) => hooks["chat.message"]({ sessionID: sid, agent: "build" }, { message: {}, parts: [{ type: "text", text }] });
const user = (id, extra = {}, sid = SID) => ({ info: { id, sessionID: sid, role: "user", time: { created: clock++ }, ...extra }, parts: [{ id: id + "p", type: "text", text: id }] });
const events = (dir) => fs.readFileSync(path.join(dir, ".events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
const state = (dir, sid = SID) => { try { return JSON.parse(fs.readFileSync(path.join(dir, sid + ".json"), "utf8")); } catch { return null; } };
const ALL_TOOLS = (hooks) => [...Object.keys(hooks.tool), "bash", "read", "todowrite", "task", "invalid"];
// one model request, in opencode 1.18.34's order: the tool definitions, messages.transform on its own array (the newest user message is
// picked before it), system.transform, chat.params with that user message, then the filter: user.tools[name] === false is not sent
async function request(hooks, { msgs = [user("msg_u")], sid = SID, agent = "build" } = {}) {
  const x = msgs.filter((m) => m.info.role === "user").reduce((a, m) => (!a || m.info.time.created > a.time.created || (m.info.time.created === a.time.created && m.info.id > a.id) ? m.info : a), null);
  const defs = {};
  for (const id of ALL_TOOLS(hooks)) {
    const params = { of: id };
    const d = { description: REAL[id] ? REAL[id].description : hooks.tool[id] ? hooks.tool[id].description : "d " + id, parameters: params };
    if (hooks["tool.definition"]) await hooks["tool.definition"]({ toolID: id }, d);
    assert.equal(d.parameters, params, `${id}: parameters untouched`);
    defs[id] = d.description;
  }
  await hooks["experimental.chat.messages.transform"]({}, { messages: msgs });
  const out = { system: ["You are opencode"] };
  await hooks["experimental.chat.system.transform"]({ sessionID: sid, model: {} }, out);
  if (hooks["chat.params"]) await hooks["chat.params"]({ sessionID: sid, agent, model: {}, provider: {}, message: x }, { temperature: 1, topP: 1, topK: 1, options: {} });
  const names = ALL_TOOLS(hooks).filter((n) => n !== "invalid" && !(x.tools && x.tools[n] === false));
  return { names, defs, system: out.system[0], msgs, x };
}
const call = async (hooks, tool, args = {}, sid = SID) => { try { await hooks["tool.execute.before"]({ tool, sessionID: sid, callID: "c" }, { args }); return null; } catch (e) { return e.message; } };
// a call of a tool that is not in the list: opencode runs its `invalid` stand-in with {tool, error}
async function undeclared(hooks, tool, sid = SID) {
  const args = { tool, error: `Model tried to call unavailable tool '${tool}'. Available tools: bash, read.` };
  const refused = await call(hooks, "invalid", args, sid);
  if (refused) return refused;
  const out = { title: "", output: `The arguments provided to the tool are invalid: ${args.error}`, metadata: {} };
  await hooks["tool.execute.after"]({ tool: "invalid", sessionID: sid, callID: "c", args }, out);
  return out.output;
}
const idle = async (hooks, sid = SID) => { for (const t of ["busy", "idle"]) await hooks.event(ev("session.status", { sessionID: sid, status: { type: t } })); };
const sees = (r, names) => names.filter((n) => r.names.includes(n));

for (const [impl, file] of Object.entries(IMPLS)) {
  test(`[${impl}] the features: 0.4.3-2's + todo-off, hide-tools, single-inert, short-bash; no todo feature`, async () => {
    const f = events((await make(file)).dir)[0];
    assert.equal(f.version, process.env.OTD_IMPL_FILE ? f.version : "0.4.4b");
    for (const x of ["choice-gate", "choice-one-task", "final-report", "lean-tools", "todo-off", "hide-tools", "single-inert", "short-bash"]) assert.ok(f.features.includes(x), x);
    for (const x of ["step-lists", "single-todo-first", "single-todo-end-check"]) assert.equal(f.features.includes(x), false, x);
    const on = events((await make(file, { todo: true, hideTools: false, singleInert: false, shortBash: false })).dir)[0].features;
    for (const x of ["step-lists", "single-todo-first", "single-todo-end-check"]) assert.ok(on.includes(x), x);
    for (const x of ["todo-off", "hide-tools", "single-inert", "short-bash"]) assert.equal(on.includes(x), false, x);
  });

  test(`[${impl}] hidden at the first request and after start_single_task: no task-list tool, no todowrite; the list is constant`, async () => {
    const { hooks } = await make(file); await say(hooks, "Fix it.");
    const a = await request(hooks);
    assert.deepEqual(sees(a, [...SIX, "todowrite"]), []);
    assert.deepEqual(sees(a, [...START, "bash", "read", "task"]), [...START, "bash", "read", "task"]);
    const reply = await hooks.tool.start_single_task.execute({}, ctx());
    assert.equal(reply, ACK);
    const b = await request(hooks), c = await request(hooks, { msgs: [user("msg_later")] });
    assert.deepEqual(b.names, a.names); assert.deepEqual(c.names, a.names);
    assert.deepEqual(b.defs, a.defs);
    assert.equal(b.system, "You are opencode");
  });

  test(`[${impl}] visible from the request after start_multi_task, whose reply carries all six full texts; todowrite stays hidden`, async () => {
    const { hooks } = await make(file); await say(hooks, "Fix A. Also B.");
    await request(hooks);
    const r = await hooks.tool.start_multi_task.execute({}, ctx());
    assert.match(r, /^Task list started\.\nCall file_tasks now/);
    assert.equal(r.slice(r.indexOf("\n\nThe task tools:\n")), "\n\nThe task tools:\n" + SIX.map((k) => `- ${k}: ${hooks.tool[k].description}`).join("\n"));
    const b = await request(hooks);
    assert.deepEqual(sees(b, SIX), SIX);
    assert.equal(b.names.includes("todowrite"), false);
    for (const k of SIX) assert.equal(b.defs[k], "", k);
    await hooks.tool.file_tasks.execute({ tasks: [{ title: "A", details: "Fix A." }, { title: "B", details: "Fix B." }] }, ctx());
    const c = await request(hooks);
    assert.deepEqual(c.names, b.names);
    assert.doesNotMatch(c.system, /todo/i, "the task context asks for no todo list");
    await hooks.tool.finish_task.execute({ id: 1, handoff: "h", report: "r" }, ctx());
    assert.deepEqual((await request(hooks)).names, b.names, "task 2, after the clean slate");
  });

  test(`[${impl}] the newest user message is marked whatever it is: the driver's own turn, opencode's continue turn, before a clean slate drops it`, async () => {
    const { hooks } = await make(file); await say(hooks, "Fix it.");
    const old = user("msg_1"), cont = { info: { id: "msg_2", sessionID: SID, role: "user", time: { created: clock++ } }, parts: [{ id: "x", type: "text", synthetic: true, text: "Continue if you have next steps, or stop and ask for clarification if you are unsure how to proceed." }] };
    const a = await request(hooks, { msgs: [old, cont] });
    assert.deepEqual(sees(a, [...SIX, "todowrite"]), []);
    assert.equal(old.info.tools, undefined, "only the newest is touched");
    const same = [user("msg_b"), user("msg_a")]; same[1].info.time.created = same[0].info.time.created;      // a tie: the larger id
    assert.deepEqual(sees(await request(hooks, { msgs: same }), SIX), []);
    // multi: a task boundary whose clean slate drops every stored message, the user's included
    const m = await make(file); await say(m.hooks, "Fix A. Also B."); await request(m.hooks);
    await m.hooks.tool.start_multi_task.execute({}, ctx());
    await m.hooks.tool.file_tasks.execute({ tasks: [{ title: "A", details: "Fix A." }, { title: "B", details: "Fix B." }] }, ctx());
    await m.hooks.tool.finish_task.execute({ id: 1, handoff: "h", report: "r" }, ctx());
    const early = user("msg_0"); early.info.time.created = 1;
    const b = await request(m.hooks, { msgs: [early] });
    assert.notEqual(b.msgs[0].info.id, "msg_0", "the view starts afresh");
    assert.deepEqual(sees(b, [...SIX, "todowrite"]), SIX);
  });

  test(`[${impl}] what opencode stored is respected: another plugin's or the client's own toggles stay, ours never block showing`, async () => {
    const { hooks } = await make(file); await say(hooks, "Fix A. Also B.");
    const m = user("msg_t", { tools: { read: false, file_tasks: false } });
    const a = await request(hooks, { msgs: [m] });
    assert.equal(a.names.includes("read"), false); assert.equal(m.info.tools.read, false);
    await hooks.tool.start_multi_task.execute({}, ctx());
    const b = await request(hooks, { msgs: [m] });
    assert.deepEqual(sees(b, SIX), SIX);
    assert.equal(b.names.includes("read"), false);
  });

  test(`[${impl}] a second process on the same state: single stays hidden, multi stays visible`, async () => {
    const one = await make(file); await say(one.hooks, "Fix it."); await request(one.hooks);
    await one.hooks.tool.start_single_task.execute({}, ctx()); await one.hooks.dispose();
    const two = await make(file, {}, one.dir);
    assert.deepEqual(sees(await request(two.hooks), [...SIX, "todowrite"]), []);
    const a = await make(file); await say(a.hooks, "Fix A. Also B."); await request(a.hooks);
    await a.hooks.tool.start_multi_task.execute({}, ctx()); await a.hooks.dispose();
    const b = await make(file, {}, a.dir);
    assert.deepEqual(sees(await request(b.hooks), [...SIX, "todowrite"]), SIX);
  });

  test(`[${impl}] two sessions in one process are told apart; a sub-agent session sees none of the driver's tools`, async () => {
    const { hooks, dir } = await make(file); await say(hooks, "Fix A. Also B.");
    await hooks.event(ev("session.created", { info: { id: "ses_kid", parentID: SID } }));
    await request(hooks); await hooks.tool.start_multi_task.execute({}, ctx());
    assert.deepEqual(sees(await request(hooks, { msgs: [user("k", {}, "ses_kid")], sid: "ses_kid", agent: "general" }), [...SIX, ...START, "todowrite"]), []);
    await say(hooks, "Other.", "ses_other");
    assert.deepEqual(sees(await request(hooks, { msgs: [user("o", {}, "ses_other")], sid: "ses_other" }), SIX), []);
    assert.deepEqual(sees(await request(hooks), SIX), SIX);
    const before = JSON.stringify(state(dir));
    assert.equal(await hooks.tool.file_tasks.execute({ tasks: [{ title: "x", details: "y" }] }, ctx("ses_kid")), INERT);
    assert.equal(state(dir, "ses_kid"), null); assert.equal(JSON.stringify(state(dir)), before);
  });

  test(`[${impl}] single: a task-list tool called anyway gets one line and changes nothing (undeclared, or run directly)`, async () => {
    const { hooks, dir } = await make(file); await say(hooks, "Fix it."); await request(hooks);
    await hooks.tool.start_single_task.execute({}, ctx());
    const before = JSON.stringify(state(dir));
    for (const k of SIX) assert.equal(await undeclared(hooks, k), INERT, k);
    const args = { file_tasks: { tasks: [{ title: "x", details: "y" }] }, add_task: { title: "x", details: "y" }, task_note: { id: 1, text: "n" }, finish_task: { id: 1, handoff: "h", report: "r" }, give_up_task: { id: 1, reason: "r", handoff: "h", report: "r" }, list_tasks: {} };
    for (const k of SIX) { assert.equal(await call(hooks, k), null); assert.equal(await hooks.tool[k].execute(args[k], ctx()), INERT, k); }
    assert.equal(JSON.stringify(state(dir)), before);
    assert.equal(INERT.split("\n").length, 1);
    assert.equal(events(dir).filter((e) => e.event === "inert-call").length, 12);
    assert.match(await undeclared(hooks, "todowrite"), /unavailable tool 'todowrite'/, "opencode's own answer");
    assert.match(await undeclared(hooks, "nosuch"), /unavailable tool 'nosuch'/);
  });

  test(`[${impl}] single / no choice: no follow-up of any kind at a stop, so never the closing request`, async () => {
    for (const way of ["single", "refusals", "reprompt"]) {
      const { hooks, dir } = await make(file); await say(hooks, "Fix it."); await request(hooks);
      if (way === "single") await hooks.tool.start_single_task.execute({}, ctx());
      if (way === "refusals") for (let i = 0; i < 3; i++) { assert.match(await call(hooks, "read"), /^Not run: /); await request(hooks); }
      if (way === "reprompt") { await idle(hooks); assert.equal(state(dir).pending.kind, "choice"); await say(hooks, state(dir).pending.text); }
      await hooks.event(ev("todo.updated", { sessionID: SID, todos: [{ content: "x", status: "pending" }] }));
      await hooks.tool.finish_task.execute({ id: 1, handoff: "h", report: "r" }, ctx());
      for (let i = 0; i < 3; i++) await idle(hooks);
      const fu = events(dir).filter((e) => e.event === "followup").map((e) => e.kind);
      assert.deepEqual(fu, way === "reprompt" ? ["choice"] : [], way);
      assert.equal(state(dir).final_pass, null); assert.equal(state(dir).pending ?? null, null);
      assert.equal(state(dir).tasks[0].status, "open", "finish_task did not close it");
      const r = await request(hooks);
      assert.doesNotMatch(r.system, /All tasks are closed|now closed/);
    }
  });

  test(`[${impl}] a list cancelled after three refusals hides the tools again`, async () => {
    const { hooks } = await make(file); await say(hooks, "Fix A. Also B."); await request(hooks);
    await hooks.tool.start_multi_task.execute({}, ctx());
    for (let i = 0; i < 3; i++) { await request(hooks); assert.match(await call(hooks, "read"), /^Not run/); }
    assert.deepEqual(sees(await request(hooks), SIX), []);
    assert.equal(await undeclared(hooks, "file_tasks"), INERT);
  });

  test(`[${impl}] start_multi_task and file_tasks in one response: file_tasks was not in the list yet: one line, no strike, files next step`, async () => {
    const { hooks, dir } = await make(file); await say(hooks, "Fix A. Also B."); await request(hooks);
    await hooks.tool.start_multi_task.execute({}, ctx());
    assert.equal(await undeclared(hooks, "file_tasks"), NEXT);
    const ff = state(dir).file_first;
    assert.deepEqual([ff.failed, ff.blocked, !!state(dir).started], [0, 0, true]);
    await request(hooks);
    assert.match(await hooks.tool.file_tasks.execute({ tasks: [{ title: "A", details: "Fix A." }] }, ctx()), /^Filed 1 task/);
    // a truly malformed call of the visible tool keeps 0.4.3-2's own handling
    const m = await make(file); await say(m.hooks, "Fix A. Also B."); await request(m.hooks); await m.hooks.tool.start_multi_task.execute({}, ctx()); await request(m.hooks);
    await call(m.hooks, "invalid", { tool: "file_tasks", error: "Invalid input for tool file_tasks: JSON parsing failed" });
    assert.equal(state(m.dir).file_first.failed, 1);
  });

  test(`[${impl}] a hidden tool named before the choice is refused as any call is (0.4.3-2), and counts`, async () => {
    const { hooks, dir } = await make(file); await say(hooks, "Fix it."); await request(hooks);
    assert.match(await undeclared(hooks, "file_tasks"), /^Not run: before anything else, call start_single_task\(\) or start_multi_task\(\)/);
    assert.equal(state(dir).choices[0].refused, 1);
  });

  test(`[${impl}] multi: the closing request still comes once; a later one-task request is never closed by a tool and gets none`, async () => {
    const { hooks, dir } = await make(file); await say(hooks, "Fix A. Also B."); await request(hooks);
    await hooks.tool.start_multi_task.execute({}, ctx());
    await hooks.tool.file_tasks.execute({ tasks: [{ title: "A", details: "Fix A." }] }, ctx());
    assert.match(await hooks.tool.finish_task.execute({ id: 1, handoff: "h", report: "r" }, ctx()), /All tasks are closed \(1 done\)/);
    await say(hooks, "One more thing: rename it.");
    await request(hooks);
    const n = state(dir).tasks.length;
    assert.equal(await hooks.tool.finish_task.execute({ id: n, handoff: "h", report: "r" }, ctx()), INERT);
    assert.equal(state(dir).tasks[n - 1].status, "open");
    const b0 = JSON.stringify(state(dir).boundary);
    for (let i = 0; i < 2; i++) await idle(hooks);
    assert.deepEqual(events(dir).filter((e) => e.event === "followup"), []);
    assert.equal(JSON.stringify(state(dir).boundary), b0, "no clean slate for it either");
  });

  test(`[${impl}] after a compaction no text asks for a todo list (single and a filed task)`, async () => {
    for (const multi of [false, true]) {
      const { hooks, dir } = await make(file); await say(hooks, "Fix A. Also B."); await request(hooks);
      await hooks.tool[multi ? "start_multi_task" : "start_single_task"].execute({}, ctx());
      if (multi) await hooks.tool.file_tasks.execute({ tasks: [{ title: "A", details: "Fix A." }, { title: "B", details: "Fix B." }] }, ctx());
      const out = { context: [], prompt: undefined };
      await hooks["experimental.session.compacting"]({ sessionID: SID }, out);
      await hooks["experimental.chat.messages.transform"]({}, { messages: [user("msg_s")] });       // the summarizer's own view
      await hooks.event(ev("session.compacted", { sessionID: SID }));
      const t = 4e12, msgs = [{ info: { id: "msg_c", sessionID: SID, role: "user", time: { created: t } }, parts: [{ id: "c", type: "compaction" }] },
        { info: { id: "msg_d", sessionID: SID, role: "assistant", summary: true, time: { created: t + 1 } }, parts: [{ id: "d", type: "text", text: "## Task checklist\n- [in progress] A" }] },
        { info: { id: "msg_e", sessionID: SID, role: "user", time: { created: t + 2 } }, parts: [{ id: "e", type: "text", synthetic: true, text: "Continue if you have next steps, or stop and ask for clarification if you are unsure how to proceed." }] }];
      const r = await request(hooks, { msgs });
      assert.doesNotMatch(JSON.stringify(r.msgs.map((m) => m.parts)) + r.system + JSON.stringify(out.context), /todo/i, `multi ${multi}`);
      assert.deepEqual(sees(r, [...SIX, "todowrite"]), multi ? SIX : [], "the tools are right after it");
      assert.ok(events(dir).some((e) => e.event === "anchor-shown"), "the anchor itself is kept");
    }
  });

  test(`[${impl}] the event log names the visible tools at every step, and says so when a marked tool would still be sent`, async () => {
    const { hooks, dir } = await make(file); await say(hooks, "Fix A. Also B.");
    const a = await request(hooks);
    await hooks.tool.start_multi_task.execute({}, ctx());
    const b = await request(hooks);
    const t = events(dir).filter((e) => e.event === "tools");
    assert.equal(t.length, 2);
    assert.deepEqual(t[0].visible, [...a.names].sort()); assert.deepEqual(t[1].visible, [...b.names].sort());
    assert.deepEqual([...t[0].hidden].sort(), [...SIX, "todowrite"].sort()); assert.deepEqual(t[1].hidden, ["todowrite"]);
    assert.deepEqual([t[0].session, t[0].step, t[1].step], [SID, 1, 2]);
    assert.equal(events(dir).some((e) => e.event === "hide-failed"), false);
    // an opencode that hands the request another user message than the one marked: the log says which tools got through
    const { hooks: h2, dir: d2 } = await make(file); await say(h2, "Fix it.");
    await h2["experimental.chat.messages.transform"]({}, { messages: [user("msg_q")] });
    await h2["experimental.chat.system.transform"]({ sessionID: SID, model: {} }, { system: ["s"] });
    await h2["chat.params"]({ sessionID: SID, agent: "build", model: {}, provider: {}, message: { id: "other", tools: undefined } }, {});
    const f = events(d2).filter((e) => e.event === "hide-failed");
    assert.equal(f.length, 1); assert.deepEqual([...f[0].tools].sort(), [...SIX, "todowrite"].sort());
  });

  test(`[${impl}] bash: 900 to 1,000 characters with opencode's own values; unknown text left alone and logged once`, async () => {
    const { hooks, dir } = await make(file); await say(hooks, "x");
    const b = (await request(hooks)).defs.bash;
    assert.ok(b.length >= 900 && b.length <= 1000, String(b.length));
    for (const s of ["bash", "linux", "`workdir`", "120000 ms", "`timeout`", "background", "2>&1 &", "/tmp/opencode", "2000 lines", "51200 bytes", "one message", "read, edit, write, glob and grep"]) assert.ok(b.includes(s), s);
    assert.doesNotMatch(b, /\bgit\b|commit|\bPR\b|quot|mkdir|newline|&&|<good-example>|persistent/i);
    assert.doesNotMatch(b, LEAK);
    const mod = { ...REAL.bash };
    const alt = mod.description.replace("OS: linux, Shell: bash", "OS: darwin, Shell: zsh").replace("120000ms", "300000ms").replace("/tmp/opencode", "/var/oc").replace("2000 lines or 51200 bytes", "99 lines or 7 bytes");
    const o = { description: alt, parameters: {} }; await hooks["tool.definition"]({ toolID: "bash" }, o);
    for (const s of ["zsh", "darwin", "300000 ms", "/var/oc", "99 lines", "7 bytes"]) assert.ok(o.description.includes(s), s);
    for (let i = 0; i < 3; i++) { const u = { description: "Run a command.", parameters: {} }; await hooks["tool.definition"]({ toolID: "bash" }, u); assert.equal(u.description, "Run a command."); }
    assert.deepEqual(events(dir).filter((e) => e.event === "trim-unmatched").map((e) => e.tool), ["bash"]);
  });

  test(`[${impl}] nothing the model reads names the benchmark or asks for a todo list`, async () => {
    const { hooks } = await make(file); await say(hooks, "Fix A. Also B.");
    const seen = [];
    seen.push((await request(hooks)).system, await call(hooks, "read"));
    seen.push(await hooks.tool.start_multi_task.execute({}, ctx()), (await request(hooks)).system, await call(hooks, "read"));
    seen.push(await hooks.tool.file_tasks.execute({ tasks: [{ title: "A", details: "Fix A." }, { title: "B", details: "Fix B." }] }, ctx()), (await request(hooks)).system);
    seen.push(await hooks.tool.task_note.execute({ id: 1, text: "n" }, ctx()), await hooks.tool.finish_task.execute({ id: 1, handoff: "h", report: "r" }, ctx()), await hooks.tool.finish_task.execute({ id: 2, handoff: "h", report: "r" }, ctx()), ACK, INERT, NEXT);
    const t = seen.filter(Boolean).join("\n");
    assert.doesNotMatch(t, LEAK); assert.doesNotMatch(t, /todo/i);
  });
}
