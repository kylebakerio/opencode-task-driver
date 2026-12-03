// 0.4.2-3 (v4.2.2) through the opencode adapter: finalReport (on by default). finish_task / give_up_task take a `report`
// beside the handoff; the later tasks' requests carry every earlier handoff and no report; once every task is closed the
// request carries every report, and the closing request asks for the final summary from them. Events record the handoff and
// report sizes per task (finished / gave-up) and the reports shown at the end (report-shown). Failing-first:
// OTD_IMPL_FILE=<the 0.4.2-2 build> runs these against the v4.2.1 build, where they fail.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { V431_OFF } from "./v4-off.mjs";   // 0.4.3-1: these cases pin 0.4.2-3 (v4.2.2) with choiceGate off

const HERE = path.dirname(fileURLToPath(import.meta.url));
const IMPLS = process.env.OTD_IMPL_FILE ? { [path.basename(process.env.OTD_IMPL_FILE)]: path.resolve(process.env.OTD_IMPL_FILE) }
  : { src: path.join(HERE, "../src/plugin.js"), dist: path.join(HERE, "../dist/opencode-task-driver.js") };
const SID = "ses_v422";
const REQUEST = "There are three problems:\n1. config.txt must read `limit = 10`.\n2. cache entries must expire after 60 s.\n3. page.txt needs `title: Home`.";
const TASKS = [{ title: "Task 1", details: "Details 1: ERR-1." }, { title: "Task 2", details: "Details 2: ERR-2." }, { title: "Task 3", details: "Details 3: ERR-3." }];
const HANDOFF = (n) => `HANDOFF-${n}: changed file-${n}.js (fn${n}); gotcha ${n}.`;
const REPORT = (n) => `REPORT-${n}: verified case ${n}; try it on page ${n}; constraint ${n} kept.`;
const FEATURES = ["file-map", "test-rule", "requirements-check", "implicit-tasks", "compaction-anchor", "step-lists", "request-words", "planner-notes",
  "done-notes", "notes-any-task", "start-gate", "lean-tools", "interactive-answers", "typed-first-message", "task-wording", "file-first", "final-report"];
const FINISH = "Mark a task done. The next task then starts in a fresh conversation that shows the task list with each finished task's handoff, so put in the handoff what the remaining tasks need from this one. Put what the user should read about this task at the end in the report: the remaining tasks do not see it, and every task's report is shown again for the final summary once all tasks are closed. Returns the next task.";
const GIVE_UP = "Mark a task as one that cannot be done, with the reason, a handoff for the remaining tasks and a report for the final summary. Returns the next task.";
const HANDOFF_ARG = "For the remaining tasks, focused and terse: what you changed (the files and functions that matter for them, and how they connect), gotchas they need to know, and problems you found in the existing code and fixed. What was verified, how to test it and how the request's constraints were kept go in the report, not here.";
const REPORT_ARG = "For the user, who reads it at the end: what this task changed, as the user will see it, what was verified and how, how to test it, and how the request's constraints were kept. It is kept outside the conversation and not shown to the remaining tasks; once every task is closed, every task's report is shown for the final summary. If this task changed something an earlier task's report describes, say so here.";
const FINAL_SUMMARY = "Then end with your final summary for the user: build it from the tasks' reports in the task context, brought up to date with anything this last step found or changed.";
const REPORT_HEAD = "The reports the tasks wrote for the final summary, one per task, in order:";
const LEAK = /benchmark|harness|grading|hidden test|graded/i;

