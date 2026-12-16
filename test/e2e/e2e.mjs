#!/usr/bin/env node
// End-to-end test against the real opencode binary and a scripted mock model. No GPU, no network: the whole thing
// re-runs itself inside `bwrap --unshare-net` (Linux; pass --no-sandbox to skip, at your own risk), and opencode
// gets its own XDG config/data/state/cache directories, so your opencode setup and sessions are not touched.
//
//   node test/e2e/e2e.mjs [v4.3-2-single|v4.3-2-multi|v4.3-2-refused|v4.3-1-single|v4.3-1-multi|v4.3-1-refused|v4.3-1-nochoice|v4.3-1-text|v4.2.2|v4.2.1|v4.2.1-deadlock|v4.2.1-single|v4.2.1-malformed|v4.2|v4.2-multi|v4.1|v4|v4-multi|focus|focus-serve|focus-edge|serve|run|probe|enforce|enforce-serve|all] [--out DIR] [--no-sandbox]
//                         [--strict-system]
//
//   The mock model always runs the focus modes STRICT: like Qwen3.8 Flash-Next's chat template on llama.cpp it rejects
//   (HTTP 500) a request whose system message is not the first message, and the focus checks require zero rejections.
//   --strict-system runs every mode that way (0.2.0's `tasks` mode sends its block as a second system message).
//
//   v4: mode "focus" with 0.4.0's defaults (v4 on), driven like run: ONE problem, so nothing is filed and the request is
//          task 1. A step that reports 9000 prompt tokens makes opencode compact inside the task: checks the checklist ask in
//          the summarizer's prompt (the request verbatim + the step list), the request repeated word for word after the
//          summary with the step list and the todo-list line, "Continue with the task.", one system message per request,
//          the ONE step follow-up; then a continue text (no new task) and a second message (task 2, same conversation).
//   v4-multi: v4 with three problems filed: compactions inside task 1 and task 2, each with the checklist ask scoped to
//          the current task (task 2's from the plugin's own prompt), task 1's step list kept with it, none in task 2.
//   v4.1: mode "focus" with 0.4.1's defaults: v4-multi's flow, with notes from a first look at the code filed on task 2
//          only. Checks that file_tasks' `notes` reached the model optional, that the labelled notes are in the task
//          context of every task-2 request (after its compaction too) and of no other request, one system message each,
//          and that the summarizer's checklist ask carries none of them. v4 and v4-multi run with plannerNotes off (0.4.0).
//   v4.2.1: mode "focus" with 0.4.2.1's defaults, the three problems: the task-wording line, start_task_list (its
//          instructions without the planner-notes line), then a read BEFORE filing: refused by tool.execute.before on the
//          real binary -- the model's next request carries the refusal text as that call's result, the stored part is an
//          error, the session goes on (file_tasks, then the focus flow and its follow-ups).
//   v4.3-1-*: mode "focus" with 0.4.3-1's defaults (choiceGate on): the one line is the forced start choice (start_multi_task /
//          start_single_task; no start_task_list). -single: chosen single (no block after it, nothing refused, no follow-up);
//          -multi: chosen multi, then v4.2.2's three-task flow (handoffs to later tasks, reports at the end); -refused: a read
//          before the choice is refused on the real binary (its stored part an error with the text), then single; -nochoice:
//          the same bash four times, three refused, the 3rd proceeds as one task, the 4th runs; -text: text-only answers get
//          exactly ONE re-prompt (a follow-up turn of kind "choice"), the second stop none (recorded no_choice).
//   v4.3-2-single / -multi / -refused: v4.3-1's flows with 0.4.3-2's default gate (wording B: the gate line + "Several symptoms of
//          one bug, the steps of one change, and investigating then fixing one problem are each one task."), checked to reach the
//          model verbatim; the v4.3-1 modes run with choiceOneTask off (wording A).
//   v4.3-1-todorefused / -todoskip / -endcheck: the single path's todo options: a call before the first todowrite refused (then
//          todowrite, the work); three refusals, then it goes on without a list (todo_skipped); a stop with two todo items open
//          gets ONE end-check follow-up naming them, the model finishes and completes the list, no second follow-up. -single
//          also checks that start_single_task's reply (the todo guidance) reaches the model as that call's result.
//   v4.2.2: mode "focus" with 0.4.2-3's defaults (finalReport on), the three problems, each closed with a handoff and a
//          report carrying its own marker; a compaction inside task 2. Checks that every later task's request (and the
//          summarizer's prompt) carries the earlier handoffs and no report, that the requests after the last task closed
//          carry all three reports and the closing request asks for the final summary from them, that the state keeps
//          handoff and report apart, and the events' sizes (finished: handoff_chars / report_chars; report-shown).
//   v4.2.1-deadlock: start_task_list, then the same bash call four times: three refused, the third cancels the list
//          (list-cancelled; its text says so): the fourth runs with the normal prompt (no block, one-line tool texts);
//          start_task_list once more is declined (no re-arm for the request).
//   v4.2.1-single (build 0.4.2-1): ONE problem, started anyway; three reads in ONE response after start_task_list: all
//          refused, one strike, no cancel; the request filed as one task: every later request's task context shows the
//          request once (a pointer under the task's title), one system message each.
//   v4.2.1-malformed (build 0.4.2-1): file_tasks with arguments that are not JSON (opencode's `invalid` stand-in: the
//          model reads opencode's own parse error, then how to file -- tool.execute.after's change reaching the model),
//          file_tasks with no tasks (the driver's error, then how to file), not-JSON again: the 3rd failed filing cancels
//          the list (the parse error, then the no-list line); the work then runs in the no-list state.
//   v4.2: mode "focus" with 0.4.2's defaults (0.4.2.1's two options off): v4's ONE problem, the model keeping no todo list. Checks the one-line block
//          and the one-line task-tool descriptions (tool.definition) in every request, the summary followed by nothing
//          but the request and "Continue with the task.", no follow-up.
//   v4.2-multi: the three problems, started with start_task_list: one-line block and tool texts before it, the full
//          ones after (also in the later `opencode run` processes), the planning instructions as its result, a note on
//          task 3 shown labelled in task 3's context only, a "Task 1 done" note shown under "Status: open." after a
//          compaction, the note results ending with the task's status. v4.1 runs with 0.4.2's options off.
//   focus, focus-serve, focus-edge run with the v4 options off: 0.3.x focus exactly (the checks below pin it).
//   focus, focus-serve: mode "focus" (0.3.0's default) driven like run / serve: each task after the first is worked in a
//          fresh conversation. Checks what every request showed the model (the task context, and only the current
//          task's messages after each boundary), what the summarizer was given for a compaction inside task 2 (only
//          task 2's conversation, not opencode's previous summary from task 1), the handoffs, the git file list, the
//          final pass, and that the stored session still holds everything.
//
//   serve: mode "tasks", `opencode serve` + HTTP, plugin delivery "prompt" (the plugin sends its follow-ups itself)
//   run:   `opencode run` turns, plugin delivery "auto" (= "file" inside `opencode run`); this script is the outside
//          driver: after each turn it reads the pending follow-up from the state file and runs
//          `opencode run --session <id> "<text>"`.
//   enforce, enforce-serve: mode "enforce" (todo-list follow-ups only) driven like run / serve: no task tools or instructions;
//          the model's own todowrite list has open items when it stops, so the plugin sends one follow-up.
//   probe: ONE `opencode run` with delivery forced to "prompt": does `opencode run` stay alive and answer a follow-up
//          the plugin sends when the session goes idle? (opencode 1.18.34: no -- it exits at the first idle and the
//          follow-up is never answered. This mode checks exactly that, so an opencode upgrade that changes it shows.)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { startMock } from "./mock-llm.mjs";
import { V431_REFUSED, V431_NO_CHOICE, V431_FIRST, V431_GUIDE, V431_TODO_REFUSED, V431_TODO_SKIP, V431_CHECK, V422_HANDOFF, V422_REPORT, REQUEST, FOCUS_HANDOFF_1, V4_REQUEST, V4_SECOND, V4_CONTINUE, V4_STEPS, V4_TASK1_STEPS, TASKS, V41_NOTES_2, V42_LATER_NOTE, V42_DONE_NOTE, V421_BLOCKED, V421_CANCELLED, V421_RETRY, V421_CANCEL_NOTE, V421_HOW, V421_BAD_JSON } from "./scenario.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../..");
const PLUGIN = path.join(ROOT, "dist/opencode-task-driver.js");
const argv = process.argv.slice(2);
const flag = (f) => argv.includes(f);
const opt = (f, d) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : d; };
const which = (bin) => spawnSync("sh", ["-c", `command -v ${bin}`], { encoding: "utf8" }).stdout.trim();

if (!flag("--inside") && !flag("--no-sandbox")) {
  if (!which("bwrap")) { console.error("bwrap not found: install bubblewrap, or pass --no-sandbox (opencode may then try the network)"); process.exit(2); }
  const r = spawnSync("bwrap", ["--dev-bind", "/", "/", "--unshare-net", "--die-with-parent", process.execPath, fileURLToPath(import.meta.url), ...argv, "--inside"], { stdio: "inherit" });
  process.exit(r.status ?? 1);
}

const ALL = ["v4.3-2-single", "v4.3-2-multi", "v4.3-2-refused", "v4.3-1-single", "v4.3-1-multi", "v4.3-1-refused", "v4.3-1-nochoice", "v4.3-1-text", "v4.3-1-todorefused", "v4.3-1-todoskip", "v4.3-1-endcheck", "v4.2.2", "v4.2.1", "v4.2.1-deadlock", "v4.2.1-single", "v4.2.1-malformed", "v4.2", "v4.2-multi", "v4.1", "v4", "v4-multi", "focus", "focus-serve", "focus-edge", "serve", "run", "probe", "enforce", "enforce-serve"];
const MODES = (() => { const m = argv.find((a) => [...ALL, "all"].includes(a)) || "all"; return m === "all" ? ALL : [m]; })();
const isEnforce = (mode) => mode.startsWith("enforce");
const isFocus = (mode) => mode.startsWith("focus");
const isV4 = (mode) => mode.startsWith("v4");
const pluginMode = (mode) => (isEnforce(mode) ? "enforce" : isFocus(mode) || isV4(mode) ? "focus" : "tasks");
const mockScenario = (mode) => (mode === "focus-edge" || isV4(mode) ? mode : pluginMode(mode));
const viaRun = (mode) => mode === "run" || mode === "enforce" || mode === "focus" || mode === "focus-edge" || isV4(mode);     // the outside driver re-runs `opencode run`
// the 0.3.x focus checks pin 0.3.x behaviour: those modes run with the v4 options off (then 0.3.2 exactly); v4 and
// v4-multi pin 0.4.0's: plannerNotes and 0.4.2's options off (then 0.4.0 exactly); v4.1 pins 0.4.1's (0.4.2's options
// off); v4.2 and v4.2-multi run 0.4.2's defaults
// v4.2.1 and v4.2.1-deadlock run 0.4.2.1's defaults; v4.2 and v4.2-multi pin 0.4.2's (0.4.2.1's two options off)
const V421_OFF = { taskWording: false, fileFirst: false, finalReport: false, choiceGate: false };
const V42_OFF = { doneNotes: false, notesAnyTask: false, startGate: false, leanTools: false, interactiveAnswers: false, typedFirstMessage: false, ...V421_OFF };
const V4_OFF = { implicitTasks: false, compactionAnchor: false, stepLists: false, requestWords: false, plannerNotes: false, ...V42_OFF };
const isV432 = (mode) => mode.startsWith("v4.3-2");
const isV431 = (mode) => mode.startsWith("v4.3-1") || isV432(mode);   // v4.3-2 = v4.3-1's flows with the gate in wording B
const asV431 = (mode) => mode.replace(/^v4\.3-2/, "v4.3-1");
const isV422 = (mode) => mode.startsWith("v4.2.2");
const isV421 = (mode) => mode.startsWith("v4.2.1");
const isV42 = (mode) => mode.startsWith("v4.2") && !isV421(mode) && !isV422(mode) && !isV431(mode);
// v4.2.2 runs 0.4.2-3's defaults; the v4.2.1 modes pin 0.4.2-2 (finalReport off)
// 0.4.4-c1 runs in test/e2e/c1.mjs; every mode here pins 0.4.3-2 or older
const C1_OFF = { planLine: false, shortClose: false, twoStepClose: false, todo: true, hideTools: false, singleInert: false, shortBash: false, edgeCheck: false, improveCheck: false, continueLast: false, multiTurnReset: false, directPath: false, dividerSplit: false, resumeFrame: false, collectedClose: false };   // 0.4.4c+: off (this older suite pins the builds before 0.4.4)
const pluginOptions = (mode) => ({ ...C1_OFF, ...olderOptions(mode) });
const olderOptions = (mode) => isFocus(mode) ? V4_OFF : isV432(mode) ? { continueTexts: [V4_CONTINUE] } : isV431(mode) ? { continueTexts: [V4_CONTINUE], choiceOneTask: false } : isV422(mode) ? { continueTexts: [V4_CONTINUE], choiceGate: false } : isV421(mode) ? { continueTexts: [V4_CONTINUE], finalReport: false, choiceGate: false } : isV42(mode) ? { continueTexts: [V4_CONTINUE], ...V421_OFF } : mode === "v4.1" ? { continueTexts: [V4_CONTINUE], ...V42_OFF } : isV4(mode) ? { continueTexts: [V4_CONTINUE], plannerNotes: false, ...V42_OFF } : {};
const OUT = path.resolve(opt("--out", fs.mkdtempSync(path.join(os.tmpdir(), "otd-e2e-"))));
const OPENCODE = which("opencode") || path.join(os.homedir(), ".opencode/bin/opencode");
const MODEL = { providerID: "mock", modelID: "mock-20k" };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function setup(mode, mockPort) {
  const dir = path.join(OUT, mode);
  fs.rmSync(dir, { recursive: true, force: true });
  const ws = path.join(dir, "ws"), xdg = path.join(dir, "xdg"), stateDir = path.join(dir, "task-driver");
  fs.mkdirSync(ws, { recursive: true });
  fs.writeFileSync(path.join(ws, "config.txt"), "limit = 5\n");
  fs.writeFileSync(path.join(ws, "page.txt"), "");
  spawnSync("sh", ["-c", "git init -q && git add -A && git -c user.email=e2e@example.com -c user.name=e2e commit -qm base"], { cwd: ws });
  for (const d of ["config/opencode", "data", "state", "cache"]) fs.mkdirSync(path.join(xdg, d), { recursive: true });
  const realCache = path.join(os.homedir(), ".cache/opencode");          // models.json + rg, so nothing is fetched
  if (fs.existsSync(realCache)) fs.cpSync(realCache, path.join(xdg, "cache/opencode"), { recursive: true });
  // opencode installs @opencode-ai/plugin into every config dir and, when the config names an external plugin, waits
  // for that install before loading it: with no network that is ~70 s per start. An existing install (package.json +
  // node_modules, as in ~/.config/opencode) satisfies it at once.
  const realCfg = path.join(os.homedir(), ".config/opencode");
  for (const n of ["package.json", "bun.lock", "package-lock.json"]) if (fs.existsSync(path.join(realCfg, n))) fs.copyFileSync(path.join(realCfg, n), path.join(xdg, "config/opencode", n));
  if (fs.existsSync(path.join(realCfg, "node_modules"))) fs.symlinkSync(path.join(realCfg, "node_modules"), path.join(xdg, "config/opencode/node_modules"));
  const cfg = {
    provider: { mock: { npm: "@ai-sdk/openai-compatible", name: "Mock", options: { baseURL: `http://127.0.0.1:${mockPort}/v1`, apiKey: "none" },
      models: { "mock-20k": { name: "mock-20k", limit: { context: 20000, input: 20000, output: 20000 } } } } },
    model: "mock/mock-20k",
    compaction: { reserved: 16384 },                   // usable window 20000 - 16384: a 9000-token step overflows
    permission: { read: "allow", edit: "allow", bash: "allow" },
    plugin: [["file://" + PLUGIN, { dir: stateDir, mode: pluginMode(mode), delivery: viaRun(mode) ? "auto" : "prompt", ...pluginOptions(mode) }]],
  };
  fs.writeFileSync(path.join(xdg, "config/opencode/opencode.json"), JSON.stringify(cfg, null, 1));
  const env = { ...process.env, XDG_CONFIG_HOME: path.join(xdg, "config"), XDG_DATA_HOME: path.join(xdg, "data"), XDG_STATE_HOME: path.join(xdg, "state"),
    XDG_CACHE_HOME: path.join(xdg, "cache"), OPENCODE_DISABLE_AUTOUPDATE: "1", OPENCODE_DISABLE_MODELS_FETCH: "1", OPENCODE_DISABLE_LSP_DOWNLOAD: "1",
    OPENCODE_DISABLE_CLAUDE_CODE: "1", OPENCODE_DISABLE_DEFAULT_PLUGINS: "1", OPENCODE_DISABLE_SHARE: "1" };
  for (const k of ["OPENCODE_CONFIG_CONTENT", "OPENCODE_CONFIG", "OPENCODE_CONFIG_DIR", "OPENCODE_TASK_DRIVER", "OPENCODE_PURE"]) delete env[k];
  return { mode, dir, ws, stateDir, env };
}