async function make(file, opts = {}, dir = fs.mkdtempSync(path.join(os.tmpdir(), "otd-v422-"))) {
  delete process.env.OPENCODE_TASK_DRIVER;
  const mod = await import(pathToFileURL(file).href);
  const hooks = await mod.TaskDriver({ client: { session: {} }, directory: "/nonexistent-dir" }, { dir, delivery: "file", ...V431_OFF, ...opts });
  return { hooks, dir };
}
const ev = (type, properties) => ({ event: { type, properties } });
const ctx = (messageID = "msg_tool") => ({ sessionID: SID, messageID, agent: "build" });
const events = (dir) => fs.readFileSync(path.join(dir, ".events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
const stateOf = (dir) => JSON.parse(fs.readFileSync(path.join(dir, SID + ".json"), "utf8"));
const say = (hooks, text) => hooks["chat.message"]({ sessionID: SID, agent: "build", model: { providerID: "p", modelID: "m" } }, { message: {}, parts: [{ type: "text", text }] });
async function request(hooks) {     // one model request: the view, then the system prompt as the model gets it
  await hooks["experimental.chat.messages.transform"]({}, { messages: [{ info: { id: "msg_x", sessionID: SID, role: "user", time: { created: 4e15 } }, parts: [{ id: "px", type: "text", text: "go" }] }] });
  const out = { system: ["You are opencode, an interactive CLI tool."] };
  await hooks["experimental.chat.system.transform"]({ sessionID: SID, model: {} }, out);
  return out.system[0];
}
async function idle(hooks, dir) {
  await hooks.event(ev("session.status", { sessionID: SID, status: { type: "busy" } }));
  await hooks.event(ev("message.updated", { info: { role: "assistant", sessionID: SID, time: { created: 1, completed: 2 }, finish: "stop" } }));
  await hooks.event(ev("session.status", { sessionID: SID, status: { type: "idle" } }));
  return stateOf(dir).pending;
}
const noReport = (text, where) => { for (const n of [1, 2, 3]) assert.doesNotMatch(String(text), new RegExp(`REPORT-${n}`), `${where}: report ${n} leaked`); };
async function started(file) {
  const m = await make(file);
  await say(m.hooks, REQUEST);
  await m.hooks.tool.start_task_list.execute({}, ctx());
  await m.hooks.tool.file_tasks.execute({ tasks: TASKS }, ctx());
  return m;
}

for (const [impl, file] of Object.entries(IMPLS)) {
  test(`[${impl}] v4.2.2 is the default focus: v4.2.1's features + final-report; finish_task / give_up_task take a report`, async () => {
    const { hooks, dir } = await make(file);
    const loaded = events(dir)[0];
    assert.equal(loaded.version, process.env.OTD_IMPL_FILE ? loaded.version : "0.4.3-2"); assert.equal(loaded.mode, "focus");
    assert.deepEqual(loaded.features, FEATURES);
    assert.deepEqual(Object.keys(hooks.tool.finish_task.args), ["id", "handoff", "report"]);
    assert.deepEqual(Object.keys(hooks.tool.give_up_task.args), ["id", "reason", "handoff", "report"]);
    assert.equal(hooks.tool.finish_task.description, FINISH);
    assert.equal(hooks.tool.give_up_task.description, GIVE_UP);
    for (const t of ["finish_task", "give_up_task"]) {
      assert.equal(hooks.tool[t].args.handoff.description, HANDOFF_ARG);
      assert.equal(hooks.tool[t].args.report.description, REPORT_ARG);
      assert.equal(hooks.tool[t].args.report.type, "string");
    }
    assert.ok(hooks.tool.task_note.description.endsWith("A note does not finish a task: when a task is finished, call finish_task, and put the completion summary in its handoff and report."));
    const all = JSON.stringify(Object.fromEntries(Object.entries(hooks.tool).map(([k, t]) => [k, [t.description, t.args]])));
    assert.doesNotMatch(all, LEAK);
    // off: 0.4.2-2's tools exactly (test/v422-compat.test.js compares everything)
    const off = await make(file, { finalReport: false });
    assert.deepEqual(Object.keys(off.hooks.tool.finish_task.args), ["id", "handoff"]);
    assert.equal(events(off.dir)[0].features.includes("final-report"), false);
  });

  test(`[${impl}] three tasks: later requests carry every earlier handoff and no report; the end carries every report`, async () => {
    const { hooks, dir } = await started(file);
    const t1 = await request(hooks);
    assert.match(t1, /The current task is task 1 of 3: Task 1/);
    assert.ok(t1.includes("When a task is done, call finish_task with its id, a handoff (what the remaining tasks need to know from this one) and a report (what the user should read about this task at the end)."));
    for (const n of [1, 2]) {
      const out = await hooks.tool.finish_task.execute({ id: n, handoff: HANDOFF(n), report: REPORT(n) }, ctx(`msg_fin${n}`));
      noReport(out, `finish_task ${n}'s result`);
      const sys = await request(hooks);
      assert.match(sys, new RegExp(`The current task is task ${n + 1} of 3: Task ${n + 1}`));
      for (let k = 1; k <= n; k++) assert.ok(sys.includes(`Handoff: ${HANDOFF(k)}`), `task ${n + 1} sees handoff ${k}`);
      noReport(sys, `task ${n + 1}'s request`);
      noReport(await hooks.tool.list_tasks.execute({}, ctx()), "list_tasks");
      noReport(await hooks.tool.task_note.execute({ id: n + 1, text: "progress" }, ctx()), "task_note");
      const compacting = { context: [], prompt: undefined };
      await hooks["experimental.session.compacting"]({ sessionID: SID }, compacting);
      noReport(JSON.stringify(compacting), `task ${n + 1}'s compaction`);
      await hooks["experimental.chat.messages.transform"]({}, { messages: [{ info: { id: "msg_s", sessionID: SID, role: "user", time: { created: 4e15 } }, parts: [] }] });   // the summarizer's request
    }
    const last = await hooks.tool.finish_task.execute({ id: 3, handoff: HANDOFF(3), report: REPORT(3) }, ctx("msg_fin3"));
    assert.match(last, /^Task 3 marked done\.\n\nAll tasks are closed \(3 done\)\./);
    assert.ok(last.endsWith(FINAL_SUMMARY), last);
    const end = await request(hooks);
    assert.match(end, /The tasks, all now closed:/);
    for (const n of [1, 2, 3]) { assert.ok(end.includes(`Handoff: ${HANDOFF(n)}`)); assert.ok(end.includes(`${n}. Task ${n}\n   ${REPORT(n)}`), `report ${n} at the end`); }
    assert.ok(end.indexOf(REPORT_HEAD) > end.indexOf(`Handoff: ${HANDOFF(3)}`));
    assert.doesNotMatch(end, LEAK);
    // the state keeps them apart; the events record the sizes per task and what the end showed
    const st = stateOf(dir);
    assert.deepEqual(st.tasks.map((t) => [t.handoff, t.report]), [1, 2, 3].map((n) => [HANDOFF(n), REPORT(n)]));
    const evs = events(dir);
    assert.deepEqual(evs.filter((e) => e.event === "finished").map((e) => [e.id, e.handoff_chars, e.report_chars]), [1, 2, 3].map((n) => [n, HANDOFF(n).length, REPORT(n).length]));
    const shown = evs.filter((e) => e.event === "report-shown");
    assert.equal(shown.length, 1, "logged once, when the closing view first renders");
    assert.deepEqual([shown[0].reports, shown[0].chars], [3, [1, 2, 3].reduce((a, n) => a + REPORT(n).length, 0)]);
    assert.equal(evs.filter((e) => e.event === "shown" && e.chars).length >= 4, true);
    assert.doesNotMatch(JSON.stringify(evs), LEAK);
    await request(hooks);
    assert.equal(events(dir).filter((e) => e.event === "report-shown").length, 1, "not again while the view is unchanged");
  });

  test(`[${impl}] the idle path: the last task set aside, the closing follow-up asks for the summary; the reports are shown`, async () => {
    const { hooks, dir } = await started(file);
    await request(hooks);
    await hooks.tool.finish_task.execute({ id: 1, handoff: HANDOFF(1), report: REPORT(1) }, ctx("msg_f1"));
    await request(hooks);
    await hooks.tool.give_up_task.execute({ id: 2, reason: "the cache server is not reachable", handoff: HANDOFF(2), report: REPORT(2) }, ctx("msg_g2"));
    const t3 = await request(hooks);
    noReport(t3, "task 3's request");
    assert.ok(t3.includes(`Reason: the cache server is not reachable`) && t3.includes(`Handoff: ${HANDOFF(2)}`));
    const nudge = await idle(hooks, dir);
    assert.equal(nudge.kind, "nudge"); noReport(nudge.text, "the nudge");
    assert.ok(nudge.text.endsWith("Continue working on this task. When it is done, call finish_task with a handoff for the remaining tasks and a report for the final summary; if it cannot be done, call give_up_task with the reason, a handoff and a report."));
    await say(hooks, nudge.text);
    await idle(hooks, dir).then((p) => say(hooks, p.text));
    const fin = await idle(hooks, dir);
    assert.equal(fin.kind, "final");
    assert.ok(fin.text.endsWith(FINAL_SUMMARY));
    await say(hooks, fin.text);
    const end = await request(hooks);
    assert.ok(end.includes(`1. Task 1\n   ${REPORT(1)}\n2. Task 2\n   ${REPORT(2)}\n</task_context>`), end.slice(end.indexOf(REPORT_HEAD)));
    assert.deepEqual(events(dir).filter((e) => e.event === "gave-up").map((e) => [e.id, e.handoff_chars, e.report_chars]), [[2, HANDOFF(2).length, REPORT(2).length]]);
  });
}