// ---------- serve: the plugin sends its own follow-ups ----------
async function runServe(ctx, mock) {
  const port = 4096 + ALL.indexOf(ctx.mode);
  const logf = fs.openSync(path.join(ctx.dir, "opencode-serve.log"), "w");
  const srv = spawn(OPENCODE, ["serve", "--port", String(port), "--hostname", "127.0.0.1"], { cwd: ctx.ws, env: ctx.env, stdio: ["ignore", logf, logf] });
  const base = `http://127.0.0.1:${port}`;
  // every request has a deadline: a connection made while the server is still starting can be accepted and never
  // answered, and fetch would then wait for its 300 s header timeout
  const api = async (method, p, body, ms = 15000) => {
    const ac = new AbortController(); const to = setTimeout(() => ac.abort(), ms);
    try {
      const r = await fetch(base + p + (p.includes("?") ? "&" : "?") + "directory=" + encodeURIComponent(ctx.ws), { method, headers: { "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined, signal: ac.signal });
      const t = await r.text(); return t ? JSON.parse(t) : null;
    } finally { clearTimeout(to); }
  };
  try {
    for (let i = 0; ; i++) { try { await api("GET", "/session", undefined, 3000); break; } catch { if (i > 100) throw new Error("opencode serve did not start"); await sleep(200); } }
    const s = await api("POST", "/session", {});
    await api("POST", `/session/${s.id}/prompt_async`, { model: MODEL, parts: [{ type: "text", text: REQUEST }] });
    let lastN = -1, stableSince = Date.now(); const t0 = Date.now();
    for (;;) {                                         // settled: idle, and the mock has seen nothing new for 5 s
      await sleep(500);
      const st = await api("GET", "/session/status");
      const busy = st && st[s.id] && st[s.id].type !== "idle";
      if (mock.log.length !== lastN || busy) { lastN = mock.log.length; stableSince = Date.now(); }
      if (Date.now() - stableSince > 5000) break;
      if (Date.now() - t0 > 180000) throw new Error("timed out waiting for the session to settle");
      if (mock.log.length > 60) throw new Error("more than 60 model requests: the session is looping");
    }
    const messages = await api("GET", `/session/${s.id}/message`);
    return { session: s.id, messages, turns: null };
  } finally { srv.kill("SIGTERM"); await sleep(500); }
}

// ---------- run: opencode exits at the first idle; this loop is the outside driver ----------
// Asynchronous on purpose: the mock model lives in this process, so a blocking spawnSync would deadlock it.
function ocRun(ctx, text, session) {
  const a = ["run", "--format", "json", "--dir", ctx.ws, "-m", `${MODEL.providerID}/${MODEL.modelID}`];
  if (session) a.push("--session", session);
  a.push(text);
  return new Promise((resolve) => {
    const p = spawn(OPENCODE, a, { cwd: ctx.ws, env: ctx.env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    p.stdout.on("data", (c) => (stdout += c));
    p.stderr.on("data", (c) => (stderr += c));
    const timer = setTimeout(() => p.kill("SIGKILL"), 180000);
    p.on("close", (code) => {
      clearTimeout(timer);
      const lines = stdout.split("\n").filter((l) => l.startsWith("{")).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
      resolve({ code, lines, sid: (lines.find((l) => l.sessionID) || {}).sessionID, stderr });
    });
  });
}

async function runRun(ctx, mock) {
  const turns = [];
  let t = await ocRun(ctx, ctx.mode === "v4" || ctx.mode === "v4.2" || ctx.mode === "v4.2.1-single" || (isV431(ctx.mode) && asV431(ctx.mode) !== "v4.3-1-multi") ? V4_REQUEST : REQUEST);
  turns.push({ prompt: "(the request)", code: t.code, events: t.lines.length });
  const sid = t.sid;
  if (!sid) throw new Error("no session id from opencode run: " + (t.stderr || "").slice(-500));
  const drain = async () => {
    for (let i = 0; i < 20; i++) {
      if (mock.log.length > 60) throw new Error("more than 60 model requests: the session is looping");
      const f = path.join(ctx.stateDir, sid + ".json");
      const st = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : null;
      if (!st || !st.pending) break;
      t = await ocRun(ctx, st.pending.text, sid);
      turns.push({ prompt: `${st.pending.kind}${st.pending.task ? " (task " + st.pending.task + ")" : ""}`, code: t.code, events: t.lines.length });
    }
  };
  await drain();
  if (ctx.mode === "v4" || ctx.mode === "v4.2") {   // then what a user (or an outside driver) sends later in the same session
    for (const [label, text] of ctx.mode === "v4" ? [["(continue text)", V4_CONTINUE], ["(second request)", V4_SECOND]] : [["(continue text)", V4_CONTINUE]]) {
      ctx.marks = { ...(ctx.marks || {}), [label]: mock.log.length };
      t = await ocRun(ctx, text, sid);
      turns.push({ prompt: label, code: t.code, events: t.lines.length });
      await drain();
    }
  }
  fs.writeFileSync(path.join(ctx.dir, "turns.json"), JSON.stringify(turns, null, 1));
  const ex = spawnSync(OPENCODE, ["export", sid], { cwd: ctx.ws, env: ctx.env, encoding: "utf8", timeout: 120000, maxBuffer: 64 << 20 });
  const body = ex.stdout.slice(ex.stdout.indexOf("{"));
  return { session: sid, messages: JSON.parse(body).messages, turns };
}

// ---------- probe: delivery "prompt" inside a single `opencode run` ----------
async function runProbe(ctx, mock) {
  const t = await ocRun(ctx, REQUEST);
  if (!t.sid) throw new Error("no session id from opencode run: " + (t.stderr || "").slice(-500));
  const atExit = mock.log.length;
  await sleep(5000);                                   // anything still running somewhere would reach the mock now
  const ex = spawnSync(OPENCODE, ["export", t.sid], { cwd: ctx.ws, env: ctx.env, encoding: "utf8", timeout: 120000, maxBuffer: 64 << 20 });
  const messages = JSON.parse(ex.stdout.slice(ex.stdout.indexOf("{"))).messages;
  return { session: t.sid, messages, turns: [{ prompt: "(the request)", code: t.code }], atExit, after: mock.log.length };
}

function probeChecks(res, mock, ctx) {
  const ev = fs.readFileSync(path.join(ctx.stateDir, ".events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const fu = ev.find((e) => e.event === "followup");
  const sent = ev.find((e) => e.event === "sent" || e.event === "send-error");
  const answered = mock.log.some((r) => r.kind === "agent" && r.last_role === "user" && /Task 2 of 3 .* is still open/.test(r.last_text));
  const last = res.messages[res.messages.length - 1];
  const lastText = last.parts.filter((p) => p.type === "text").map((p) => p.text).join("");
  return [
    ["the plugin decided a follow-up inside `opencode run` and sent it (delivery prompt)", !!fu && fu.delivery === "prompt" && !!sent, JSON.stringify({ followup: fu, sent })],
    ["opencode run exited 0 after the first idle", res.turns[0].code === 0, String(res.turns[0].code)],
    ["the model never saw the follow-up (no request after the run ended)", !answered && res.after === res.atExit, `answered=${answered}, mock requests at exit ${res.atExit}, 5 s later ${res.after}`],
    ["the session's last message is the unanswered follow-up, or nothing was stored", (last.info.role === "user" && /is still open/.test(lastText)) || (last.info.role === "assistant" && last.info.finish === "stop"), `${last.info.role}/${last.info.finish || ""}: ${lastText.slice(0, 60)}`],
  ];
}

function enforceChecks(mode, res, mock, ctx) {
  const agent = mock.log.filter((r) => r.kind === "agent");
  const replies = agent.map((r) => r.reply.tool || "text");
  const st = readState(ctx, res.session);
  const lastMsg = res.messages[res.messages.length - 1];
  const unwrap = (t) => (t.length >= 2 && t.startsWith('"') && t.endsWith('"') ? t.slice(1, -1).replace(/\\"/g, '"') : t);
  const userTexts = res.messages.filter((m) => m.info.role === "user")
    .map((m) => unwrap(m.parts.filter((p) => p.type === "text" && !p.synthetic).map((p) => p.text).join("").trim())).filter(Boolean);
  const want = ["todowrite", "bash", "todowrite", "text", "bash", "todowrite", "text"];
  const c = [
    ["model calls in order", JSON.stringify(replies) === JSON.stringify(want), replies.join(", ")],
    ["no task tools, no planning or task block, todowrite offered", agent.every((r) => r.task_tools === false && r.current === null && r.todowrite_tool === true), JSON.stringify(agent.map((r) => [r.task_tools, r.current, r.todowrite_tool]))],
    ["user turns: request + one todo follow-up naming the two open items", userTexts.length === 2 && userTexts[1] === "Your todo list still has open items:\n- [in_progress] Make cache entries expire\n- [pending] Add the home page title\n\nContinue working on them. If an item is already done or no longer needed, update the todo list to say so.", JSON.stringify(userTexts.map((t) => t.slice(0, 120)))],
    ["state: todos mirrored (all completed), 1 follow-up, delivered, nothing pending", JSON.stringify(st.todos.map((t) => t.status)) === '["completed","completed","completed"]' && st.prompts === 1 && st.delivered === 1 && st.pending === null && st.tasks.length === 0, JSON.stringify({ todos: st.todos.map((t) => t.status), prompts: st.prompts, delivered: st.delivered, pending: st.pending })],
    ["session ends on an assistant answer", lastMsg.info.role === "assistant" && lastMsg.info.finish === "stop", `${lastMsg.info.role}/${lastMsg.info.finish}`],
  ];
  if (mode === "enforce") c.push(["run turns: request, todo", JSON.stringify(res.turns.map((t) => t.prompt)) === JSON.stringify(["(the request)", "todo"]), res.turns.map((t) => t.prompt).join(", ")]);
  return c;
}

// ---------- transcript + checks ----------
// the plugin's state file for the session; a stand-in when the plugin never filed or saw anything (the checks then fail)
function readState(ctx, sid) {
  const f = path.join(ctx.stateDir, String(sid) + ".json");
  return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : { missing: true, tasks: [], todos: [], boundary: null, files: null };
}
function render(messages) {
  const out = [];
  messages.forEach((m, i) => {
    const info = m.info;
    const tag = info.role === "assistant" && info.summary ? "assistant (summary)" : info.role;
    out.push(`### [${i + 1}] ${tag}${info.finish ? ` (finish: ${info.finish})` : ""}`);
    for (const p of m.parts) {
      if (p.type === "text" && p.text) out.push((p.synthetic ? "(added by opencode) " : "") + p.text.trim());
      else if (p.type === "compaction") out.push("(compaction requested)");
      else if (p.type === "tool") {
        const st = p.state || {};
        out.push(`> tool ${p.tool} ${JSON.stringify(st.input || {}).slice(0, 400)}`);
        const o = String(st.output || st.error || "").trim();
        if (o) out.push(o.split("\n").map((l) => "  | " + l).join("\n"));
      }
    }
    out.push("");
  });
  return out.join("\n");
}

function checks(mode, res, mock, ctx) {
  const agent = mock.log.filter((r) => r.kind === "agent");
  const replies = agent.map((r) => r.reply.tool ? r.reply.tool + (r.reply.args && r.reply.args.id ? `(${r.reply.args.id})` : "") : "text");
  const comps = mock.log.filter((r) => r.kind === "compaction");
  let changes = 0; for (let i = 1; i < agent.length; i++) if (agent[i].system_sha !== agent[i - 1].system_sha) changes++;
  const st = readState(ctx, res.session);
  const lastMsg = res.messages[res.messages.length - 1];
  // what was typed (opencode's own compaction request and "Continue if you have next steps" turn are left out); a
  // message sent through `opencode run "<text>"` arrives wrapped in quotes with inner quotes escaped
  const unwrap = (t) => (t.length >= 2 && t.startsWith('"') && t.endsWith('"') ? t.slice(1, -1).replace(/\\"/g, '"') : t);
  const userTexts = res.messages.filter((m) => m.info.role === "user")
    .map((m) => unwrap(m.parts.filter((p) => p.type === "text" && !p.synthetic).map((p) => p.text).join("").trim())).filter(Boolean);
  const gs = spawnSync("git", ["status", "--porcelain", "--ignored"], { cwd: ctx.ws, encoding: "utf8" }).stdout.split("\n").filter(Boolean).sort();
  const want = ["file_tasks", "bash", "task_note(1)", "finish_task(1)", "bash", "text", "text", "text", "bash", "finish_task(3)", "bash", "text"];
  const c = [
    ["model calls in order", JSON.stringify(replies) === JSON.stringify(want), replies.join(", ")],
    ["one compaction, its prompt carries the task list", comps.length === 1 && comps[0].compaction_has_tasklist === true, `${comps.length} compaction(s), task list: ${comps.map((x) => x.compaction_has_tasklist)}`],
    ["system prompt changed only at the 5 transitions (planning>1, compaction, 1>2, 2>3, 3>closed)", changes === 5, `${changes} changes over ${agent.length} agent requests`],
    ["user turns: request + 2 nudges for task 2 + move-on to task 3", userTexts.length === 4 && /^Task 2 of 3 .* is still open/.test(userTexts[1]) && /^Task 2 of 3 .* is still open/.test(userTexts[2]) && /is set aside as unfinished\.\n\nNext: task 3 of 3/.test(userTexts[3]), userTexts.map((t) => t.split("\n")[0].slice(0, 70)).join(" | ")],
    ["state: done / unfinished / done, final pass via tool result, 3 follow-ups all delivered", JSON.stringify(st.tasks.map((t) => t.status)) === '["done","unfinished","done"]' && st.final_pass === "tool" && st.prompts === 3 && st.delivered === 3 && st.pending === null, JSON.stringify({ statuses: st.tasks.map((t) => t.status), final_pass: st.final_pass, prompts: st.prompts, delivered: st.delivered, pending: st.pending })],
    ["session ends on an assistant answer (no unanswered user message)", lastMsg.info.role === "assistant" && lastMsg.info.finish === "stop", `${lastMsg.info.role}/${lastMsg.info.finish}`],
    ["workspace holds only the model's edits", JSON.stringify(gs) === JSON.stringify([" M config.txt", " M page.txt", "?? cache.txt"].sort()), gs.join(", ")],
  ];
  if (mode === "run") c.push(["run turns: request, nudge, nudge, next", JSON.stringify(res.turns.map((t) => t.prompt)) === JSON.stringify(["(the request)", "nudge (task 2)", "nudge (task 2)", "next (task 3)"]), res.turns.map((t) => t.prompt).join(", ")]);
  c.push(...textChecks(res, mock, st, userTexts));
  return c;
}

// what the model was shown never asks how a task is checked or verified; the tools take no done_when / evidence
const ASKS_CHECK = /verif|checked|how to tell|done when|done_when|evidence/i;
function textChecks(res, mock, st, userTexts) {
  const agent = mock.log.filter((r) => r.kind === "agent");
  const blocks = agent.map((r) => r.plugin_block).filter(Boolean);
  const args = agent.map((r) => r.task_args).find(Boolean) || {};
  const props = (o) => Object.keys((o && o.properties) || {});
  const fileItem = args.file_tasks && args.file_tasks.properties.tasks.items;
  const results = res.messages.flatMap((m) => m.parts).filter((p) => p.type === "tool" && ["file_tasks", "add_task", "task_note", "finish_task", "give_up_task", "list_tasks"].includes(p.tool))
    .map((p) => String((p.state && (p.state.output || p.state.error)) || ""));
  const comp = mock.log.filter((r) => r.kind === "compaction").map((r) => r.compaction_text || "");
  const shown = [...blocks, ...userTexts.slice(1), ...results, ...comp];
  const bad = shown.filter((t) => ASKS_CHECK.test(t));
  return [
    ["tools as opencode sent them: file_tasks items {title, details}, finish_task {id, summary}, add_task {title, details}",
      JSON.stringify(props(fileItem)) === '["title","details"]' && JSON.stringify(fileItem.required) === '["title","details"]' && JSON.stringify(props(args.finish_task)) === '["id","summary"]' && JSON.stringify(props(args.add_task)) === '["title","details"]',
      JSON.stringify({ file_tasks_item: props(fileItem), finish_task: props(args.finish_task), add_task: props(args.add_task) })],
    ["every agent request carried the plugin's block: planning first, then task blocks", agent.every((r) => r.plugin_block) && blocks[0].startsWith("<task_planning>") && blocks.slice(1).every((b) => b.startsWith("<task_list>")), `${blocks.length} blocks over ${agent.length} agent requests`],
    ["nothing the plugin showed asks how anything was checked (blocks, follow-ups, tool results, compaction prompt)", shown.length > 10 && bad.length === 0, `${shown.length} texts, ${bad.length} matching: ${bad.map((t) => t.slice(0, 120)).join(" | ")}`],
    ["the nudges use the plain wording", userTexts.slice(1, 3).every((t) => t.endsWith("Continue working on this task. When it is done, call finish_task; if it cannot be done, call give_up_task with the reason.")), userTexts.slice(1, 3).map((t) => t.slice(-90)).join(" | ")],
    ["state: no done_when; task 1 closed with its summary, task 3 with none; the final pass asked in the tool result", st.mode === "tasks" && st.tasks.every((t) => !("done_when" in t) && !("evidence" in t)) && (st.tasks[0] || {}).summary === "Set `limit = 10` in config.txt." && (st.tasks[2] || {}).summary === null && results.some((r) => /^Task 3 marked done\.\n\nAll tasks are closed \(2 done, 1 set aside unfinished\)\.\nAs a last step, run the project's full test suite/.test(r)),
      JSON.stringify({ mode: st.mode, summaries: st.tasks.map((t) => t.summary), keys: Object.keys(st.tasks[0] || {}) })],
  ];
}

// focus: the clean slate, request by request
function focusChecks(mode, res, mock, ctx) {
  const agent = mock.log.filter((r) => r.kind === "agent");
  const replies = agent.map((r) => r.reply.tool ? r.reply.tool + (r.reply.args && r.reply.args.id ? `(${r.reply.args.id})` : "") : "text");
  const comps = mock.log.filter((r) => r.kind === "compaction");
  const st = readState(ctx, res.session);
  const lastMsg = res.messages[res.messages.length - 1];
  const want = ["file_tasks", "read", "bash", "task_note(1)", "finish_task(1)", "bash", "text", "text", "text", "bash", "finish_task(3)", "bash", "text"];
  const idx = (pred) => agent.findIndex(pred);
  const first2 = idx((r) => r.current === "2"), first3 = idx((r) => r.current === "3"), firstClosed = idx((r) => r.current === "closed");
  const T1 = /printf 'limit|Root cause: config\.txt/;                     // task 1's conversation (its bash command, its note)
  const REQ = /There are three separate problems in this project/;       // the request's first line
  const shown = (r) => r.view.map((m) => m.text + " " + (m.calls || []).join(" ")).join("\n");
  const after1 = agent.slice(first2);
  const after2 = agent.slice(first3);
  const c2 = comps.find((x) => /covers only the current task \(task 2 of 3/.test(x.compaction_input || ""));
  const c1 = comps.find((x) => x !== c2);
  const blk = agent[first2] && agent[first2].plugin_block || "";
  const gs = spawnSync("git", ["status", "--porcelain"], { cwd: ctx.ws, encoding: "utf8" }).stdout.split("\n").filter(Boolean).sort();
  const stored = JSON.stringify(res.messages);
  let changes = 0; for (let i = 1; i < agent.length; i++) if (agent[i].system_sha !== agent[i - 1].system_sha) changes++;
  const c = [
    ["model calls in order", JSON.stringify(replies) === JSON.stringify(want), replies.join(", ")],
    ["task 1 kept the conversation it started in (the request is its first message until opencode compacts)", agent.slice(1, 4).every((r) => r.view[0].role === "user" && REQ.test(r.view[0].text)), JSON.stringify(agent.slice(1, 4).map((r) => r.view[0].text.slice(0, 60)))],
    ["task 2's first request: one message, the start of task 2 -- nothing from task 1, not even the request",
      agent[first2] && agent[first2].view.length === 1 && agent[first2].view[0].role === "user" && /^We are now on task 2 of 3: Make cache entries expire\./.test(agent[first2].view[0].text),
      JSON.stringify(agent[first2] && agent[first2].view)],
    ["no request after the first boundary shows task 1's conversation or the request as a message", after1.every((r) => !T1.test(shown(r)) && !REQ.test(shown(r))), after1.filter((r) => T1.test(shown(r)) || REQ.test(shown(r))).map((r) => r.i).join(",")],
    ["the task context for task 2: the request first, task 1 done with its handoff, the files, task 2 last",
      /^<task_context>\nWe received the request below\. It is here for reference/.test(blk) && blk.includes("<request>\nThere are three separate problems") &&
      blk.includes("1. [done] Raise the request limit in config.txt\n   Handoff: " + FOCUS_HANDOFF_1 + "\n2. [current] Make cache entries expire") &&
      blk.includes("Files changed so far (from git, compared with the start of the work):\n- modified: config.txt") &&
      blk.indexOf("<request>") < blk.indexOf("The tasks, in order:") && blk.indexOf("The tasks, in order:") < blk.indexOf("The current task is task 2 of 3: Make cache entries expire"),
      blk.slice(0, 1600)],
    ["v3.1: task 2's context maps task 1's files (config.txt read and changed in task 1)", blk.includes("\n\nFiles the earlier tasks looked at (task numbers; * = changed in that task):\n- config.txt: 1*\n\nThe current task is task 2 of 3"), blk.slice(blk.indexOf("Files changed so far"), blk.indexOf("The current task"))],
    ["v3.1: the work rules hold the test-discipline line", blk.includes("If a task cannot be done, call give_up_task with its id, the reason and a handoff.\nWhile working on a task, run only the tests for that task; the full test suite (and any build or lint step) runs once, at the end, after the last task.\nUse task_note"), blk.slice(-600)],
    ["v3.1: the handoff as opencode sent it asks for locations, not test status", /^Where things are and what you changed, focused and terse:/.test((((agent.map((r) => r.task_args).find(Boolean) || {}).finish_task || {}).properties || {}).handoff?.description || ""), JSON.stringify(((agent.map((r) => r.task_args).find(Boolean) || {}).finish_task || {}).properties)],
    ["v3.1: task 1's file map entries are in the state (read via the read tool, changed via git)", JSON.stringify(st.tasks[0] && st.tasks[0].reads) === '["config.txt"]' && JSON.stringify(st.tasks[0] && st.tasks[0].changed) === '["config.txt"]', JSON.stringify(st.tasks.map((t) => [t.reads, t.changed]))],
    ["v3.1: a file read through bash counts too (task 3's `cat page.txt`)", JSON.stringify(st.tasks[2] && st.tasks[2].reads) === '["page.txt"]', JSON.stringify(st.tasks.map((t) => t.reads))],
    ["two compactions: one inside task 1 (opencode's prompt + the task list), one inside task 2", comps.length === 2 && !!c1 && !!c2 && c1.compaction_has_tasklist === true, `${comps.length} compaction(s)`],
    ["the task-2 summarizer saw only task 2: its start and its bash call, not task 1's conversation, the request, or the task-1 summary",
      !!c2 && /We are now on task 2 of 3/.test(c2.compaction_input) && /printf 'ttl = \?/.test(c2.compaction_input) && !T1.test(c2.compaction_input) && !REQ.test(c2.compaction_input) && !/fixed config\.txt \(task 1\)/.test(c2.compaction_input),
      c2 ? c2.compaction_input.slice(0, 1500) : "(none)"],
    ["the task-2 summarizer got the plugin's own prompt (no <prior-summary>, since opencode's previous summary was task 1's)", !!c2 && /\nSummarize the conversation below so that another coding agent can continue the work\./.test(c2.compaction_input) && !/prior-summary/.test(c2.compaction_input) && /The following is the conversation history:\n\n\[User\]: We are now on task 2 of 3/.test(c2.compaction_input), c2 ? c2.compaction_input.slice(0, 200) : ""],
    ["after that compaction task 2's view is its summary and the continue message, still nothing from task 1", agent.slice(first2 + 1, first3).every((r) => /Task 2: started on the cache expiry/.test(shown(r)) && !T1.test(shown(r))), JSON.stringify(agent[first2 + 1] && agent[first2 + 1].view)],
    ["task 3's first request starts with the follow-up that set task 2 aside, and nothing before it",
      agent[first3] && agent[first3].view.length === 1 && /^"?Task 2 of 3 \(Make cache entries expire\) is set aside as unfinished\.\\?n?/.test(agent[first3].view[0].text) && !/Task 2: started/.test(shown(agent[first3])),
      JSON.stringify(agent[first3] && agent[first3].view)],
    ["the final pass starts fresh: one message, the requirements check (v3.1) and then the full test run", agent[firstClosed] && agent[firstClosed].view.length === 1 && /^All tasks are closed \(2 done, 1 set aside unfinished\)\.\nAs a last step, re-read the original request \(it is in the task context\) and check each requirement and example it states against the changes made, especially the conditions that tell cases apart \(for example a case that should still behave as it does now\)\. Fix any gap you find\. Then run the project's full test suite/.test(agent[firstClosed].view[0].text) && /The tasks, all now closed:/.test(agent[firstClosed].plugin_block || ""), JSON.stringify(agent[firstClosed] && agent[firstClosed].view)],
    ["system prompt changed only at transitions (planning>1, compaction with a new note, 1>2, 2>3, 3>closed)", changes === 5, `${changes} changes over ${agent.length} agent requests`],
    ["state: done / unfinished / done, handoffs kept, 3 boundaries, files from git", JSON.stringify(st.tasks.map((t) => t.status)) === '["done","unfinished","done"]' && (st.tasks[0] || {}).handoff === FOCUS_HANDOFF_1 && (st.tasks[2] || {}).handoff === "none" && (st.boundary || {}).n === 3 && JSON.stringify(st.files) === JSON.stringify([{ s: "M", p: "config.txt" }, { s: "M", p: "page.txt" }, { s: "?", p: "cache.txt" }]) && st.request && REQ.test(st.request), JSON.stringify({ statuses: st.tasks.map((t) => t.status), handoffs: st.tasks.map((t) => t.handoff), boundary: st.boundary && st.boundary.n, files: st.files })],
    ["the stored session still holds everything (task 1's bash and note, the request)", T1.test(stored) && REQ.test(stored), ""],
    ["session ends on an assistant answer", lastMsg.info.role === "assistant" && lastMsg.info.finish === "stop", `${lastMsg.info.role}/${lastMsg.info.finish}`],
    ["workspace holds only the model's edits", JSON.stringify(gs) === JSON.stringify([" M config.txt", " M page.txt", "?? cache.txt"].sort()), gs.join(", ")],
  ];
  if (mode === "focus") c.push(["run turns: request, nudge, nudge, next", JSON.stringify(res.turns.map((t) => t.prompt)) === JSON.stringify(["(the request)", "nudge (task 2)", "nudge (task 2)", "next (task 3)"]), res.turns.map((t) => t.prompt).join(", ")]);
  const texts = [...agent.map((r) => r.plugin_block || ""), ...agent.flatMap((r) => r.view.filter((m) => m.role === "user").map((m) => m.text)).filter((t) => !REQ.test(t)), ...comps.map((x) => x.compaction_text || "")];
  const bad = texts.filter((t) => /verif|checked|how to tell|done when|done_when|evidence/i.test(t));
  c.push(["nothing shown asks how anything was checked", bad.length === 0, bad.map((t) => t.slice(0, 120)).join(" | ")]);
  return c;
}

// focus-edge: opencode compacts right at a boundary (the step that closed task 1 reported a nearly full window, so the
// compaction starts before task 2's first request). Its summarizer is shown only task 2's start, and the view of task 2
// leaves that compaction out: task 2 starts as it would have without it.
function focusEdgeChecks(res, mock, ctx) {
  const agent = mock.log.filter((r) => r.kind === "agent");
  const replies = agent.map((r) => r.reply.tool ? r.reply.tool + (r.reply.args && r.reply.args.id ? `(${r.reply.args.id})` : "") : "text");
  const comps = mock.log.filter((r) => r.kind === "compaction");
  const want = ["file_tasks", "read", "bash", "task_note(1)", "finish_task(1)", "bash", "text", "text", "text", "bash", "finish_task(3)", "bash", "text"];
  const first2 = agent.findIndex((r) => r.current === "2");
  const shown = (r) => r.view.map((m) => m.text + " " + (m.calls || []).join(" ")).join("\n");
  const conv = comps[0] && (comps[0].compaction_input.match(/<conversation>\n([\s\S]*?)\n<\/conversation>/) || [])[1];
  const evs = fs.readFileSync(path.join(ctx.stateDir, ".events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const stored = JSON.stringify(res.messages);
  return [
    ["model calls in order", JSON.stringify(replies) === JSON.stringify(want), replies.join(", ")],
    ["one compaction, between finish_task(1) and task 2's first request", comps.length === 1 && comps[0].i > agent[first2 - 1].i && comps[0].i < agent[first2].i, comps.map((x) => x.i).join(",")],
    ["its summarizer was shown only the start of task 2", typeof conv === "string" && /^\[User\]: We are now on task 2 of 3: Make cache entries expire\./.test(conv) && conv.split("\n\n").length === 1, JSON.stringify(conv)],
    ["the plugin noted it as hollow, once", evs.filter((e) => e.event === "hollow-compaction").length === 1, JSON.stringify(evs.filter((e) => e.event === "hollow-compaction"))],
    ["task 2's first request is just its start: no compaction request, summary or 'stop and ask' message", agent[first2].view.length === 1 && /^We are now on task 2 of 3/.test(agent[first2].view[0].text) && !/What did we do so far/.test(agent[first2].view[0].text), JSON.stringify(agent[first2].view)],
    ["no later request in task 2 shows that summary or opencode's continue message", agent.filter((r) => r.current === "2").every((r) => !/Task 2: started on the cache expiry|Continue if you have next steps/.test(shown(r))), ""],
    ["the stored session still holds the compaction and opencode's continue message", /Continue if you have next steps/.test(stored) && /"summary":true/.test(stored), ""],
  ];
}

// ---------- v4 checks ----------
const ANCHOR_ASK = 'Additional requirement for this summary, which takes precedence over the template above: start the summary with a section "## Task checklist", placed before ';
const unwrapQ = (t) => (t.length >= 2 && t.startsWith('"') && t.endsWith('"') ? t.slice(1, -1).replace(/\\"/g, '"') : t);
function v4Checks(res, mock, ctx) {
  const agent = mock.log.filter((r) => r.kind === "agent");
  const replies = agent.map((r) => r.reply.tool || "text");
  const comps = mock.log.filter((r) => r.kind === "compaction");
  const st = readState(ctx, res.session);
  const evs = fs.readFileSync(path.join(ctx.stateDir, ".events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const want = ["todowrite", "bash", "todowrite", "text", "bash", "todowrite", "text", "text", "bash", "text"];
  const afterSummary = agent.findIndex((r) => r.view.some((m) => m.role === "assistant" && /Raise the request limit in config\.txt to 10/.test(m.text)));
  const v = afterSummary >= 0 ? agent[afterSummary].view : [];
  const ask = comps[0] && comps[0].anchor_ask;
  const fus = evs.filter((e) => e.event === "followup");
  const second = agent.filter((r) => r.i >= (ctx.marks || {})["(second request)"]);
  const unwrap = (t) => unwrapQ(t.trim());
  const userTexts = res.messages.filter((m) => m.info.role === "user").map((m) => unwrap(m.parts.filter((p) => p.type === "text" && !p.synthetic).map((p) => p.text).join(""))).filter(Boolean);
  const STEPS_ASK = "For work with several steps, keep a short step list in the todo list (todowrite) and update it as you go.";
  const stepsText = "Your todo list still has open items:\n- [in_progress] Add the comment line above it\n- [pending] Check config.txt\n\nContinue working on them. If an item is already done or no longer needed, update the todo list to say so.";
  return [
    ["model calls in order", JSON.stringify(replies) === JSON.stringify(want), replies.join(", ")],
    ["nothing was filed: the request is task 1 (implicit, its text the user's words verbatim)", (st.tasks[0] || {}).implicit === true && (st.tasks[0] || {}).details === V4_REQUEST && !agent.some((r) => r.reply.tool === "file_tasks"), JSON.stringify(st.tasks.map((t) => [t.id, t.implicit, t.status, t.details.slice(0, 60)]))],
    ["every agent request: ONE system message, carrying the planning block with the step-list line", agent.every((r) => r.system_parts === 1 && (r.plugin_block || "").startsWith("<task_planning>") && r.plugin_block.includes(STEPS_ASK)), JSON.stringify(agent.map((r) => [r.system_parts, (r.plugin_block || "").slice(0, 20)]))],
    ["one compaction; the summarizer's prompt ends with the checklist ask: the request verbatim and the step list", comps.length === 1 && !!ask && ask.startsWith(ANCHOR_ASK + '"## Objective"') && ask.includes(`<original-request>\n${V4_REQUEST}\n</original-request>`) && ask.includes("<todo-list>\n- [pending] Set limit = 10 in config.txt\n- [pending] Add the comment line above it\n- [pending] Check config.txt\n</todo-list>"), String(ask).slice(0, 1600)],
    ["after the summary: the request word for word, then opencode's question", v.length >= 3 && v[0].role === "user" && v[0].text.startsWith(`My original request, repeated word for word from the start of this conversation:\n\n${V4_REQUEST}\n\n`) && /What did we do so far\?$/.test(v[0].text), JSON.stringify(v[0])],
    ["the summary (it starts with the checklist), then the step list it saw and the todo-list line", v.length >= 3 && v[1].role === "assistant" && v[1].text.startsWith("## Task checklist") && v[1].text.includes("Todo list when this summary was written:\n- [pending] Set limit = 10 in config.txt\n- [pending] Add the comment line above it\n- [pending] Check config.txt") && v[1].text.endsWith("Next: use the todowrite tool to make the todo list match the task checklist above, one item per line, each with its current status (completed, in_progress or pending). Then continue with the items that are not completed, keep the todo list up to date as you go, and check it before you finish."), JSON.stringify(v[1])],
    ["opencode's 'Continue if you have next steps, or stop and ask' turn reads 'Continue with the task.'", v.length >= 3 && v[2].role === "user" && v[2].text === "Continue with the task." && !agent.some((r) => r.view.some((m) => /stop and ask for clarification/.test(m.text))), JSON.stringify(v[2])],
    ["ONE step follow-up, listing the two open steps; delivered, not a task", fus.length === 1 && fus[0].kind === "steps" && userTexts.includes(stepsText) && st.delivered === 1 && st.prompts === 1, JSON.stringify({ fus, prompts: st.prompts, delivered: st.delivered })],
    ["the continue text changed nothing (no task, no follow-up)", evs.some((e) => e.event === "continued" && e.why === "continue text") && st.tasks.length === 2, JSON.stringify(evs.filter((e) => e.event === "continued"))],
    ["the second message is task 2 (task 1 closed by it), in the same conversation (the earlier work is still in view)", JSON.stringify(st.tasks.map((t) => [t.id, t.status, t.closed_by])) === '[[1,"done","next-request"],[2,"open",null]]' && st.tasks[1].details === V4_SECOND && second.length > 0 && second[0].view.some((m) => /Done: config\.txt has the comment line/.test(m.text)) && second[0].view.some((m) => m.text.includes(V4_SECOND)), JSON.stringify(second[0] && second[0].view.map((m) => m.text.slice(0, 60)))],
    ["task 1 kept its step list (all completed at the end)", JSON.stringify((st.tasks[0].steps || []).map((x) => x.status)) === '["completed","completed","completed"]' && st.tasks[1].steps === null, JSON.stringify(st.tasks.map((t) => t.steps))],
    ["events: the anchor was asked and shown once, for task 1", evs.filter((e) => e.event === "anchor-asked" && e.task === 1).length === 1 && evs.filter((e) => e.event === "anchor-shown" && e.task === 1 && e.reinsert === true && e.checklist === true && e.todos === 3).length >= 1, JSON.stringify(evs.filter((e) => /^anchor/.test(e.event)))],
    ["run turns: request, steps, continue text, second request", JSON.stringify(res.turns.map((t) => t.prompt)) === JSON.stringify(["(the request)", "steps (task 1)", "(continue text)", "(second request)"]), res.turns.map((t) => t.prompt).join(", ")],
    ["workspace holds only the model's edits", JSON.stringify(spawnSync("git", ["status", "--porcelain"], { cwd: ctx.ws, encoding: "utf8" }).stdout.split("\n").filter(Boolean).sort()) === JSON.stringify([" M config.txt", " M page.txt"]), ""],
  ];
}

function v4MultiChecks(res, mock, ctx) {
  const agent = mock.log.filter((r) => r.kind === "agent");
  const replies = agent.map((r) => r.reply.tool ? r.reply.tool + (r.reply.args && r.reply.args.id ? `(${r.reply.args.id})` : "") : "text");
  const comps = mock.log.filter((r) => r.kind === "compaction");
  const st = readState(ctx, res.session);
  const evs = fs.readFileSync(path.join(ctx.stateDir, ".events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const want = ["file_tasks", "todowrite", "read", "bash", "task_note(1)", "finish_task(1)", "bash", "text", "text", "text", "bash", "finish_task(3)", "bash", "text"];
  const c2 = comps.find((x) => /covers only the current task \(task 2 of 3/.test(x.compaction_input || ""));
  const c1 = comps.find((x) => x !== c2);
  const first2 = agent.findIndex((r) => r.current === "2");
  const after1 = agent.find((r) => r.current === "1" && r.view.some((m) => m.role === "assistant" && /We filed three tasks and fixed config\.txt/.test(m.text)));
  const after2 = agent.find((r) => r.current === "2" && r.view.some((m) => m.role === "assistant" && /Task 2: started on the cache expiry/.test(m.text)));
  const sumOf = (r) => (r ? r.view.find((m) => m.role === "assistant" && /## Summary/.test(m.text)) : null) || { text: "" };
  const T1 = /printf 'limit|Root cause: config\.txt|Read config\.txt/;
  const TODO_ASK = "Next: use the todowrite tool to make the todo list match the task checklist above, one item per line";
  return [
    ["model calls in order", JSON.stringify(replies) === JSON.stringify(want), replies.join(", ")],
    ["every agent request: ONE system message; the task context asks each filed task for its own step list", agent.every((r) => r.system_parts === 1) && agent.filter((r) => /^<task_context>/.test(r.plugin_block || "") && /^\d+$/.test(r.current || "")).length === 11 && agent.filter((r) => /^<task_context>/.test(r.plugin_block || "") && /^\d+$/.test(r.current || "")).every((r) => r.plugin_block.includes("For a task with several steps, start a short step list for it in the todo list (todowrite), replacing any earlier items, and update it as you go.")), ""],
    ["the file_tasks text as opencode sent it: the request's own words", (((agent.map((r) => r.task_args).find(Boolean) || {}).file_tasks || {}).properties || {}).tasks?.items?.properties?.details?.description === "The request's own words about this problem.", ""],
    ["two compactions: in task 1 (opencode's template + the task list + the checklist ask for task 1 with its step list)", comps.length === 2 && !!c1 && !!c1.anchor_ask && c1.compaction_has_tasklist === true && c1.anchor_ask.startsWith(ANCHOR_ASK + '"## Objective"') && c1.anchor_ask.includes(`<current-task>\nTask 1 of 3: ${TASKS[0].title}\n\n${TASKS[0].details}\n</current-task>`) && c1.anchor_ask.includes("<todo-list>\n- [in_progress] Read config.txt\n- [pending] Set limit = 10\n</todo-list>"), c1 ? String(c1.anchor_ask).slice(0, 1400) : "(none)"],
    ["in task 2 (the plugin's own prompt): the checklist ask for task 2 only, no step list (task 1's items are not task 2's)", !!c2 && !!c2.anchor_ask && c2.anchor_ask.startsWith(ANCHOR_ASK + '"## Goal"') && c2.anchor_ask.includes(`<current-task>\nTask 2 of 3: ${TASKS[1].title}\n\n${TASKS[1].details}\n</current-task>`) && !c2.anchor_ask.includes("<todo-list>") && !T1.test(c2.compaction_input), c2 ? String(c2.anchor_ask).slice(0, 1400) : "(none)"],
    ["after the task-1 summary: the step list it saw and the todo-list line; the task text is in the task context", !!after1 && sumOf(after1).text.includes("Todo list when this summary was written:\n- [in_progress] Read config.txt\n- [pending] Set limit = 10") && sumOf(after1).text.includes(TODO_ASK) && after1.plugin_block.includes(`The current task is task 1 of 3: ${TASKS[0].title}\n\n${TASKS[0].details}`) && after1.view.some((m) => m.role === "user" && m.text === "Continue with the task."), after1 ? JSON.stringify(after1.view.map((m) => m.text.slice(-300))) : "(none)"],
    ["after the task-2 summary: the todo-list line, no step list, still nothing from task 1", !!after2 && sumOf(after2).text.includes(TODO_ASK) && !sumOf(after2).text.includes("Todo list when this summary was written") && !after2.view.some((m) => T1.test(m.text)) && after2.view.some((m) => m.role === "user" && m.text === "Continue with the task."), after2 ? JSON.stringify(after2.view.map((m) => m.text.slice(0, 200))) : "(none)"],
    ["task 2's first request is its start only (the clean slate is v3's)", first2 >= 0 && agent[first2].view.length === 1 && /^We are now on task 2 of 3/.test(agent[first2].view[0].text), JSON.stringify(agent[first2] && agent[first2].view)],
    ["state: done / unfinished / done; task 1 kept its step list, task 2 never had one; filed (no implicit task left)", JSON.stringify(st.tasks.map((t) => t.status)) === '["done","unfinished","done"]' && JSON.stringify((st.tasks[0].steps || []).map((x) => x.content)) === JSON.stringify(V4_TASK1_STEPS) && st.tasks[1].steps === null && st.tasks.every((t) => !t.implicit) && st.request === REQUEST, JSON.stringify(st.tasks.map((t) => [t.status, t.steps, t.implicit]))],
    ["events: the anchor asked for task 1 and task 2, shown after each summary", JSON.stringify(evs.filter((e) => e.event === "anchor-asked").map((e) => [e.task, e.todos])) === "[[1,2],[2,0]]" && new Set(evs.filter((e) => e.event === "anchor-shown").map((e) => e.summary)).size === 2, JSON.stringify(evs.filter((e) => /^anchor/.test(e.event)))],
    ["run turns: request, nudge, nudge, next", JSON.stringify(res.turns.map((t) => t.prompt)) === JSON.stringify(["(the request)", "nudge (task 2)", "nudge (task 2)", "next (task 3)"]), res.turns.map((t) => t.prompt).join(", ")],
  ];
}

// ---------- v4.2 checks ----------
const PRE = "<task_planning>\nIf the user's request contains more than one separate problem (for example several bugs, or several changes that can each be made on their own), call start_task_list before you start working. Otherwise just do the work.\n</task_planning>";
const START_DESC = "Start a task list for a request that contains more than one separate problem. Call it before you start working; it returns how to file the tasks.";
const LEAN = { file_tasks: "File the tasks for a task list started with start_task_list. Returns the first task.", add_task: "Add one more task to the task list.",
  task_note: "Record a note for a task.", finish_task: "Mark a task done.", give_up_task: "Mark a task as one that cannot be done, with the reason.", list_tasks: "Show the task list." };
const NOTE_FULL = "Record a progress note for a task while working: a finding, what you changed, what is left. Notes are kept with the task list outside the conversation, so they are still there if the conversation is summarized. A note can go on any task, including a later one: something learned now that a later task will need; it shows when that task starts. A note does not finish a task: when a task is finished, call finish_task, and put the completion summary in its handoff.";
const OPEN_LINE = "This task is still open. When it is finished, call finish_task; its handoff is where the completion summary goes.";
const PROGRESS = "Progress notes (written while working; the status above is what counts):";
const driverDescs = (r) => Object.fromEntries(Object.entries(r.tool_descs || {}).filter(([k]) => k in LEAN || k === "start_task_list").sort());
const leanDescs = JSON.stringify(Object.fromEntries(Object.entries({ ...LEAN, start_task_list: START_DESC }).sort()));
const evsOf = (ctx) => fs.readFileSync(path.join(ctx.stateDir, ".events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));

function v42Checks(res, mock, ctx) {
  const agent = mock.log.filter((r) => r.kind === "agent");
  const replies = agent.map((r) => r.reply.tool || "text");
  const comps = mock.log.filter((r) => r.kind === "compaction");
  const st = readState(ctx, res.session);
  const evs = evsOf(ctx);
  const afterSummary = agent.findIndex((r) => r.view.some((m) => m.role === "assistant" && /Raise the request limit in config\.txt to 10/.test(m.text)));
  const v = afterSummary >= 0 ? agent[afterSummary].view : [];
  const ask = comps[0] && comps[0].anchor_ask;
  return [
    ["model calls in order (no todo list, no task tools)", JSON.stringify(replies) === JSON.stringify(["bash", "bash", "text", "text"]), replies.join(", ")],
    ["every agent request: ONE system message whose driver part is the one line, nothing else", agent.length >= 4 && agent.every((r) => r.system_parts === 1 && r.plugin_block === PRE), JSON.stringify(agent.map((r) => [r.system_parts, r.plugin_block]))],
    ["every agent request: the task tools' one-line descriptions (tool.definition), start_task_list's own", agent.every((r) => JSON.stringify(driverDescs(r)) === leanDescs), JSON.stringify(agent.map(driverDescs)[0])],
    ["one compaction; the summarizer's checklist ask: the request verbatim, no todo list", comps.length === 1 && !!ask && ask.startsWith(ANCHOR_ASK + '"## Objective"') && ask.includes(`<original-request>\n${V4_REQUEST}\n</original-request>`) && !ask.includes("<todo-list>"), String(ask).slice(0, 1200)],
    ["after the summary: the request word for word, the summary with nothing added, 'Continue with the task.'", v.length >= 3 && v[0].text.startsWith(`My original request, repeated word for word from the start of this conversation:\n\n${V4_REQUEST}\n\n`) && v[1].role === "assistant" && v[1].text.startsWith("## Task checklist") && !/todowrite|Todo list when/.test(v[1].text) && v[2].text === "Continue with the task.", JSON.stringify(v.slice(0, 3))],
    ["no follow-up was decided or sent", !evs.some((e) => e.event === "followup") && st.prompts === 0, JSON.stringify(evs.filter((e) => e.event === "followup"))],
    ["nothing filed or started: task 1 is the request, open", st.tasks.length === 1 && st.tasks[0].implicit === true && st.tasks[0].details === V4_REQUEST && st.started === null, JSON.stringify(st.tasks.map((t) => [t.id, t.implicit, t.status]))],
    ["the continue text continued the task", evs.some((e) => e.event === "continued" && e.why === "continue text"), ""],
    ["run turns: request, continue text", JSON.stringify(res.turns.map((t) => t.prompt)) === JSON.stringify(["(the request)", "(continue text)"]), res.turns.map((t) => t.prompt).join(", ")],
    ["workspace holds only the model's edits", JSON.stringify(spawnSync("git", ["status", "--porcelain"], { cwd: ctx.ws, encoding: "utf8" }).stdout.split("\n").filter(Boolean).sort()) === JSON.stringify([" M config.txt"]), ""],
  ];
}

function v42MultiChecks(res, mock, ctx) {
  const agent = mock.log.filter((r) => r.kind === "agent");
  const calls = agent.map((r) => r.reply.tool ? r.reply.tool + (r.reply.args && r.reply.args.id ? `(${r.reply.args.id})` : "") : "text");
  const st = readState(ctx, res.session);
  const evs = evsOf(ctx);
  const iStart = agent.findIndex((r) => r.reply.tool === "start_task_list");
  const before = agent.slice(0, iStart + 1), after = agent.slice(iStart + 1);
  const args = new Set(agent.map((r) => JSON.stringify(r.task_args)));
  const t1after = agent.filter((r) => r.current === "1" && r.view.some((m) => m.role === "assistant" && /^## /.test(m.text)));
  const later = `Status: open.\n${PROGRESS}\n- ${V42_LATER_NOTE}`;
  const t3 = agent.filter((r) => r.current === "3");
  const tool = (r, f) => r.view.some((m) => m.role === "tool" && f(m.text));
  const notes = res.messages.flatMap((m) => m.parts || []).filter((p) => p.type === "tool" && p.tool === "task_note").map((p) => String((p.state && p.state.output) || ""));
  return [
    ["model calls in order: start_task_list, file_tasks, then the filed flow", JSON.stringify(calls) === JSON.stringify(["start_task_list", "file_tasks", "read", "bash", "task_note(3)", "task_note(1)", "finish_task(1)", "bash", "text", "text", "text", "bash", "finish_task(3)", "bash", "text"]), calls.join(", ")],
    ["before start_task_list: the one-line block and the one-line tool texts", iStart === 0 && before.every((r) => r.plugin_block === PRE && JSON.stringify(driverDescs(r)) === leanDescs), JSON.stringify(before.map((r) => [r.plugin_block, driverDescs(r)]))],
    ["after it: the full tool texts in every request, across the later `opencode run` processes too", after.length >= 10 && after.every((r) => (r.tool_descs || {}).task_note === NOTE_FULL && /^Split the user's request/.test((r.tool_descs || {}).file_tasks || "")) && res.turns.length >= 3, JSON.stringify(after.map((r) => (r.tool_descs || {}).task_note === NOTE_FULL))],
    ["the request after start_task_list: its result was the planning instructions, the block the planning block", !!after[0] && /^<task_planning>\nCall file_tasks now, with one task per separate problem in the request\./.test(after[0].plugin_block || "") && tool(after[0], (t) => t.startsWith("Task list started.\nCall file_tasks now")), after[0] ? after[0].plugin_block : ""],
    ["the tool parameters never changed (only descriptions)", args.size === 1, [...args].map((a) => a.slice(0, 80)).join(" | ")],
    ["each note's result (the stored session) ends with the task's status: still open", JSON.stringify(notes.map((o) => [o.slice(0, 18), o.endsWith(OPEN_LINE)])) === '[["Noted for task 3 (",true],["Noted for task 1 (",true]]' && agent.some((r) => tool(r, (t) => t.startsWith("Noted for task 3 (") && t.endsWith(OPEN_LINE))), JSON.stringify(notes)],
    ["after task 1's compaction: its 'done' note shows as a progress note under 'Status: open.'", t1after.length >= 1 && t1after.every((r) => (r.plugin_block || "").includes(`Status: open.\n${PROGRESS}\n- ${V42_DONE_NOTE}`)), t1after.map((r) => (r.plugin_block || "").slice(-700)).join(" | ")],
    ["the note on task 3 shows in task 3's context, labelled, and in no earlier task's", t3.length >= 2 && t3.every((r) => (r.plugin_block || "").includes(later)) && agent.filter((r) => r.current !== "3" && r.current !== "closed").every((r) => !(r.plugin_block || "").includes(V42_LATER_NOTE)), JSON.stringify(t3.map((r) => (r.plugin_block || "").includes(later)))],
    ["one system message per request", agent.every((r) => r.system_parts === 1), ""],
    ["state: started by start_task_list; done / unfinished / done; task 3 kept the note", !!st.started && st.started.via === "start_task_list" && JSON.stringify(st.tasks.map((t) => t.status)) === '["done","unfinished","done"]' && st.tasks[2].notes.some((n) => n.text === V42_LATER_NOTE), JSON.stringify({ started: st.started, s: st.tasks.map((t) => t.status) })],
    ["events: started once; no lean-tools ambiguity", evs.filter((e) => e.event === "started").length === 1 && !evs.some((e) => e.event === "lean-tools-ambiguous"), ""],
  ];
}

// ---------- v4.2.1 checks ----------
const PRE_421 = "<task_planning>\nIf the request contains several separate tasks that can each be done on its own (for example several bugs to fix, features to build or questions to research), call start_task_list before you start on them. Otherwise just do the work or answer the request.\n</task_planning>";
const START_421 = "<task_planning>\nCall file_tasks now, before any other tool, with one task for each separate task in the request.\n";
const lastTool = (r) => { const v = r.view || []; const m = v[v.length - 1]; return m && m.role === "tool" ? m.text : null; };
const toolParts = (res, name) => res.messages.flatMap((m) => m.parts || []).filter((p) => p.type === "tool" && p.tool === name);
function v421Checks(res, mock, ctx) {
  const agent = mock.log.filter((r) => r.kind === "agent");
  const calls = agent.map((r) => r.reply.tool ? r.reply.tool + (r.reply.args && r.reply.args.id ? `(${r.reply.args.id})` : "") : "text");
  const st = readState(ctx, res.session);
  const evs = evsOf(ctx);
  const reads = toolParts(res, "read");
  const after = agent.slice(1);
  const ownTexts = (r) => JSON.stringify(driverDescs(r)) + (r.plugin_block || "").replace(/<request>[\s\S]*?<\/request>/, "");
  return [
    ["model calls: start_task_list, a read before filing, file_tasks, then the focus flow", JSON.stringify(calls.slice(0, 4)) === JSON.stringify(["start_task_list", "read", "file_tasks", "read"]) && calls.includes("finish_task(3)"), calls.join(", ")],
    ["the first request: the task-wording line", !!agent[0] && agent[0].plugin_block === PRE_421, agent[0] ? agent[0].plugin_block : ""],
    ["after start_task_list: its instructions (task wording, no planner-notes line) as result and block", !!agent[1] && (agent[1].plugin_block || "").startsWith(START_421) && String(lastTool(agent[1]) || "").startsWith("Task list started.\nCall file_tasks now, before any other tool") && !/carry notes on what you saw/.test(agent[1].plugin_block || ""), agent[1] ? agent[1].plugin_block : ""],
    ["the refused read: the model's next request carries the refusal as that call's result", !!agent[2] && String(lastTool(agent[2]) || "").includes(V421_BLOCKED) && agent[2].reply.tool === "file_tasks", agent[2] ? String(lastTool(agent[2])) : ""],
    ["the stored session: that read part is an error with the refusal text; the later read ran", reads.length >= 2 && reads[0].state.status === "error" && String(reads[0].state.error || "").includes(V421_BLOCKED) && reads[1].state.status === "completed", JSON.stringify(reads.map((p) => [p.state.status, String(p.state.error || p.state.output || "").slice(0, 120)]))],
    ["events: one refusal (read, n 1), no plugin error, no auto-filing", JSON.stringify(evs.filter((e) => e.event === "blocked").map((e) => [e.tool, e.n])) === '[["read",1]]' && !evs.some((e) => e.event === "error" || e.event === "auto-filed" || e.event === "idle-skipped"), JSON.stringify(evs.filter((e) => /blocked|error|auto|skipped/.test(e.event)))],
    ["state: started by start_task_list; one refusal; done / unfinished / done (the follow-ups still ran)", !!st.started && st.started.via === "start_task_list" && st.file_first && st.file_first.blocked === 1 && JSON.stringify(st.tasks.map((t) => t.status)) === '["done","unfinished","done"]' && res.turns.length >= 3, JSON.stringify({ started: st.started, ff: st.file_first, s: st.tasks.map((t) => t.status), turns: res.turns.length })],
    ["no driver text says 'problem' (tool texts after the start, every block but the request itself)", after.every((r) => !/problem/i.test(ownTexts(r))), JSON.stringify(after.map((r) => /problem/i.test(ownTexts(r))))],
    ["one system message per request", agent.every((r) => r.system_parts === 1), ""],
  ];
}
const START_DESC_421 = "Start a task list for a request that contains more than one separate task. Call it before you start working; it returns how to file the tasks.";
const leanDescs421 = JSON.stringify(Object.fromEntries(Object.entries({ ...LEAN, start_task_list: START_DESC_421 }).sort()));
const V421_NO_LIST = "No task list for this request: just do the work or answer the request.";
function v421DeadlockChecks(res, mock, ctx) {
  const agent = mock.log.filter((r) => r.kind === "agent");
  const calls = agent.map((r) => r.reply.tool || "text");
  const st = readState(ctx, res.session);
  const evs = evsOf(ctx);
  const bashes = toolParts(res, "bash");
  const cfg = fs.readFileSync(path.join(ctx.ws, "config.txt"), "utf8");
  const normal = agent.slice(4);
  return [
    ["model calls: start_task_list, the same bash four times, start_task_list again, text", JSON.stringify(calls) === JSON.stringify(["start_task_list", "bash", "bash", "bash", "bash", "start_task_list", "text"]), calls.join(", ")],
    ["calls 1-3 refused (the model read how to file twice, then that the list is gone), the fourth ran", [2, 3].every((i) => agent[i] && String(lastTool(agent[i]) || "") === V421_BLOCKED) && !!agent[4] && lastTool(agent[4]) === V421_CANCELLED && !!agent[5] && /limit = 10/.test(String(lastTool(agent[5]) || "")) && cfg === "limit = 10\n", JSON.stringify(agent.slice(2, 6).map((r) => String(lastTool(r)).slice(0, 80))) + " config.txt=" + JSON.stringify(cfg)],
    ["the stored session: three error parts, then a completed one", JSON.stringify(bashes.map((p) => p.state.status)) === '["error","error","error","completed"]', JSON.stringify(bashes.map((p) => p.state.status))],
    ["after the third refusal: the normal prompt (no driver block) and the one-line tool texts, in every request", normal.length === 3 && normal.every((r) => r.plugin_block == null && JSON.stringify(driverDescs(r)) === leanDescs421), JSON.stringify(normal.map((r) => [r.plugin_block, JSON.stringify(driverDescs(r)) === leanDescs421]))],
    ["start_task_list again: declined, the gate not re-armed", !!agent[6] && lastTool(agent[6]) === V421_NO_LIST && st.started === null, agent[6] ? String(lastTool(agent[6])) : ""],
    ["events: blocked n 1..3, list-cancelled once (3), start-declined once; no filing, no plugin error", JSON.stringify(evs.filter((e) => e.event === "blocked").map((e) => e.n)) === "[1,2,3]" && JSON.stringify(evs.filter((e) => e.event === "list-cancelled").map((e) => [e.blocked, e.task])) === "[[3,1]]" && evs.filter((e) => e.event === "start-declined").length === 1 && !evs.some((e) => /^(error|idle-skipped|filed|added|auto-filed)$/.test(e.event)), JSON.stringify(evs.filter((e) => /blocked|cancel|declined|filed|error|skipped/.test(e.event)))],
    ["state: nothing filed (the request is the implicit task 1), not started, cancelled after 3", st.tasks.length === 1 && st.tasks[0].implicit === true && st.tasks[0].details === REQUEST && st.started === null && !!st.file_first && !!st.file_first.cancelled && st.file_first.cancelled.blocked === 3, JSON.stringify({ t: st.tasks.map((t) => [t.status, t.implicit]), started: st.started, ff: st.file_first })],
    ["no doom-loop stop: the session went on past the repeated identical call", calls.length === 7 && res.turns[0].code === 0, JSON.stringify(res.turns)],
    ["one system message per request", agent.every((r) => r.system_parts === 1), ""],
  ];
}

// ---------- v4.3-1 (0.4.3-1) checks ----------
const V431_GATE = "Before you start working, call one of these two tools: if the user's request is multiple discrete tasks that can be split up and worked on sequentially, call start_multi_task(); otherwise, if it is one task (even if it may have many sub-tasks as you work towards completion), call start_single_task().";
const V431_BLOCK_A = `<task_planning>\n${V431_GATE}\n</task_planning>`;
const V432_ONE_TASK = "Several symptoms of one bug, the steps of one change, and investigating then fixing one problem are each one task.";
const V432_BLOCK = `<task_planning>\n${V431_GATE} ${V432_ONE_TASK}\n</task_planning>`;
function v431Checks(mode0, res, mock, ctx) {
  const mode = asV431(mode0), B = isV432(mode0);       // v4.3-2: the same checks, the gate in wording B
  const V431_BLOCK = B ? V432_BLOCK : V431_BLOCK_A;
  const agent = mock.log.filter((r) => r.kind === "agent");
  const calls = agent.map((r) => r.reply.tool ? r.reply.tool + (r.reply.args && r.reply.args.id ? `(${r.reply.args.id})` : "") : "text");
  const st = readState(ctx, res.session);
  const evs = evsOf(ctx);
  const ch = (st.choices || [])[0] || {};
  const choiceEvs = evs.filter((e) => e.event === "choice").map((e) => [e.choice, e.via, e.calls_before, e.refused]);
  const startDescs = (r) => r.tool_descs ? [r.tool_descs.start_multi_task, r.tool_descs.start_single_task, "start_task_list" in r.tool_descs] : null;
  const c = [
    [`the first request: the forced choice (wording ${B ? "B: the gate line + the one-task sentence" : "A"}, verbatim) as the only block`, !!agent[0] && agent[0].plugin_block === V431_BLOCK, agent[0] ? String(agent[0].plugin_block) : ""],
    ["the two start tools reached the model (their texts verbatim), start_task_list did not", !!agent[0] && JSON.stringify(startDescs(agent[0])) === JSON.stringify(["Call this before you start working when the user's request is multiple discrete tasks that can be split up and worked on sequentially.", "Call this before you start working when the user's request is one task (even if it may have many sub-tasks as you work towards completion).", false]), JSON.stringify(agent[0] && startDescs(agent[0]))],
    ["loaded with choice-gate; no plugin error", (evs.find((e) => e.event === "loaded").features || []).includes("choice-gate") && !evs.some((e) => e.event === "error"), JSON.stringify(evs.filter((e) => /loaded|error/.test(e.event)).map((e) => e.features || e.error))],
    ["one system message per request", agent.every((r) => r.system_parts === 1), ""],
  ];
  const after = (i) => agent.slice(i);
  const firstAfterChoice = agent.findIndex((r) => r.reply.tool === "start_single_task") + 1;
  const todoEvs = evs.filter((e) => /^todo-/.test(e.event)).map((e) => [e.event, e.outcome || e.tool, e.refused ?? e.n]);
  if (mode === "v4.3-1-single") c.push(
    ["model calls: start_single_task, todowrite, bash, todowrite, text", JSON.stringify(calls) === '["start_single_task","todowrite","bash","todowrite","text"]', calls.join(", ")],
    ["start_single_task's result, as the model read it, is the todo guidance word for word", !!agent[1] && String(lastTool(agent[1]) || "") === V431_GUIDE, String(agent[1] && lastTool(agent[1]))],
    ["after the choice: no block in any request (the normal prompt), nothing refused, no follow-up turn (every item completed)", after(1).every((r) => r.plugin_block === null) && !evs.some((e) => e.event === "choice-refused" || e.event === "todo-refused") && res.turns.length === 1, JSON.stringify({ blocks: after(1).map((r) => r.plugin_block), turns: res.turns.length })],
    ["todo first: written with no refusal (event todo-first written, 0)", JSON.stringify(todoEvs) === '[["todo-first","written",0]]', JSON.stringify(todoEvs)],
    ["state + event: single by the tool, 0 calls before, 0 refused; nothing filed", ch.choice === "single" && ch.tool === "start_single_task" && ch.calls_before === 0 && JSON.stringify(choiceEvs) === '[["single","tool",0,0]]' && st.tasks.length === 1 && st.tasks[0].implicit === true, JSON.stringify({ ch, choiceEvs })]);
  if (mode === "v4.3-1-refused") {
    const reads = toolParts(res, "read");
    c.push(
      ["model calls: read (before the choice), start_single_task, todowrite, bash, todowrite, text", JSON.stringify(calls) === '["read","start_single_task","todowrite","bash","todowrite","text"]', calls.join(", ")],
      ["the refused read: its result (the model's next request) is the refusal; the stored part an error with it", !!agent[1] && String(lastTool(agent[1]) || "") === V431_REFUSED && reads.length === 1 && reads[0].state.status === "error" && String(reads[0].state.error || "").includes(V431_REFUSED), JSON.stringify({ seen: agent[1] && lastTool(agent[1]), part: reads[0] && reads[0].state })],
      ["the gate stays until the choice; none after it", agent[1].plugin_block === V431_BLOCK && after(firstAfterChoice).every((r) => r.plugin_block === null), JSON.stringify(agent.map((r) => !!r.plugin_block))],
      ["state + events: single, 1 call before, 1 strike; one choice-refused (read, n 1)", ch.choice === "single" && ch.calls_before === 1 && ch.refused === 1 && JSON.stringify(ch.refused_tools) === '["read"]' && JSON.stringify(evs.filter((e) => e.event === "choice-refused").map((e) => [e.tool, e.n])) === '[["read",1]]' && JSON.stringify(choiceEvs) === '[["single","tool",1,1]]', JSON.stringify({ ch, choiceEvs })]);
  }
  if (mode === "v4.3-1-nochoice") {
    const bash = toolParts(res, "bash");
    c.push(
      ["model calls: bash x4, text", JSON.stringify(calls) === '["bash","bash","bash","bash","text"]', calls.join(", ")],
      ["three refused (the 3rd says it proceeds as one task), the 4th ran", bash.length === 4 && bash.slice(0, 2).every((p) => p.state.status === "error" && p.state.error.includes(V431_REFUSED)) && bash[2].state.status === "error" && bash[2].state.error.includes(V431_NO_CHOICE) && bash[3].state.status === "completed", JSON.stringify(bash.map((p) => [p.state.status, String(p.state.error || "").slice(0, 60)]))],
      ["after the 3rd strike: no block (the normal prompt), no follow-up turn", after(3).every((r) => r.plugin_block === null) && res.turns.length === 1, JSON.stringify({ blocks: agent.map((r) => !!r.plugin_block), turns: res.turns.length })],
      ["state + event: no_choice by refusals, 3 calls before, 3 strikes", ch.choice === "no_choice" && ch.via === "refusals" && ch.calls_before === 3 && ch.refused === 3 && JSON.stringify(choiceEvs) === '[["no_choice","refusals",3,3]]', JSON.stringify({ ch, choiceEvs })]);
  }
  if (mode === "v4.3-1-todorefused") {
    const bash = toolParts(res, "bash");
    c.push(
      ["model calls: start_single_task, bash (refused), todowrite, bash, todowrite, text", JSON.stringify(calls) === '["start_single_task","bash","todowrite","bash","todowrite","text"]', calls.join(", ")],
      ["the bash before the todo list: refused with the todo-first text (stored part an error); the one after it ran", bash.length === 2 && bash[0].state.status === "error" && String(bash[0].state.error).includes(V431_TODO_REFUSED) && bash[1].state.status === "completed", JSON.stringify(bash.map((p) => [p.state.status, String(p.state.error || "").slice(0, 70)]))],
      ["events: one todo-refused (bash, 1), then todo-first written after 1 refusal; no follow-up turn", JSON.stringify(todoEvs) === '[["todo-refused","bash",1],["todo-first","written",1]]' && res.turns.length === 1, JSON.stringify({ todoEvs, turns: res.turns.length })]);
  }
  if (mode === "v4.3-1-todoskip") {
    const bash = toolParts(res, "bash");
    c.push(
      ["model calls: start_single_task, bash x4, text", JSON.stringify(calls) === '["start_single_task","bash","bash","bash","bash","text"]', calls.join(", ")],
      ["two todo-first refusals, the 3rd lets it go on, the 4th ran", bash.length === 4 && bash.slice(0, 2).every((p) => String(p.state.error || "").includes(V431_TODO_REFUSED)) && String(bash[2].state.error || "").includes(V431_TODO_SKIP) && bash[3].state.status === "completed", JSON.stringify(bash.map((p) => [p.state.status, String(p.state.error || "").slice(0, 60)]))],
      ["state + events: todo_skipped after 3; no list, so no end check", st.choices[0].todo_first && st.choices[0].todo_first.skipped === true && JSON.stringify(todoEvs.slice(-1)) === '[["todo-first","skipped",3]]' && res.turns.length === 1, JSON.stringify({ tf: st.choices[0].todo_first, todoEvs, turns: res.turns.length })]);
  }
  if (mode === "v4.3-1-endcheck") {
    const fu = evs.filter((e) => e.event === "followup");
    c.push(
      ["model calls: start_single_task, todowrite, bash, text (items open), bash, todowrite (completed), text", JSON.stringify(calls) === '["start_single_task","todowrite","bash","text","bash","todowrite","text"]', calls.join(", ")],
      ["ONE end-check follow-up turn, naming the open items word for word", JSON.stringify(res.turns.map((t) => t.prompt)) === '["(the request)","todo-check (task 1)"]' && fu.length === 1 && fu[0].kind === "todo-check" && fu[0].n === 2 && agent.some((r) => r.last_role === "user" && unwrapQ(r.last_text) === V431_CHECK.slice(0, 300)), JSON.stringify({ turns: res.turns.map((t) => t.prompt), fu, seen: agent.map((r) => r.last_role === "user" ? r.last_text.slice(0, 80) : null) })],
      ["state: the end check recorded with its open items; the list completed at the end", JSON.stringify((st.choices[0].end_checks || []).map((x) => x.open)) === JSON.stringify([["Set limit = 10 in config.txt", "Add the comment line above it"]]) && (st.tasks[0].steps || []).every((x) => x.status === "completed"), JSON.stringify({ ec: st.choices[0].end_checks, steps: st.tasks[0].steps })]);
  }
  if (mode === "v4.3-1-text") c.push(
    ["model answers: text, text (one re-prompt turn, then nothing more)", JSON.stringify(calls) === '["text","text"]' && JSON.stringify(res.turns.map((t) => t.prompt)) === '["(the request)","choice (task 1)"]', JSON.stringify({ calls, turns: res.turns.map((t) => t.prompt) })],
    ["the re-prompt is the second request's last user message, word for word", !!agent[1] && agent[1].last_role === "user" && unwrapQ(agent[1].last_text) === V431_FIRST, agent[1] ? agent[1].last_text : ""],
    ["state + events: re-prompted once, then no_choice by reprompt; one followup (kind choice), delivered", ch.reprompted === true && ch.choice === "no_choice" && ch.via === "reprompt" && JSON.stringify(choiceEvs) === '[["no_choice","reprompt",0,0]]' && evs.filter((e) => e.event === "followup").map((e) => e.kind).join() === "choice" && evs.some((e) => e.event === "delivered" && e.kind === "choice") && st.tasks.length === 1, JSON.stringify({ ch, choiceEvs, fu: evs.filter((e) => /followup|delivered/.test(e.event)) })]);
  if (mode === "v4.3-1-multi") {
    const st2 = st;
    c.push(
      ["model calls: start_multi_task, file_tasks, then v4.2.2's flow (each task closed with a handoff and a report)", JSON.stringify(calls) === JSON.stringify(["start_multi_task", "file_tasks", "bash", "finish_task(1)", "bash", "bash", "finish_task(2)", "bash", "finish_task(3)", "bash", "text"]), calls.join(", ")],
      ["after start_multi_task: start_task_list's instructions as its result and block", !!agent[1] && String(lastTool(agent[1]) || "").startsWith("Task list started.\nCall file_tasks now, before any other tool") && String(agent[1].plugin_block || "").startsWith(START_421), String(agent[1] && agent[1].plugin_block)],
      ["later tasks carry no report; the end carries all three", agent.filter((r) => r.current === "2" || r.current === "3").every((r) => !/REPORT-[123]/.test(r.plugin_block || "")) && agent.filter((r) => r.current === "closed").every((r) => [1, 2, 3].every((n) => (r.plugin_block || "").includes(V422_REPORT(n)))), ""],
      ["no todo gate, no end check on the multi path", !evs.some((e) => /^todo-/.test(e.event)) && !evs.some((e) => e.event === "followup" && e.kind === "todo-check"), JSON.stringify(todoEvs)],
      ["state + event: multi by the tool; started via start_multi_task; done / done / done", ch.choice === "multi" && JSON.stringify(choiceEvs) === '[["multi","tool",0,0]]' && st2.started && st2.started.via === "start_multi_task" && JSON.stringify(st2.tasks.map((t) => t.status)) === '["done","done","done"]', JSON.stringify({ ch, started: st2.started, s: st2.tasks.map((t) => t.status) })]);
  }
  return c;
}

// ---------- v4.2.2 (0.4.2-3) checks ----------
const V422_FINAL = "Then end with your final summary for the user: build it from the tasks' reports in the task context, brought up to date with anything this last step found or changed.";
const anyReport = (t) => /REPORT-[123]/.test(String(t || ""));
function v422Checks(res, mock, ctx) {
  const agent = mock.log.filter((r) => r.kind === "agent");
  const comps = mock.log.filter((r) => r.kind === "compaction");
  const calls = agent.map((r) => r.reply.tool ? r.reply.tool + (r.reply.args && r.reply.args.id ? `(${r.reply.args.id})` : "") : "text");
  const st = readState(ctx, res.session);
  const evs = evsOf(ctx);
  const during = agent.filter((r) => /^[123]$/.test(String(r.current)));
  const later = during.filter((r) => r.current !== "1");
  const closed = agent.filter((r) => r.current === "closed");
  const allReports = (t) => [1, 2, 3].every((n) => String(t || "").includes(V422_REPORT(n)));
  const handoffsBefore = (r) => [1, 2].filter((n) => n < Number(r.current)).every((n) => String(r.plugin_block || "").includes(`Handoff: ${V422_HANDOFF(n)}`));
  const fin = toolParts(res, "finish_task");
  const last = res.messages[res.messages.length - 1];
  const lastText = last ? last.parts.filter((p) => p.type === "text").map((p) => p.text).join("") : "";
  const viewText = (r) => JSON.stringify(r.view || []);
  return [
    ["model calls: start_task_list, file_tasks, then fix + finish_task with a handoff and a report for each task (task 2: the fix again after its compaction), the checks, the summary", JSON.stringify(calls) === JSON.stringify(["start_task_list", "file_tasks", "bash", "finish_task(1)", "bash", "bash", "finish_task(2)", "bash", "finish_task(3)", "bash", "text"]), calls.join(", ")],
    ["finish_task's arguments reached the model with handoff AND report (listed, so shown as required)", agent.some((r) => r.task_args && r.task_args.finish_task && JSON.stringify(Object.keys(r.task_args.finish_task.properties || {})) === '["id","handoff","report"]'), JSON.stringify((agent.find((r) => r.task_args) || {}).task_args?.finish_task)],
    ["tasks 2 and 3: every request carries the earlier tasks' handoffs and NO report (block, view, tool results)", later.length >= 4 && later.every((r) => handoffsBefore(r) && !anyReport(r.plugin_block) && !anyReport(viewText(r))), JSON.stringify(later.map((r) => [r.current, handoffsBefore(r), anyReport(r.plugin_block)]))],
    ["the model's own finish_task call is the only place a report shows before the end (its arguments, in the conversation that made it)", during.every((r) => !anyReport(r.plugin_block)), ""],
    ["a compaction inside task 2: the summarizer's prompt carries task 1's handoff, no report", comps.length >= 1 && comps.every((c) => !anyReport(c.compaction_input)) && comps.some((c) => /HANDOFF-1/.test(c.compaction_input || "")), JSON.stringify(comps.map((c) => [anyReport(c.compaction_input), /HANDOFF-1/.test(c.compaction_input || "")]))],
    ["all closed: every request carries all three handoffs and all three reports (after the task list)", closed.length >= 2 && closed.every((r) => allReports(r.plugin_block) && [1, 2, 3].every((n) => r.plugin_block.includes(`Handoff: ${V422_HANDOFF(n)}`)) && r.plugin_block.indexOf("The reports the tasks wrote for the final summary") > r.plugin_block.indexOf("Handoff: " + V422_HANDOFF(3))), JSON.stringify(closed.map((r) => (r.plugin_block || "").slice(-400)))],
    ["the closing request asks for the final summary from the reports (finish_task(3)'s result / the closing view)", fin.length === 3 && String(fin[2].state.output || "").endsWith(V422_FINAL) && !/Then stop\./.test(String(fin[2].state.output || "")), String(fin[2] && fin[2].state.output || "").slice(-300)],
    ["the session ends on the summary, which quotes all three reports", last && last.info.role === "assistant" && allReports(lastText), lastText.slice(0, 300)],
    ["state: handoff and report kept apart per task; done / done / done", JSON.stringify(st.tasks.map((t) => [t.status, t.handoff, t.report])) === JSON.stringify([1, 2, 3].map((n) => ["done", V422_HANDOFF(n), V422_REPORT(n)])), JSON.stringify(st.tasks.map((t) => [t.status, t.handoff, t.report]))],
    ["events: finished with handoff_chars / report_chars per task; report-shown once with 3 reports; loaded with final-report", JSON.stringify(evs.filter((e) => e.event === "finished").map((e) => [e.id, e.handoff_chars, e.report_chars])) === JSON.stringify([1, 2, 3].map((n) => [n, V422_HANDOFF(n).length, V422_REPORT(n).length])) && evs.filter((e) => e.event === "report-shown").length === 1 && evs.find((e) => e.event === "report-shown").reports === 3 && (evs.find((e) => e.event === "loaded").features || []).includes("final-report") && !evs.some((e) => e.event === "error"), JSON.stringify(evs.filter((e) => /finished|report-shown|error/.test(e.event)))],
    ["one system message per request", agent.every((r) => r.system_parts === 1), ""],
  ];
}

// ---------- v4.2.1 (build 0.4.2-1) checks ----------
const ONE_HEAD = "We received the request below. It is worked as a single task: task 1 in the list after it.";
const ONE_PTR = "The current task is task 1 of 1: Raise the request limit\n\nThis task is the request above, in full.";
function v421SingleChecks(res, mock, ctx) {
  const agent = mock.log.filter((r) => r.kind === "agent");
  const calls = agent.map((r) => r.reply.calls ? `[${r.reply.calls.join("+")}]` : r.reply.tool ? r.reply.tool + (r.reply.args && r.reply.args.id ? `(${r.reply.args.id})` : "") : "text");
  const st = readState(ctx, res.session);
  const evs = evsOf(ctx);
  const reads = toolParts(res, "read");
  const filed = agent.filter((r) => /The current task is task 1 of 1|The tasks, all now closed/.test(r.plugin_block || ""));
  const tail = (r) => (r.view || []).slice(-3).map((m) => m.text);
  return [
    ["model calls: start_task_list, three parallel reads, file_tasks (one task), bash, finish_task(1), glob, text", JSON.stringify(calls) === JSON.stringify(["start_task_list", "[read+read+read]", "file_tasks", "bash", "finish_task(1)", "glob", "text"]), calls.join(", ")],
    ["the three parallel reads: each refused with how to file (the stored parts are errors)", reads.length === 3 && reads.every((p) => p.state.status === "error" && p.state.error === V421_BLOCKED) && !!agent[2] && tail(agent[2]).every((t) => t === V421_BLOCKED), JSON.stringify(reads.map((p) => p.state.status))],
    ["one strike for the response: blocked n 1, 1, 1 (two same_step), no cancel", JSON.stringify(evs.filter((e) => e.event === "blocked").map((e) => [e.n, !!e.same_step])) === "[[1,false],[1,true],[1,true]]" && !evs.some((e) => e.event === "list-cancelled"), JSON.stringify(evs.filter((e) => /blocked|cancel/.test(e.event)))],
    ["state: filed one task, done; 3 refused calls in 1 strike", st.tasks.length === 1 && st.tasks[0].status === "done" && !st.tasks[0].implicit && st.file_first.blocked === 3 && st.file_first.round === 1 && !st.file_first.cancelled, JSON.stringify({ t: st.tasks.map((t) => t.status), ff: st.file_first })],
    ["every request after filing: the request once in the task context, the pointer under the task's title (open), no 'separate tasks' framing", filed.length >= 3 && filed.every((r) => r.plugin_block.split(V4_REQUEST).length === 2 && r.plugin_block.includes(`${ONE_HEAD}\n\n<request>\n${V4_REQUEST}\n</request>`) && !/the parts of it outside the current task are separate tasks/.test(r.plugin_block) && !r.plugin_block.includes("config.txt sets the request limit to 5; it must be 10.\n\n")) && filed.filter((r) => /The current task is task 1 of 1/.test(r.plugin_block)).every((r) => r.plugin_block.includes(ONE_PTR)), JSON.stringify(filed.map((r) => (r.plugin_block || "").slice(0, 160)))],
    ["one system message per request", agent.every((r) => r.system_parts === 1), ""],
  ];
}
function v421MalformedChecks(res, mock, ctx) {
  const agent = mock.log.filter((r) => r.kind === "agent");
  const calls = agent.map((r) => r.reply.raw != null ? `${r.reply.tool}(not JSON)` : r.reply.tool || "text");
  const st = readState(ctx, res.session);
  const evs = evsOf(ctx);
  const inval = toolParts(res, "invalid");
  const parse = (t) => /^The arguments provided to the tool are invalid: /.test(String(t || ""));
  const r2 = String(lastTool(agent[2]) || ""), r3 = String(lastTool(agent[3]) || ""), r4 = String(lastTool(agent[4]) || "");
  return [
    ["model calls: start_task_list, file_tasks (not JSON), file_tasks (no tasks), file_tasks (not JSON), bash, start_task_list, text", JSON.stringify(calls) === JSON.stringify(["start_task_list", "file_tasks(not JSON)", "file_tasks", "file_tasks(not JSON)", "bash", "start_task_list", "text"]), calls.join(", ")],
    ["the first malformed call: the model read opencode's own parse error, then why in plain words and how to file (tool.execute.after reached the model)", parse(r2) && r2.endsWith(`\n\n${V421_BAD_JSON}\n\n${V421_HOW}`), r2.slice(-500)],
    ["the empty filing: the driver's error, then how to file", r3 === `Error: tasks must be a non-empty list of {title, details} objects\n\n${V421_RETRY}`, r3.slice(0, 200)],
    ["the third failed filing: the parse error, then why and the no-list line (the list is cancelled)", parse(r4) && r4.endsWith(`\n\n${V421_BAD_JSON} ${V421_CANCEL_NOTE}`) && !r4.includes(V421_HOW), r4.slice(-400)],
    ["no reply the model read describes the call with an example or placeholders", agent.every((r) => (r.view || []).filter((m) => m.role === "tool").every((m) => !/\{"tasks"|"\.\.\."|shape/.test(m.text.replace(/^The arguments provided[^\n]*\n(Error message[^\n]*\n)?/, "")))), ""],
    ["the stored session: two `invalid` parts, completed (opencode's stand-in; not tool errors)", inval.length === 2 && inval.every((p) => p.state.status === "completed"), JSON.stringify(inval.map((p) => [p.state.status, (p.state.input || {}).tool]))],
    ["events: filing-failed (malformed 1, error 2, malformed 3), list-cancelled once (failed, 3), no refusal, start-declined, no plugin error", JSON.stringify(evs.filter((e) => e.event === "filing-failed").map((e) => [e.tool, e.why, e.n])) === '[["file_tasks","malformed",1],["file_tasks","error",2],["file_tasks","malformed",3]]' && JSON.stringify(evs.filter((e) => e.event === "list-cancelled").map((e) => [e.why, e.failed, e.blocked])) === '[["failed",3,0]]' && !evs.some((e) => e.event === "blocked" || e.event === "error") && evs.filter((e) => e.event === "start-declined").length === 1, JSON.stringify(evs.filter((e) => /blocked|cancel|failed|declined|error/.test(e.event)))],
    ["after the cancel: the normal prompt (no block) and the bash ran", agent.slice(4).every((r) => r.plugin_block == null) && /limit = 10/.test(String(lastTool(agent[5]) || "")), JSON.stringify(agent.slice(4).map((r) => r.plugin_block))],
    ["state: nothing filed, not started, cancelled after 3 failed filings", st.tasks.length === 1 && st.tasks[0].implicit === true && st.started === null && st.file_first.failed === 3 && st.file_first.cancelled && st.file_first.cancelled.why === "failed", JSON.stringify({ t: st.tasks.map((t) => [t.status, t.implicit]), ff: st.file_first })],
    ["one system message per request", agent.every((r) => r.system_parts === 1), ""],
  ];
}

// ---------- v4.1 checks ----------
const NOTES_HEAD = "Notes from a first look at the code (not verified; check before relying on them):";
function v41Checks(res, mock, ctx) {
  const agent = mock.log.filter((r) => r.kind === "agent");
  const comps = mock.log.filter((r) => r.kind === "compaction");
  const st = readState(ctx, res.session);
  const block = `The current task is task 2 of 3: ${TASKS[1].title}\n\n${TASKS[1].details}\n\n${NOTES_HEAD}\n${V41_NOTES_2}\n`;
  const t2 = agent.filter((r) => r.current === "2"), others = agent.filter((r) => r.current !== "2");
  const has = (r) => (r.plugin_block || "").includes(NOTES_HEAD) || (r.plugin_block || "").includes(V41_NOTES_2);
  const after2 = t2.find((r) => r.view.some((m) => m.role === "assistant" && /Task 2: started on the cache expiry/.test(m.text)));
  const c2 = comps.find((x) => /covers only the current task \(task 2 of 3/.test(x.compaction_input || ""));
  const items = (((agent.map((r) => r.task_args).find(Boolean) || {}).file_tasks || {}).properties || {}).tasks?.items || {};
  const filed = agent.find((r) => r.reply.tool === "file_tasks");
  const shownOutside = agent.some((r) => r.view.some((m) => m.text.includes(V41_NOTES_2) && !(m.calls || []).length)) ;
  return [
    ["model calls in order (v4-multi's flow)", JSON.stringify(agent.map((r) => r.reply.tool ? r.reply.tool + (r.reply.args && r.reply.args.id ? `(${r.reply.args.id})` : "") : "text")) === JSON.stringify(["file_tasks", "todowrite", "read", "bash", "task_note(1)", "finish_task(1)", "bash", "text", "text", "text", "bash", "finish_task(3)", "bash", "text"]), agent.map((r) => r.reply.tool || "text").join(", ")],
    ["file_tasks as opencode sent it: items take notes, optional (required: title, details)", !!(items.properties && items.properties.notes) && JSON.stringify(items.required) === '["title","details"]' && items.properties.notes.description === "Optional. What you saw in the code for this problem: the files, functions and constraints that matter. Only what you saw in the code.", JSON.stringify(items)],
    ["the model filed notes on task 2 only; the state keeps them there, apart from its text", !!filed && JSON.stringify(st.tasks.map((t) => t.planner_notes || null)) === JSON.stringify([null, V41_NOTES_2, null]) && st.tasks[1].details === TASKS[1].details, JSON.stringify(st.tasks.map((t) => [t.id, t.planner_notes]))],
    ["every task-2 request: ONE system message whose task context shows the labelled notes, once, after task 2's text", t2.length >= 3 && t2.every((r) => r.system_parts === 1 && (r.plugin_block || "").includes(block) && r.plugin_block.split(NOTES_HEAD).length === 2), JSON.stringify(t2.map((r) => [r.system_parts, (r.plugin_block || "").includes(block)]))],
    ["after task 2's compaction the task context still shows them", !!after2 && after2.plugin_block.includes(block), after2 ? after2.plugin_block.slice(-900) : "(no request after the task-2 summary)"],
    ["no other request shows them (planning, task 1, task 3, all closed)", others.length >= 8 && others.every((r) => r.system_parts === 1 && !has(r)) && ["planning", "1", "3", "closed"].every((c) => others.some((r) => r.current === c)), JSON.stringify(others.map((r) => [r.current, has(r)]))],
    ["the notes are not repeated in any message the model was shown (only the file_tasks call carries them)", !shownOutside, ""],
    ["the summarizer's checklist ask for task 2 is the task's own words, no notes", !!c2 && !!c2.anchor_ask && c2.anchor_ask.includes(`<current-task>\nTask 2 of 3: ${TASKS[1].title}\n\n${TASKS[1].details}\n</current-task>`) && !c2.anchor_ask.includes(V41_NOTES_2) && !c2.anchor_ask.includes(NOTES_HEAD) && comps.every((x) => !(x.compaction_input || "").includes(NOTES_HEAD)), c2 ? String(c2.anchor_ask).slice(0, 900) : "(none)"],
    ["state: done / unfinished / done (as v4-multi)", JSON.stringify(st.tasks.map((t) => t.status)) === '["done","unfinished","done"]', JSON.stringify(st.tasks.map((t) => t.status))],
  ];
}

let failed = 0;
for (const mode of MODES) {
  const mockPort = 18080 + MODES.indexOf(mode);
  const strict = isFocus(mode) || isV4(mode) || flag("--strict-system");
  const mock = await startMock(mockPort, { scenario: mockScenario(mode), strict });
  const ctx = setup(mode, mockPort);
  const t0 = Date.now();
  let res;
  try { res = mode === "probe" ? await runProbe(ctx, mock) : viaRun(mode) ? await runRun(ctx, mock) : await runServe(ctx, mock); }
  catch (e) { console.error(`[${mode}] ERROR: ${e.stack || e}`); failed++; mock.server.close(); continue; }
  mock.server.close();
  fs.writeFileSync(path.join(ctx.dir, "transcript.md"), `# ${mode} transcript (session ${res.session})\n\n` + render(res.messages));
  fs.writeFileSync(path.join(ctx.dir, "mock-log.json"), JSON.stringify(mock.log, null, 1));
  let c;
  try { c = mode === "probe" ? probeChecks(res, mock, ctx) : mode === "v4" ? v4Checks(res, mock, ctx) : mode === "v4-multi" ? v4MultiChecks(res, mock, ctx) : mode === "v4.1" ? v41Checks(res, mock, ctx) : mode === "v4.2" ? v42Checks(res, mock, ctx) : mode === "v4.2-multi" ? v42MultiChecks(res, mock, ctx) : mode === "v4.2.1" ? v421Checks(res, mock, ctx) : mode === "v4.2.1-deadlock" ? v421DeadlockChecks(res, mock, ctx) : mode === "v4.2.1-single" ? v421SingleChecks(res, mock, ctx) : mode === "v4.2.1-malformed" ? v421MalformedChecks(res, mock, ctx) : mode === "v4.2.2" ? v422Checks(res, mock, ctx) : isV431(mode) ? v431Checks(mode, res, mock, ctx) : isEnforce(mode) ? enforceChecks(mode, res, mock, ctx) : mode === "focus-edge" ? focusEdgeChecks(res, mock, ctx) : isFocus(mode) ? focusChecks(mode, res, mock, ctx) : checks(mode, res, mock, ctx); }
  catch (e) { c = [["the checks could run (the session went far enough to check)", false, String(e && e.message || e).slice(0, 300)]]; }
  const rejected = mock.log.filter((r) => r.kind === "rejected").length;
  if (strict) c.push(["the strict mock rejected no request (one leading system message only)", rejected === 0, `${rejected} rejected`]);
  console.log(`\n== ${mode}: ${((Date.now() - t0) / 1000).toFixed(1)} s, ${mock.log.length} model requests${strict ? `, strict mock: ${rejected} rejected` : ""}, transcript ${path.join(ctx.dir, "transcript.md")}`);
  for (const [name, ok, detail] of c) { console.log(`  ${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : "\n        got: " + detail}`); if (!ok) failed++; }
}
console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed");
process.exit(failed ? 1 : 0);
