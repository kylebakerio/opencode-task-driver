#!/usr/bin/env node
// 0.4.4-c1 / -c2 (candidates) against the real opencode binary and a scripted model: which tools each request really carries. No GPU, no
// network: re-runs itself in `bwrap --unshare-net`; opencode gets its own XDG directories.
//   node test/e2e/c1.mjs [--out DIR] [--plugin FILE] [scenario ...]      exit 0 = every check passed
import http from "node:http"; import fs from "node:fs"; import os from "node:os"; import path from "node:path"; import { spawn, spawnSync } from "node:child_process"; import { fileURLToPath } from "node:url";
const HERE = path.dirname(fileURLToPath(import.meta.url)), ROOT = path.resolve(HERE, "../..");
const argv = process.argv.slice(2), opt = (f, d) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : d; };
if (!argv.includes("--inside")) { const r = spawnSync("bwrap", ["--dev-bind", "/", "/", "--unshare-net", "--unshare-pid", "--proc", "/proc", "--die-with-parent", process.execPath, fileURLToPath(import.meta.url), ...argv, "--inside"], { stdio: "inherit" }); process.exit(r.status ?? 1); }
const OUT = path.resolve(opt("--out", fs.mkdtempSync(path.join(os.tmpdir(), "otd-c1-e2e-")))), PLUGIN = path.resolve(opt("--plugin", path.join(ROOT, "dist/opencode-task-driver.js")));
const only = argv.filter((a, i) => !a.startsWith("--") && !["--out", "--plugin"].includes(argv[i - 1]));
const OC = path.join(os.homedir(), ".opencode/bin/opencode"), PORT = 18000, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SIX = ["add_task", "file_tasks", "finish_task", "give_up_task", "list_tasks", "task_note"], START = ["start_multi_task", "start_single_task"];
const INERT = "Not run: this request is worked as one task.", NEXT = "Not run: this tool is available from your next message on.", ACK = "Noted: work on the request as one task.";
const txt = (c) => (typeof c === "string" ? c : (c || []).map((x) => x.text || "").join(""));
let reply, reqs = [], hang = null;
const srv = http.createServer((q, s) => { let raw = ""; q.on("data", (c) => (raw += c)); q.on("end", () => {
  if (q.method === "GET") { s.writeHead(200, { "content-type": "application/json" }); return s.end('{"object":"list","data":[{"id":"m","object":"model"}]}'); }
  const b = JSON.parse(raw), tools = (b.tools || []).map((t) => t.function.name), sys = b.messages.filter((m) => m.role === "system").map((m) => txt(m.content)).join("\n");
  const kind = /You are a title generator/.test(sys) ? "title" : tools.length ? "agent" : "compaction", sid = q.headers["x-session-id"] || q.headers["x-session-affinity"];
  const last = b.messages[b.messages.length - 1];
  if (kind === "agent" && hang && hang(b)) { reqs.push({ kind: "hung", sid, tools, section: "", descs: {}, sys, nsys: 1, body: JSON.stringify(b.messages), last: txt(last.content), role: last.role, called: "hang" }); return; }
  const r = kind === "title" ? { text: "t" } : kind === "compaction" ? { text: "## Task checklist\n- [in progress] the work\n\n## Objective\n- the work" } : reply({ b, tools, sys, last: txt(last.content), role: last.role, sid });
  reqs.push({ kind, sid, tools, section: JSON.stringify(b.tools || []), descs: Object.fromEntries((b.tools || []).map((t) => [t.function.name, t.function.description])), sys, nsys: b.messages.filter((m) => m.role === "system").length, body: JSON.stringify(b.messages), last: txt(last.content), role: last.role, called: r.calls ? r.calls.map((c) => c.tool) : r.tool || "text" });
  if (r.http) { s.writeHead(r.http, { "content-type": "application/json" }); return s.end(JSON.stringify({ error: { message: "bad request", type: "invalid_request_error" } })); }
  const pt = r.ptok || 1000; s.writeHead(200, { "content-type": "text/event-stream" });
  const w = (o) => s.write("data: " + JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: "m", ...o }) + "\n\n"), list = r.calls || (r.tool ? [r] : []);
  const delta = list.length ? { role: "assistant", content: null, tool_calls: list.map((c, i) => ({ index: i, id: `call_${reqs.length}_${i}`, type: "function", function: { name: c.tool, arguments: JSON.stringify(c.args || {}) } })) } : { role: "assistant", content: r.text || "" };
  w({ choices: [{ index: 0, delta, finish_reason: null }] }); w({ choices: [{ index: 0, delta: {}, finish_reason: r.finish || (list.length ? "tool_calls" : "stop") }] }); w({ choices: [], usage: { prompt_tokens: pt, completion_tokens: 10, total_tokens: pt + 10 } }); s.end("data: [DONE]\n\n"); }); });
await new Promise((r) => srv.listen(PORT, "127.0.0.1", r));
function setup(name, { task = false, opts = { planLine: false, shortClose: false, todoBeforeWrite: false } } = {}) {   // opts: the builds before 0.4.4-cb, at their values
  const d = path.join(OUT, name), ws = path.join(d, "ws"), x = path.join(d, "xdg"); fs.rmSync(d, { recursive: true, force: true }); fs.mkdirSync(ws, { recursive: true }); fs.writeFileSync(path.join(ws, "a.txt"), "x\n");
  spawnSync("sh", ["-c", "git init -q && git add -A && git -c user.email=a@b -c user.name=a commit -qm b"], { cwd: ws });
  for (const k of ["config/opencode", "data", "state", "cache"]) fs.mkdirSync(path.join(x, k), { recursive: true });
  const rc = path.join(os.homedir(), ".cache/opencode"), cf = path.join(os.homedir(), ".config/opencode"); if (fs.existsSync(rc)) fs.cpSync(rc, path.join(x, "cache/opencode"), { recursive: true });
  for (const n of ["package.json", "bun.lock", "package-lock.json"]) if (fs.existsSync(path.join(cf, n))) fs.copyFileSync(path.join(cf, n), path.join(x, "config/opencode", n));
  if (fs.existsSync(path.join(cf, "node_modules"))) fs.symlinkSync(path.join(cf, "node_modules"), path.join(x, "config/opencode/node_modules"));
  const stateDir = path.join(d, "task-driver");
  fs.writeFileSync(path.join(x, "config/opencode/opencode.json"), JSON.stringify({ provider: { mock: { npm: "@ai-sdk/openai-compatible", name: "M", options: { baseURL: `http://127.0.0.1:${PORT}/v1`, apiKey: "n" }, models: { m: { name: "m", limit: { context: 20000, input: 20000, output: 20000 } } } } },
    model: "mock/m", compaction: { reserved: 16384 }, ...(task ? { permission: { read: "allow", edit: "allow", bash: "allow", task: "allow" } } : { tools: { task: false }, permission: { read: "allow", edit: "allow", bash: "allow", task: "deny" } }), plugin: [["file://" + PLUGIN, { dir: stateDir, mode: "focus", delivery: "auto", continueTexts: ["Please continue."], edgeCheck: false, improveCheck: false, continueLast: false, multiTurnReset: false, directPath: false, dividerSplit: false, resumeFrame: false, collectedClose: false, ...opts }]] }));   // 0.4.4b+: older scenarios keep newer options off unless turned on
  const env = { ...process.env, XDG_CONFIG_HOME: path.join(x, "config"), XDG_DATA_HOME: path.join(x, "data"), XDG_STATE_HOME: path.join(x, "state"), XDG_CACHE_HOME: path.join(x, "cache"), OPENCODE_DISABLE_AUTOUPDATE: "1", OPENCODE_DISABLE_MODELS_FETCH: "1", OPENCODE_DISABLE_LSP_DOWNLOAD: "1", OPENCODE_DISABLE_DEFAULT_PLUGINS: "1", OPENCODE_DISABLE_CLAUDE_CODE: "1" };
  for (const k of ["OPENCODE_CONFIG_CONTENT", "OPENCODE_CONFIG", "OPENCODE_CONFIG_DIR", "OPENCODE_TASK_DRIVER"]) delete env[k];
  return { name, ws, env, stateDir };
}
const run = (c, text, sid, hangKill = 0) => new Promise((res) => { const p = spawn(OC, ["run", "--format", "json", "--dir", c.ws, "-m", "mock/m", ...(sid ? ["--session", sid] : []), text], { cwd: c.ws, env: c.env, stdio: ["ignore", "pipe", "pipe"] }); let o = "", e = ""; p.stdout.on("data", (x) => (o += x)); p.stderr.on("data", (x) => (e += x)); const t = setTimeout(() => p.kill("SIGKILL"), hangKill || 60000);
  p.on("close", (code) => { clearTimeout(t); const L = o.split("\n").filter((l) => l[0] === "{").map((l) => JSON.parse(l)); res({ code, sid: (L.find((l) => l.sessionID) || {}).sessionID, parts: L.filter((l) => l.type === "tool_use").map((l) => [l.part.tool, String(l.part.state.error || l.part.state.output)]), e }); }); });
const messages = (c, sid) => { const x = spawnSync(OC, ["export", sid], { cwd: c.ws, env: c.env, encoding: "utf8", maxBuffer: 1 << 26 }); return JSON.parse(x.stdout.slice(x.stdout.indexOf("{"))).messages; };
const events = (c) => { try { return fs.readFileSync(path.join(c.stateDir, ".events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)); } catch { return []; } };
const state = (c, sid) => { try { return JSON.parse(fs.readFileSync(path.join(c.stateDir, sid + ".json"), "utf8")); } catch { return null; } };
const agents = (sid) => reqs.filter((r) => r.kind === "agent" && (!sid || r.sid === sid));
const has = (r, names) => names.filter((n) => r.tools.includes(n));
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
let failed = 0; const check = (name, ok, got) => { console.log(`  ${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : "\n        got: " + String(typeof got === "string" ? got : JSON.stringify(got)).slice(0, 700)}`); if (!ok) failed++; };
// every scenario: one system message, no todo text anywhere, no error event, and the event log's lists are the lists really sent
function common(c, sids) {
  check("one system message per request; nothing hidden got through; no plugin error", agents().every((r) => r.nsys === 1) && !events(c).some((e) => e.event === "error" || e.event === "hide-failed"), events(c).filter((e) => /error|hide-failed/.test(e.event)));
  for (const sid of sids) { const logged = events(c).filter((e) => e.event === "tools" && e.session === sid).map((e) => e.visible), sent = agents(sid).map((r) => [...r.tools].sort()); check(`the event log names the tools really sent, step by step (${sent.length} requests)`, sent.length > 0 && eq(logged, sent), { logged: logged.map((l) => l.join()), sent: sent.map((l) => l.join()) }); }
  check("no request mentions a todo list, in its messages or its tools", agents().every((r) => !/todo/i.test(r.body) || r.todoOk) && agents().every((r) => !/todo/i.test(r.section)), agents().filter((r) => /todo/i.test(r.body + r.section)).map((r) => (r.body + r.section).match(/.{60}todo.{60}/i)?.[0]));
}
const FILE = { tool: "file_tasks", args: { tasks: [{ title: "A", details: "Fix A." }, { title: "B", details: "Fix B." }] } };
const bash = (command, extra = {}) => ({ tool: "bash", args: { command, description: "x" }, ...extra });
const script = (list) => { let k = 0; return () => list[Math.min(k++, list.length - 1)]; };
const FIN = (id) => ({ tool: "finish_task", args: { id, handoff: "HANDOFF", report: "REPORT" } });
const S = {
  async single() {
    const c = setup("single"); reply = script([bash("echo early"), { tool: "start_single_task" }, bash("echo ran > ran.txt"), FILE, FIN(1), { tool: "list_tasks" }, { text: "Done." }]);
    const r = await run(c, "Fix the login loop."); const st = state(c, r.sid);
    check("the first request: no task-list tool, no todowrite, no subagent tool; the two start tools and the rest are there", eq(has(agents()[0], [...SIX, "todowrite", "task"]), []) && eq(has(agents()[0], [...START, "bash", "read", "edit", "webfetch"]), [...START, "bash", "read", "edit", "webfetch"]), agents()[0].tools);
    check("the tool list is byte-identical in every request of the session", new Set(agents().map((x) => x.section)).size === 1 && agents().length === 7, [agents().length, new Set(agents().map((x) => x.section)).size]);
    check("a call before the choice is refused, start_single_task answers one line, the work runs", /^.*Not run: before anything else/.test(r.parts[0][1]) && r.parts[1][1] === ACK && fs.existsSync(path.join(c.ws, "ran.txt")), r.parts);
    check("each hidden tool called anyway: opencode runs nothing, the model reads the one line", eq(r.parts.slice(3).map((p) => p[0]), ["invalid", "invalid", "invalid"]) && r.parts.slice(3).every((p) => p[1] === INERT) && agents().slice(4).every((x) => x.last === INERT), r.parts.slice(3));
    check("no state change, no follow-up, no closing request", st.tasks.length === 1 && st.tasks[0].implicit && st.tasks[0].status === "open" && !st.started && !st.pending && st.final_pass === null && !events(c).some((e) => e.event === "followup") && !/All tasks are closed/.test(JSON.stringify(reqs)), st);
    reply = script([{ text: "Still done." }]); const n = agents().length; await run(c, "Continue please.", r.sid);
    check("a second process on the session: the same list, hidden", agents().length === n + 1 && agents()[n].section === agents()[0].section, agents()[n]?.tools);
    check("nothing is stored: no user message of the session carries a tools field", messages(c, r.sid).filter((m) => m.info.role === "user").every((m) => m.info.tools === undefined), "");
    common(c, [r.sid]);
  },
  async hiddenTodo() {
    const c = setup("hidden-todo"); reply = script([{ tool: "start_single_task" }, { tool: "todowrite", args: { todos: [] } }, { text: "Done." }]);
    const r = await run(c, "Fix the login loop.");
    check("todowrite called anyway: opencode's own 'unavailable tool', nothing written", r.parts[1][0] === "invalid" && /unavailable tool 'todowrite'/.test(r.parts[1][1]) && !events(c).some((e) => /todo/.test(e.event)), r.parts);
    check("the list never had it", agents().every((x) => !x.tools.includes("todowrite")), "");
  },
  async compactSingle() {
    const c = setup("compact-single"); reply = script([{ tool: "start_single_task" }, bash("echo 1", { ptok: 9000 }), bash("echo 2", { ptok: 9000 }), { text: "Done." }]);
    const r = await run(c, "Fix the login loop.");
    check("two compactions; the request after each is opencode's own continue turn, reworded", reqs.filter((x) => x.kind === "compaction").length === 2 && agents().filter((x) => /Continue with the task\./.test(x.last)).length === 2, reqs.map((x) => [x.kind, x.last.slice(0, 50)]));
    check("hidden in every request, the list byte-identical", agents().every((x) => eq(has(x, [...SIX, "todowrite"]), [])) && new Set(agents().map((x) => x.section)).size === 1, agents().map((x) => x.tools.join()));
    common(c, [r.sid]);
  },
  async multi() {
    const c = setup("multi"); reply = script([{ tool: "start_multi_task" }, FILE, bash("echo 1"), FIN(1), bash("echo 2", { ptok: 9000 }), bash("echo 3"), FIN(2), { text: "Summary." }]);
    const r = await run(c, "Fix A. Also fix B."); const a = agents();
    check("hidden at the first request, visible in the request after start_multi_task and in every later one", eq(has(a[0], SIX), []) && a.slice(1).every((x) => eq(has(x, SIX), SIX)), a.map((x) => has(x, SIX).length));
    check("its reply, as the model read it, has the instructions and all six full texts", /^Task list started\.\nCall file_tasks now/.test(a[1].last) && SIX.every((k) => a[1].last.includes(`\n- ${k}: `)) && a[1].last.includes("- file_tasks: Split the user's request into separate tasks"), a[1].last.slice(-300));
    check("their descriptions in the list are empty; todowrite never shown", SIX.every((k) => a[1].descs[k] === "") && a.every((x) => !x.tools.includes("todowrite")), "");
    check("the list changes once, when the task list starts", new Set(a.map((x) => x.section)).size === 2 && a[1].section === a[a.length - 1].section, a.map((x) => x.tools.length));
    check("a task boundary and a compaction inside task 2 happened; visible after both", reqs.some((x) => x.kind === "compaction") && events(c).some((e) => e.event === "boundary"), "");
    const st = state(c, r.sid); check("both tasks done, the closing request came", eq(st.tasks.map((t) => t.status), ["done", "done"]) && st.final_pass === "tool", st.tasks.map((t) => t.status));
    common(c, [r.sid]);
  },
  async driversTurn() {
    const c = setup("drivers-turn"); reply = script([{ tool: "start_multi_task" }, FILE, { text: "I stop here." }]);
    const r = await run(c, "Fix A. Also fix B."); let st = state(c, r.sid);
    check("the driver decided its own turn (a nudge)", st.pending && st.pending.kind === "nudge", st.pending);
    reply = script([FIN(1), FIN(2), { text: "Summary." }]); const n = agents().length; await run(c, st.pending.text, r.sid);
    check("a second process whose newest user message is the driver's own: the six visible, todowrite not", agents().slice(n).length === 3 && agents().slice(n).every((x) => eq(has(x, SIX), SIX) && !x.tools.includes("todowrite")) && /is still open/.test(agents()[n].last), agents().slice(n).map((x) => x.tools.join()));
    common(c, [r.sid]);
    const d = setup("drivers-turn-choice"); reqs = []; reply = script([{ text: "I will look into it." }]); const q = await run(d, "Fix the login loop."); st = state(d, q.sid);
    check("no choice: the driver's re-prompt (4.3-2's)", st.pending && st.pending.kind === "choice", st.pending);
    reply = script([{ tool: "start_single_task" }, { text: "Done." }]); await run(d, st.pending.text, q.sid);
    check("its turn: hidden, the list byte-identical", agents().length === 3 && agents().every((x) => eq(has(x, [...SIX, "todowrite"]), [])) && new Set(agents().map((x) => x.section)).size === 1, agents().map((x) => x.tools.join()));
    common(d, [q.sid]);
  },
  async subagent() {
    const c = setup("subagent", { task: true }); let kid = 0; const parent = script([{ tool: "start_multi_task" }, FILE, { tool: "task", args: { description: "c", prompt: "CHILD WORK", subagent_type: "general" } }, FIN(1), FIN(2), { text: "Summary." }]);
    reply = ({ b }) => (b.messages.some((m) => m.role === "user" && /CHILD WORK/.test(txt(m.content))) && !b.messages.some((m) => /Fix A\. Also/.test(txt(m.content))) ? (kid++ === 0 ? FILE : { text: "child done" }) : parent());
    const r = await run(c, "Fix A. Also fix B."); const kids = [...new Set(agents().map((x) => x.sid))].filter((s) => s !== r.sid);
    check("a real sub-agent ran under the session with the list started", kids.length === 1 && agents(kids[0]).length === 2, [kids, agents().length]);
    check("its requests carry none of the driver's tools, and no todowrite", agents(kids[0]).every((x) => eq(has(x, [...SIX, ...START, "todowrite"]), [])), agents(kids[0]).map((x) => x.tools.join()));
    check("a task-list tool it calls anyway changes nothing", state(c, kids[0]) === null && state(c, r.sid).tasks.length === 2, "");
    check("the parent's list is the same before and after it", eq(agents(r.sid).slice(1).map((x) => has(x, SIX).length), agents(r.sid).slice(1).map(() => 6)), "");
    common(c, [r.sid]);
  },
  async parallel() {
    const c = setup("parallel"); reply = script([{ calls: [{ tool: "start_multi_task" }, FILE] }, FILE, FIN(1), FIN(2), { text: "Summary." }]);
    const r = await run(c, "Fix A. Also fix B."); const st = state(c, r.sid);
    check("start_multi_task and file_tasks in one response: the second gets one line and no strike; filing works at the next step", r.parts.some((p) => p[1] === NEXT) && st.file_first.failed === 0 && st.file_first.blocked === 0 && eq(st.tasks.map((t) => t.status), ["done", "done"]), [r.parts.map((p) => [p[0], p[1].slice(0, 60)]), st.file_first]);
    common(c, [r.sid]);
  },
  async cancelled() {
    const c = setup("cancelled"); reply = script([{ tool: "start_multi_task" }, bash("echo 1"), bash("echo 1"), bash("echo 1"), bash("echo 1"), { text: "Done." }]);
    const r = await run(c, "Fix A. Also fix B.");
    check("a list cancelled after three refusals: hidden again from the next request", eq(agents().map((x) => has(x, SIX).length), [0, 6, 6, 6, 0, 0]) && events(c).some((e) => e.event === "list-cancelled"), agents().map((x) => has(x, SIX).length));
    common(c, [r.sid]);
  },
  async serve() {
    const c = setup("serve"); const n = (b, t) => b.messages.filter((m) => m.tool_calls).flatMap((m) => m.tool_calls).filter((x) => x.function.name === t).length;
    reply = ({ b }) => { const s = b.messages.filter((m) => m.role === "user").map((m) => txt(m.content)).join(" "); if (/SOLO/.test(s)) return n(b, "start_single_task") || /CHILD/.test(s) ? { text: "s" } : { tool: "start_single_task" }; return !n(b, "start_multi_task") ? { tool: "start_multi_task" } : !n(b, "file_tasks") ? FILE : n(b, "finish_task") < 2 ? FIN(n(b, "finish_task") + 1) : { text: "m" }; };
    const sv = spawn(OC, ["serve", "--port", "18010", "--hostname", "127.0.0.1"], { cwd: c.ws, env: c.env, stdio: "ignore" });
    const api = async (m, p, b) => { const x = await fetch("http://127.0.0.1:18010" + p + "?directory=" + encodeURIComponent(c.ws), { method: m, headers: { "content-type": "application/json" }, body: b && JSON.stringify(b), signal: AbortSignal.timeout(30000) }); const t = await x.text(); return t ? JSON.parse(t) : null; };
    for (let i = 0; i < 80; i++) { try { await api("GET", "/session"); break; } catch { await sleep(250); } }
    const A = await api("POST", "/session", {}), B = await api("POST", "/session", {}), pr = (id, t) => api("POST", `/session/${id}/message`, { model: { providerID: "mock", modelID: "m" }, parts: [{ type: "text", text: t }] });
    await Promise.all([pr(A.id, "Fix A. Also fix B."), pr(B.id, "SOLO please")]); await sleep(1500); await pr(B.id, "SOLO more"); const K = await api("POST", "/session", { parentID: A.id }); await pr(K.id, "SOLO CHILD"); await sleep(800); sv.kill("SIGTERM"); await sleep(500);
    check("two sessions at once in one server: the started one shows the six, the single one never does", agents(A.id).slice(1).every((x) => eq(has(x, SIX), SIX)) && agents(B.id).length >= 3 && agents(B.id).every((x) => eq(has(x, [...SIX, "todowrite"]), [])), { A: agents(A.id).map((x) => has(x, SIX).length), B: agents(B.id).map((x) => has(x, SIX).length) });
    check("a child session made over HTTP: none of the driver's tools", agents(K.id).length >= 1 && agents(K.id).every((x) => eq(has(x, [...SIX, ...START, "todowrite"]), [])), agents(K.id).map((x) => x.tools.join()));
    common(c, [B.id]);
  },
};
// ---- 0.4.4-c2: the closing request in two turns ----
const STEP1 = (n) => `All tasks are closed (${n}).\nWhich requirement or example of the original request is not covered yet? Re-read the request (it is in the task context), check each one against the changes, and fix any gap you find. If there is none, answer "none".`;
const STEP2 = "Run the project's full test suite (and any build or lint step, or the closest equivalent) once, and fix anything the changes broke. Then give your final summary for the user: build it from the tasks' reports in the task context, brought up to date with anything found or changed since.";
const closing = (c) => events(c).filter((e) => /^closing-step-/.test(e.event)).map((e) => `${e.event}:${e.via}`);
const unq = (t) => (t.length >= 2 && t.startsWith('"') && t.endsWith('"') ? t.slice(1, -1).replace(/\\"/g, '"') : t).trim();
const typed = (c, sid) => messages(c, sid).filter((m) => m.info.role === "user").map((m) => unq(m.parts.filter((p) => p.type === "text" && !p.synthetic).map((p) => p.text).join("").trim())).filter(Boolean);
async function drive(c, sid) { const kinds = []; for (let i = 0; i < 8; i++) { const p = (state(c, sid) || {}).pending; if (!p) break; kinds.push(p.kind); await run(c, p.text, sid); } return kinds; }
const inView = (r, t) => r.body.includes(JSON.stringify(t).slice(1, -1));
const DONE2 = ["closing-step-1:tool", "closing-step-2:followup"];
function pairChecks(c, sid, label) {
  const a = agents(sid), i1 = a.findIndex((r) => inView(r, STEP1("2 done"))), i2 = a.findIndex((r) => inView(r, STEP2) || r.body.includes(STEP2.slice(0, 60)));
  check(`${label}: step 1 reached the model before step 2, each in a message of its own`, i1 > 0 && i2 > i1 && typed(c, sid).filter((t) => t === STEP2).length === 1 && typed(c, sid).every((t) => !(t.includes("Which requirement") && t.includes("full test suite"))) && !a.slice(0, i2).some((r) => r.body.includes(STEP2.slice(0, 60))), { i1, i2, typed: typed(c, sid).map((t) => t.slice(0, 60)) });
  check(`${label}: one step 1, one step 2, nothing after`, eq(closing(c), DONE2) && !state(c, sid).pending && state(c, sid).closing.step === 2, [closing(c), state(c, sid).pending]);
}
Object.assign(S, {
  async closing() {
    const c = setup("closing"); reply = script([{ tool: "start_multi_task" }, FILE, FIN(1), FIN(2), { text: "none" }, bash("echo tests"), { text: "Summary." }]);
    const r = await run(c, "Fix A. Also fix B."); const n = agents(r.sid).length;
    check("the run ends on step 1's answer; step 2 is waiting, not sent yet", eq(closing(c), DONE2) && state(c, r.sid).pending.text === STEP2 && n === 5, [closing(c), n]);
    check("step 1 is the finish_task result and opens the closing view; no mention of tests or a summary in it", inView(agents(r.sid)[4], STEP1("2 done")) && !/test|summary/i.test(STEP1("2 done")), agents(r.sid)[4].body.slice(-300));
    const kinds = await drive(c, r.sid);
    check("then one more turn: step 2; the reports are in the task context for it", eq(kinds, ["closing-2"]) && /REPORT/.test(agents(r.sid)[n].sys) && unq(agents(r.sid)[n].last) === STEP2, [kinds, agents(r.sid)[n].last.slice(0, 80)]);
    pairChecks(c, r.sid, "closing"); common(c, [r.sid]);
    const tok = [STEP1("2 done").length, STEP2.length]; console.log("        characters:", JSON.stringify(tok));
  },
  async closingQuestion() {
    const c = setup("closing-question"); reply = script([{ tool: "start_multi_task" }, FILE, FIN(1), FIN(2), { text: "Should I also rename the helper?" }, { text: "Summary." }]);
    const r = await run(c, "Fix A. Also fix B."); const kinds = await drive(c, r.sid);
    check("a question as step 1's answer is not answered: step 2 is next", eq(kinds, ["closing-2"]), kinds); pairChecks(c, r.sid, "question");
  },
  async closingResume() {
    const c = setup("closing-resume"); reply = script([{ tool: "start_multi_task" }, FILE, FIN(1), FIN(2), { text: "none" }, { text: "Summary." }]);
    hang = (b) => b.messages.some((m) => /Which requirement/.test(txt(m.content)));                    // the process dies while step 1 is being answered
    const r = await run(c, "Fix A. Also fix B.", undefined, 9000); hang = null;
    check("killed during step 1: the state has it, step 2 not decided", eq(closing(c), ["closing-step-1:tool"]) && state(c, r.sid).closing.step === 1 && !state(c, r.sid).pending, [closing(c), reqs.some((x) => x.kind === "hung")]);
    await run(c, "Please continue.", r.sid); check("another process, a continue text: its normal stop decides step 2", state(c, r.sid).pending && state(c, r.sid).pending.kind === "closing-2", closing(c));
    check("a third process delivers it", eq(await drive(c, r.sid), ["closing-2"]), closing(c));
    check("once each, nothing after", eq(closing(c), DONE2) && typed(c, r.sid).filter((t) => t === STEP2).length === 1 && !state(c, r.sid).pending, [closing(c), typed(c, r.sid).map((t) => t.slice(0, 40))]);
  },
  async closingCompact() {
    const c = setup("closing-compact"); reply = script([{ tool: "start_multi_task" }, FILE, FIN(1), FIN(2), bash("echo check", { ptok: 9000 }), { text: "none" }, bash("echo tests", { ptok: 9000 }), { text: "Summary." }]);
    const r = await run(c, "Fix A. Also fix B."); check("a compaction inside step 1: step 2 decided after it, at the stop", reqs.filter((x) => x.kind === "compaction").length === 1 && state(c, r.sid).pending?.kind === "closing-2", closing(c));
    const kinds = await drive(c, r.sid); check("a compaction inside step 2 too: no further turn", eq(kinds, ["closing-2"]) && reqs.filter((x) => x.kind === "compaction").length === 2, kinds); pairChecks(c, r.sid, "compaction"); common(c, [r.sid]);
    const ag = agents(r.sid), f = ag.findIndex((x) => inView(x, STEP1("2 done"))), comp = reqs.filter((x) => x.kind === "compaction").map((x) => reqs.indexOf(x)), g = ag.filter((x) => reqs.indexOf(x) > comp[0] && reqs.indexOf(x) < comp[1]), z = ag.filter((x) => reqs.indexOf(x) > comp[1]);
    check("after the compaction inside step 1 the view still opens with step 1", f > 0 && g.length >= 1 && g.every((x) => inView(x, STEP1("2 done"))), g.map((x) => x.body.slice(-400)));
    check("after the compaction inside step 2 it opens with step 2, and step 1 is gone", z.length >= 1 && z.every((x) => inView(x, `All tasks are closed (2 done).\n${STEP2}`) && !/Which requirement/.test(x.body)), z.map((x) => x.body.slice(-500)));
  },
  // how opencode itself reports a reply that did not end by the model stopping
  async closingCapped() {
    for (const [label, bad, wait] of [["length", { text: "Checking the first req", finish: "length" }, ["closing-wait:length"]], ["content filter", { text: "Chec", finish: "content_filter" }, ["idle-skipped:ContentFilterError"]], ["provider error", { http: 400 }, ["idle-skipped:APIError"]]]) {
      const c = setup("closing-capped-" + label.replace(" ", "-")); reply = script([{ tool: "start_multi_task" }, FILE, FIN(1), FIN(2), bad, { text: "none" }, { text: "Summary." }]);
      const why = () => events(c).filter((e) => /^(closing-wait|idle-skipped)$/.test(e.event)).map((e) => `${e.event}:${e.finish || e.reason}`);
      const r = await run(c, "Fix A. Also fix B.");
      const fin = messages(c, r.sid).filter((m) => m.info.role === "assistant").map((m) => m.info.finish || (m.info.error ? "error:" + m.info.error.name : "?")).slice(-1);
      check(`${label}: step 1 cut short (opencode recorded ${fin}): step 2 is not sent`, eq(closing(c), ["closing-step-1:tool"]) && !state(c, r.sid).pending, [fin, closing(c), state(c, r.sid).pending]);
      check(`${label}: the log says why`, eq(why(), wait), why());
      await run(c, "Please continue.", r.sid);
      check(`${label}: the next normal stop brings it, once`, eq(await drive(c, r.sid), ["closing-2"]) && eq(closing(c), DONE2), closing(c));
    }
  },
  async closingAside() {
    const c = setup("closing-aside"); reply = ({ last }) => ({ text: /still open/.test(last) ? "I stop." : "I stop here." }); const first = script([{ tool: "start_multi_task" }, { tool: "file_tasks", args: { tasks: [{ title: "A", details: "Fix A." }] } }, { text: "I stop." }]); let k = 0; reply = () => (k++ < 3 ? first() : { text: "none" });
    const r = await run(c, "Fix A. Also fix B."); const kinds = await drive(c, r.sid);
    check("the last task set aside: two nudges, then step 1 and step 2 as turns of their own", eq(kinds, ["nudge", "nudge", "closing-1", "closing-2"]) && eq(closing(c), ["closing-step-1:followup", "closing-step-2:followup"]) && !state(c, r.sid).pending, [kinds, closing(c)]);
  },
  async closingServe() {
    const c = setup("closing-serve"); const n = (b, t) => b.messages.filter((m) => m.tool_calls).flatMap((m) => m.tool_calls).filter((x) => x.function.name === t).length; let fin = 0;
    reply = ({ b, last }) => (/full test suite/.test(last) ? { text: "Summary." } : /Which requirement/.test(b.messages.map((m) => txt(m.content)).join(" ")) ? { text: "none" } : !fin && !n(b, "start_multi_task") ? { tool: "start_multi_task" } : !fin && !n(b, "file_tasks") ? FILE : ++fin <= 2 ? FIN(fin) : { text: "?" });
    const sv = spawn(OC, ["serve", "--port", "18011", "--hostname", "127.0.0.1"], { cwd: c.ws, env: c.env, stdio: "ignore" }); const api = async (m, p, b) => { const x = await fetch("http://127.0.0.1:18011" + p + "?directory=" + encodeURIComponent(c.ws), { method: m, headers: { "content-type": "application/json" }, body: b && JSON.stringify(b), signal: AbortSignal.timeout(30000) }); const t = await x.text(); return t ? JSON.parse(t) : null; };
    for (let i = 0; i < 80; i++) { try { await api("GET", "/session"); break; } catch { await sleep(250); } }
    const A = await api("POST", "/session", {}); await api("POST", `/session/${A.id}/message`, { model: { providerID: "mock", modelID: "m" }, parts: [{ type: "text", text: "Fix A. Also fix B." }] }); await sleep(3500); sv.kill("SIGTERM"); await sleep(500);
    check("in a server the plugin sends step 2 itself, once, after step 1's answer", eq(closing(c), DONE2) && events(c).filter((e) => e.event === "sent").length === 1 && typed(c, A.id).filter((t) => t === STEP2).length === 1 && !state(c, A.id).pending, [closing(c), typed(c, A.id).map((t) => t.slice(0, 50))]);
  },
});
// ---- 0.4.4-cb (candidate B): the plan line, one short closing message, singleCheck ----
const B2 = { todoBeforeWrite: false };   // 0.4.4-cb3: these check candidate B / B2 at their values
const PLAN = "Noted: work on the request as one task.";
const CLOSE1 = (n) => `All tasks are closed (${n}).\nRun the project's tests once and fix what your changes broke. Then give your final summary, built from the tasks' reports.`;
const CHECK1 = "One last check: compare each requirement of the request with your changes. Fix only a gap you find and make no other changes, then give your final message.";
const fus = (c) => events(c).filter((e) => e.event === "followup").map((e) => e.kind);
Object.assign(S, {
  async cbSingle() {
    const c = setup("cb-single", { opts: B2 }); reply = script([{ tool: "start_single_task" }, bash("echo a"), { text: "Done." }, { text: "extra" }]);
    const r = await run(c, "Fix A."); const a = agents(r.sid);
    check("the plan line is start_single_task's reply; the next call runs; nothing more is asked", inView(a[1], PLAN) && !/Not run:/.test(a[2].body) && a.length === 3 && eq(await drive(c, r.sid), []) && eq(fus(c), []), [a.length, a[1].body.slice(-250)]);
    check("no todowrite, no closing, no check", a.every((x) => !x.tools.includes("todowrite") && !/All tasks are closed|One last check/.test(x.body)), a.map((x) => x.tools.length)); common(c, [r.sid]);
  },
  async cbMulti() {
    const c = setup("cb-multi", { opts: B2 }); reply = script([{ tool: "start_multi_task" }, FILE, FIN(1), FIN(2), bash("echo tests"), { text: "Summary." }, { text: "extra" }]);
    const r = await run(c, "Fix A. Also fix B."); const a = agents(r.sid), n = a.length;
    check("one closing message, in the view after the last task closed; the reports are in the task context; the run ends on the summary", inView(a[4], CLOSE1("2 done")) && /REPORT/.test(a[4].sys) && n === 6 && !a.slice(0, 4).some((x) => x.body.includes("fix what your changes broke")), [n, a[4].body.slice(-300)]);
    check("it stays in the view of the closing, once; no second step, no other follow-up", inView(a[5], CLOSE1("2 done")) && a[5].body.split("fix what your changes broke").length === 2 && eq(await drive(c, r.sid), []) && eq(fus(c), []) && eq(closing(c), []), [fus(c), closing(c)]);
    check("neither of c2's steps nor 4.3-2's message", a.every((x) => !/Which requirement or example|As a last step, re-read/.test(x.body)), n); common(c, [r.sid]);
  },
  async cbMultiCompact() {
    const c = setup("cb-multi-compact", { opts: B2 }); reply = script([{ tool: "start_multi_task" }, FILE, FIN(1), FIN(2), bash("echo check", { ptok: 9000 }), { text: "Summary." }, { text: "extra" }]);
    const r = await run(c, "Fix A. Also fix B."); const a = agents(r.sid), z = a[a.length - 1];
    check("a compaction inside the closing: the view still opens with the one message; nothing sent after it", reqs.filter((x) => x.kind === "compaction").length === 1 && inView(z, CLOSE1("2 done")) && eq(await drive(c, r.sid), []), z.body.slice(-400));
  },
  async cbAside() {
    const c = setup("cb-aside", { opts: B2 }); const first = script([{ tool: "start_multi_task" }, { tool: "file_tasks", args: { tasks: [{ title: "A", details: "Fix A." }] } }, { text: "I stop." }]); let k = 0; reply = () => (k++ < 3 ? first() : { text: "Summary." });
    const r = await run(c, "Fix A. Also fix B."); const ks = await drive(c, r.sid);
    check("the last task set aside: two nudges, then the one message as a turn, then nothing", eq(ks, ["nudge", "nudge", "final"]) && typed(c, r.sid).filter((t) => t.endsWith(CLOSE1("0 done, 1 set aside unfinished"))).length === 1, [ks, typed(c, r.sid).map((t) => t.slice(-80))]);
  },
  async cbCheck() {
    const c = setup("cb-check", { opts: { ...B2, singleCheck: true } }); reply = script([{ tool: "start_single_task" }, bash("echo a"), { text: "Done." }, { text: "Nothing missing. Done." }, { text: "extra" }]);
    const r = await run(c, "Fix A."); const ks = await drive(c, r.sid); await run(c, "Please continue.", r.sid); const more = await drive(c, r.sid);
    check("singleCheck: one check as a turn of its own after the final message, none after that (three processes)", eq(ks, ["single-check"]) && eq(more, []) && typed(c, r.sid).filter((t) => t === CHECK1).length === 1, [ks, more, typed(c, r.sid)]);
    const m = setup("cb-check-multi", { opts: { ...B2, singleCheck: true } }); reply = script([{ tool: "start_multi_task" }, FILE, FIN(1), FIN(2), { text: "Summary." }, { text: "extra" }]);
    const q = await run(m, "Fix A. Also fix B."); check("singleCheck on a task list: only the closing message", eq(await drive(m, q.sid), []) && eq(fus(m), []), fus(m)); common(c, [r.sid]);
  },
  async cbCheckCapped() {
    const c = setup("cb-check-capped", { opts: { ...B2, singleCheck: true } }); reply = script([{ tool: "start_single_task" }, { text: "Do", finish: "length" }, { text: "Done." }, { text: "Done." }, { text: "extra" }]);
    const r = await run(c, "Fix A."); check("singleCheck: a reply cut by the output limit does not bring it", eq(fus(c), []) && !(state(c, r.sid).pending), fus(c));
    await run(c, "Please continue.", r.sid); check("the next normal stop does, once", eq(await drive(c, r.sid), ["single-check"]) && eq(fus(c), ["single-check"]), fus(c));
  },
  async cbCheckResume() {
    const c = setup("cb-check-resume", { opts: { ...B2, singleCheck: true } }); reply = script([{ tool: "start_single_task" }, { text: "Done." }, { text: "Done." }, { text: "extra" }]);
    const r = await run(c, "Fix A."); check("decided at the stop", state(c, r.sid).pending?.kind === "single-check", state(c, r.sid).pending);
    hang = (b) => /One last check/.test(txt(b.messages[b.messages.length - 1].content)); await run(c, state(c, r.sid).pending.text, r.sid, 9000); hang = null;   // the process dies while it is answered
    await run(c, "Please continue.", r.sid); check("killed while answering it: not sent again", eq(await drive(c, r.sid), []) && eq(fus(c), ["single-check"]) && typed(c, r.sid).filter((t) => t === CHECK1).length === 1, [fus(c), typed(c, r.sid)]);
  },
  async cbServe() {
    const c = setup("cb-serve", { opts: { ...B2, singleCheck: true } });
    reply = ({ b, last }) => (/One last check/.test(last) ? { text: "Done, checked." } : b.messages.some((m) => m.tool_calls) ? { text: "Done." } : { tool: "start_single_task" });
    const sv = spawn(OC, ["serve", "--port", "18012", "--hostname", "127.0.0.1"], { cwd: c.ws, env: c.env, stdio: "ignore" }); const api = async (m, p, b) => { const x = await fetch("http://127.0.0.1:18012" + p + "?directory=" + encodeURIComponent(c.ws), { method: m, headers: { "content-type": "application/json" }, body: b && JSON.stringify(b), signal: AbortSignal.timeout(30000) }); const t = await x.text(); return t ? JSON.parse(t) : null; };
    for (let i = 0; i < 80; i++) { try { await api("GET", "/session"); break; } catch { await sleep(250); } }
    const A = await api("POST", "/session", {}); await api("POST", `/session/${A.id}/message`, { model: { providerID: "mock", modelID: "m" }, parts: [{ type: "text", text: "Fix A." }] }); await sleep(3500); sv.kill("SIGTERM"); await sleep(500);
    check("in a server the plugin sends the check itself, once", eq(fus(c), ["single-check"]) && typed(c, A.id).filter((t) => t === CHECK1).length === 1 && !state(c, A.id).pending, [fus(c), typed(c, A.id)]);
  },
});
// ---- 0.4.4-cb3 (candidate B3): a step list for the task before its first change, todowrite shown, 0.4.3-2's step lists ----
const REFUSED = "Not run: before your first change, write a short step list for this task with todowrite.";
const B3 = { investigateFirst: false };   // 0.4.4-cb4: these check B3 (cb3 / cb3.1) at its values
const STEPS_TASK = "For a task with several steps, start a short step list for it in the todo list (todowrite), replacing any earlier items, and update it as you go.";
const LIST = (...items) => ({ tool: "todowrite", args: { todos: items.map(([content, status]) => ({ content, status, priority: "high" })) } });
const READ = (f) => ({ tool: "read", args: { filePath: f } });
const EDIT = (f, a, b) => ({ tool: "edit", args: { filePath: f, oldString: a, newString: b } });
const WRITE = (f, content) => ({ tool: "write", args: { filePath: f, content } });
const errOf = (r, tool, k = 0) => (r.parts.filter((p) => p[0] === tool)[k] || [])[1] || "";
const gate = (c) => events(c).filter((e) => e.gate === "write").map((e) => `${e.event}:${e.task}:${e.outcome || e.tool}`);
function sentAsLogged(c, sid) {
  check("one system message per request; nothing hidden got through; no plugin error", agents().every((r) => r.nsys === 1) && !events(c).some((e) => e.event === "error" || e.event === "hide-failed"), events(c).filter((e) => /error|hide-failed/.test(e.event)));
  const logged = events(c).filter((e) => e.event === "tools" && e.session === sid).map((e) => e.visible), sent = agents(sid).map((r) => [...r.tools].sort());
  check(`the event log names the tools really sent, step by step (${sent.length} requests)`, sent.length > 0 && eq(logged, sent), { logged: logged.map((l) => l.join()), sent: sent.map((l) => l.join()) });
}
Object.assign(S, {
  async cb3Single() {
    const c = setup("cb3-single", { opts: B3 });
    reply = script([{ tool: "start_single_task" }, READ("a.txt"), bash("echo looked"), EDIT("a.txt", "x", "y"), LIST(["fix a.txt", "in_progress"], ["check it", "pending"]), EDIT("a.txt", "x", "y"), LIST(["fix a.txt", "completed"], ["check it", "completed"]), { text: "Done." }, { text: "extra" }]);
    const r = await run(c, "Fix A."); const a = agents(r.sid);
    check("todowrite in every request's list; start_single_task's reply is B2's", a.every((x) => x.tools.includes("todowrite")) && inView(a[1], PLAN), a.map((x) => x.tools.includes("todowrite")));
    check("read and bash ran before any list; the first edit was refused with the text, as that call's result", !/Not run/.test(errOf(r, "read")) && !/Not run/.test(errOf(r, "bash")) && errOf(r, "edit", 0) === REFUSED, r.parts);
    check("todowrite ran, then the same edit ran and changed the file", fs.readFileSync(path.join(c.ws, "a.txt"), "utf8") === "y\n" && !/Not run/.test(errOf(r, "edit", 1)) && !/error/i.test(errOf(r, "todowrite")), [fs.readFileSync(path.join(c.ws, "a.txt"), "utf8"), r.parts]);
    check("the gate's events: one refusal, then written; the list completed, so no end check", eq(gate(c), ["todo-refused:1:edit", "todo-first:1:written"]) && eq(await drive(c, r.sid), []) && eq(fus(c), []), [gate(c), fus(c)]);
    sentAsLogged(c, r.sid);
  },
  async cb3Escape() {
    const c = setup("cb3-escape", { opts: B3 }); reply = script([{ tool: "start_single_task" }, WRITE("b.txt", "one\n"), WRITE("b.txt", "two\n"), WRITE("b.txt", "three\n"), { text: "Done." }, { text: "extra" }]);
    const r = await run(c, "Add b.txt."); 
    check("two refusals, the third step's write runs (todo_skipped)", errOf(r, "write", 0) === REFUSED && errOf(r, "write", 1) === REFUSED && fs.readFileSync(path.join(c.ws, "b.txt"), "utf8") === "three\n" && eq(gate(c), ["todo-refused:1:write", "todo-refused:1:write", "todo-first:1:skipped"]), [gate(c), r.parts]);
    sentAsLogged(c, r.sid);
  },
  async cb3Multi() {
    const c = setup("cb3-multi", { opts: B3 });
    reply = script([{ tool: "start_multi_task" }, FILE, READ("a.txt"), EDIT("a.txt", "x", "y"), LIST(["fix A", "in_progress"]), EDIT("a.txt", "x", "y"), FIN(1), WRITE("b.txt", "B\n"), LIST(["fix B", "in_progress"]), WRITE("b.txt", "B\n"), FIN(2), bash("echo tests"), { text: "Summary." }, { text: "extra" }]);
    const r = await run(c, "Fix A. Also fix B."); const a = agents(r.sid);
    check("todowrite in every request's list; the six from the request after start_multi_task", a.every((x) => x.tools.includes("todowrite")) && eq(has(a[0], SIX), []) && a.slice(1).every((x) => eq(has(x, SIX), SIX)), a.map((x) => [x.tools.includes("todowrite"), has(x, SIX).length]));
    check("each task's context has the step-list line", a.some((x) => /The current task is task 1/.test(x.sys) && x.sys.includes(STEPS_TASK)) && a.some((x) => /The current task is task 2/.test(x.sys) && x.sys.includes(STEPS_TASK)), "");
    check("task 1: the edit refused, then after its list it ran; task 2: its write refused although task 1's list is there, then after its own list it ran", errOf(r, "edit", 0) === REFUSED && !/Not run/.test(errOf(r, "edit", 1)) && errOf(r, "write", 0) === REFUSED && !/Not run/.test(errOf(r, "write", 1)) && fs.readFileSync(path.join(c.ws, "a.txt"), "utf8") === "y\n" && fs.readFileSync(path.join(c.ws, "b.txt"), "utf8") === "B\n", r.parts);
    const st = state(c, r.sid);
    check("each task kept its own list and gate; both done, the one closing message", eq(gate(c), ["todo-refused:1:edit", "todo-first:1:written", "todo-refused:2:write", "todo-first:2:written"]) && eq(st.tasks.map((t) => [t.status, (t.steps || []).length, t.write_gate.outcome]), [["done", 1, "written"], ["done", 1, "written"]]) && st.final_pass === "tool" && eq(await drive(c, r.sid), []), [gate(c), st.tasks.map((t) => [t.status, t.steps, t.write_gate])]);
    sentAsLogged(c, r.sid);
  },
});
// ---- 0.4.4-cb3.1: a bash command that changes a file is a write too (Inkling writes through bash) ----
const PYW = (f, a, b) => bash(`python3 - <<'EOF'\np = '${f}'\ns = open(p).read()\nopen(p, 'w').write(s.replace('${a}', '${b}'))\nEOF`);
Object.assign(S, {
  async cb31Bash() {
    const c = setup("cb31-bash", { opts: B3 });
    reply = script([{ tool: "start_single_task" }, bash("cat a.txt && grep -n x a.txt && python3 - <<'EOF'\nprint(open('a.txt').read())\nEOF"), PYW("a.txt", "x", "y"), bash("sed -i 's/x/z/' a.txt"),
                    LIST(["fix a.txt", "in_progress"]), PYW("a.txt", "x", "y"), bash("echo done > /tmp/opencode-e2e-cb31.txt"), LIST(["fix a.txt", "completed"]), { text: "Done." }, { text: "extra" }]);
    const r = await run(c, "Fix A."); const b = r.parts.filter((p) => p[0] === "bash").map((p) => p[1]);
    check("the read-only bash (cat, grep, a python heredoc that only reads) ran before any list", b.length === 5 && !/Not run/.test(b[0]), b);
    check("the python heredoc write and sed -i were refused with the gate's text, as the calls' results", b[1] === REFUSED && b[2] === REFUSED, b.slice(1, 3));
    check("after todowrite the same python write ran and changed the file; a /tmp write was never gated", !/Not run/.test(b[3]) && fs.readFileSync(path.join(c.ws, "a.txt"), "utf8") === "y\n" && !/Not run/.test(b[4]), [b, fs.readFileSync(path.join(c.ws, "a.txt"), "utf8")]);
    check("the gate's events name the bash reasons: two refusals, then written", eq(events(c).filter((e) => e.gate === "write").map((e) => `${e.event}:${e.outcome || e.tool}:${e.bash}`), ["todo-refused:bash:python3 script writes", "todo-refused:bash:sed -i", "todo-first:written:python3 script writes"]) && events(c)[0].features.includes("bash-write-gate"), events(c).filter((e) => e.gate));
    sentAsLogged(c, r.sid);
  },
  async cb31BashMulti() {
    const c = setup("cb31-bash-multi", { opts: B3 });
    reply = script([{ tool: "start_multi_task" }, FILE, bash("echo A > a.txt"), LIST(["fix A", "in_progress"]), bash("echo A > a.txt"), FIN(1), bash("cat > b.txt <<'EOF'\nB\nEOF"), LIST(["fix B", "in_progress"]), bash("cat > b.txt <<'EOF'\nB\nEOF"), FIN(2), bash("echo tests"), { text: "Summary." }, { text: "extra" }]);
    const r = await run(c, "Fix A. Also fix B."); const b = r.parts.filter((p) => p[0] === "bash").map((p) => p[1]);
    check("task 1: the redirect refused, then ran after its list; task 2: the heredoc write refused although task 1's list is there, then ran after its own", b[0] === REFUSED && !/Not run/.test(b[1]) && b[2] === REFUSED && !/Not run/.test(b[3]) && fs.readFileSync(path.join(c.ws, "a.txt"), "utf8") === "A\n" && fs.readFileSync(path.join(c.ws, "b.txt"), "utf8") === "B\n", b);
    check("per-task events", eq(gate(c), ["todo-refused:1:bash", "todo-first:1:written", "todo-refused:2:bash", "todo-first:2:written"]), gate(c));
    sentAsLogged(c, r.sid);
  },
});
// ---- 0.4.4-cb4 (candidate B4): the protocol up front, a refusal that says nothing was changed ----
const B4_SINGLE = "Noted: work on the request as one task. First investigate: read the code and, for a bug, work out the underlying cause, not just the symptom. When you understand it, write a short step list with todowrite. Reading and running commands is fine before that; file changes are refused until the list exists.";
const B4_STEPS = "First investigate this task: read the code and, for a bug, work out the underlying cause, not just the symptom. When you understand it, write a short step list for this task with todowrite. Reading and running commands is fine before that; file changes are refused until the list exists.";
const B4_REFUSED = "Not run, nothing was changed: first finish investigating (for a bug, its underlying cause), then write a short step list for this task with todowrite. File changes are accepted after that.";
Object.assign(S, {
  async cb4Single() {
    const c = setup("cb4-single", { opts: {} });
    reply = script([{ tool: "start_single_task" }, bash("grep -n x a.txt"), PYW("a.txt", "x", "y"), EDIT("a.txt", "x", "y"), LIST(["find the cause", "completed"], ["fix a.txt", "in_progress"]), PYW("a.txt", "x", "y"), { text: "Done." }, { text: "extra" }]);
    const r = await run(c, "Fix A."); const a = agents(r.sid), b = r.parts.filter((p) => p[0] === "bash").map((p) => p[1]);
    check("start_single_task's reply, as the model read it, is B2's plus the protocol", inView(a[1], B4_SINGLE), a[1].body.slice(-500));
    check("the bash write and the edit were refused with the new text; the read ran", !/Not run/.test(b[0]) && b[1] === B4_REFUSED && errOf(r, "edit", 0) === B4_REFUSED, [b, r.parts]);
    check("after the list the write ran and changed the file", !/Not run/.test(b[2]) && fs.readFileSync(path.join(c.ws, "a.txt"), "utf8") === "y\n" && events(c)[0].features.includes("investigate-first") && /^0\.4\.4[bc]$/.test(events(c)[0].version), [b, events(c)[0]]);
    sentAsLogged(c, r.sid);
  },
  async cb4Multi() {
    const c = setup("cb4-multi", { opts: {} });
    reply = script([{ tool: "start_multi_task" }, FILE, bash("echo A > a.txt"), LIST(["fix A", "in_progress"]), bash("echo A > a.txt"), FIN(1), WRITE("b.txt", "B\n"), LIST(["fix B", "in_progress"]), WRITE("b.txt", "B\n"), FIN(2), { text: "Summary." }, { text: "extra" }]);
    const r = await run(c, "Fix A. Also fix B."); const a = agents(r.sid);
    check("each filed task's context has the protocol line, not the old step-list line", a.some((x) => /The current task is task 1/.test(x.sys) && x.sys.includes(B4_STEPS)) && a.some((x) => /The current task is task 2/.test(x.sys) && x.sys.includes(B4_STEPS)) && a.every((x) => !x.sys.includes(STEPS_TASK)), "");
    check("task 1's bash write and task 2's write refused with the new text, each ran after its own list", errOf(r, "bash", 0) === B4_REFUSED && !/Not run/.test(errOf(r, "bash", 1)) && errOf(r, "write", 0) === B4_REFUSED && !/Not run/.test(errOf(r, "write", 1)), r.parts);
    sentAsLogged(c, r.sid);
  },
});
// ---- 0.4.4b: one closing edge-check turn after everything 0.4.4 does, when the request changed a file ----
const EDGE = "Are there any edge cases you might have missed in this implementation? Check them and fix any you find. If you find nothing, leave the code as it is and say so.";
Object.assign(S, {
  async v44bSingle() {
    const c = setup("v44b-single", { opts: { edgeCheck: true } });
    reply = script([{ tool: "start_single_task" }, bash("grep -n x a.txt"), LIST(["fix a.txt", "in_progress"]), EDIT("a.txt", "x", "y"), LIST(["fix a.txt", "completed"]), { text: "Done." }, EDIT("a.txt", "y", "z"), { text: "Checked: one edge case fixed." }, { text: "extra" }]);
    const r = await run(c, "Fix A."); const p0 = (state(c, r.sid) || {}).pending;
    check("after the final answer the edge check is pending, word for word", p0 && p0.kind === "edge-check" && p0.text === EDGE, p0);
    const kinds = await drive(c, r.sid);
    check("it went out once, as the session's last follow-up, and its edit ran", eq(kinds, ["edge-check"]) && !(state(c, r.sid) || {}).pending && fs.readFileSync(path.join(c.ws, "a.txt"), "utf8") === "z\n", [kinds, fs.readFileSync(path.join(c.ws, "a.txt"), "utf8")]);
    check("the model read the line as a user message; the events say so", typed(c, r.sid).includes(EDGE) && events(c).some((e) => e.event === "followup" && e.kind === "edge-check") && events(c)[0].features.includes("edge-check") && /^0\.4\.4[bc]$/.test(events(c)[0].version), typed(c, r.sid));
    sentAsLogged(c, r.sid);
  },
  async v44bQuestion() {
    const c = setup("v44b-question", { opts: { edgeCheck: true } });
    reply = script([{ tool: "start_single_task" }, bash("cat a.txt"), { text: "a.txt holds one line, x." }, { text: "extra" }]);
    const r = await run(c, "What is in a.txt?"); const kinds = await drive(c, r.sid);
    check("a request that changed nothing gets no edge check", eq(kinds, []) && !events(c).some((e) => e.kind === "edge-check"), kinds);
    sentAsLogged(c, r.sid);
  },
  async v44bMulti() {
    const c = setup("v44b-multi", { opts: { edgeCheck: true } });
    reply = script([{ tool: "start_multi_task" }, FILE, LIST(["fix A", "in_progress"]), bash("echo A > a.txt"), FIN(1), LIST(["fix B", "in_progress"]), WRITE("b.txt", "B\n"), FIN(2), bash("echo tests"), { text: "Summary." }, { text: "No edge cases found; the code is unchanged." }, { text: "extra" }]);
    const r = await run(c, "Fix A. Also fix B."); const kinds = await drive(c, r.sid);
    const a = agents(r.sid), iClose = a.findIndex((x) => x.body.includes("All tasks are closed")), iEdge = a.findIndex((x) => inView(x, EDGE));
    check("a task list: the edge check comes after the closing message, once", eq(kinds, ["edge-check"]) && iClose > 0 && iEdge > iClose, { kinds, iClose, iEdge });
    sentAsLogged(c, r.sid);
  },
});
// ---- 0.4.4c: the improvements line after the edge check; opencode's continue turn replaced by the last request ----
const IMPROVE = "Did you see any obvious candidates for easy improvements to the code you had your hands in? If so, propose them to the user as optional follow-up tasks.";
const STOP_ASK = "Continue if you have next steps, or stop and ask for clarification if you are unsure how to proceed.";
const V44C = { edgeCheck: true, improveCheck: true, continueLast: true };
Object.assign(S, {
  async v44cSingle() {
    const c = setup("v44c-single", { opts: V44C });
    reply = script([{ tool: "start_single_task" }, bash("grep -n x a.txt"), LIST(["fix a.txt", "in_progress"]), EDIT("a.txt", "x", "y"), LIST(["fix a.txt", "completed"]), { text: "Done." },
                    EDIT("a.txt", "y", "z"), { text: "Checked: one edge case fixed." }, { text: "1. Rename y. 2. Add a test. Both optional." }, { text: "extra" }]);
    const r = await run(c, "Fix A."); const kinds = await drive(c, r.sid);
    check("the edge check, then the improvements line, word for word; nothing after", eq(kinds, ["edge-check", "improve-check"]) && typed(c, r.sid).includes(IMPROVE) && !(state(c, r.sid) || {}).pending && events(c).some((e) => e.event === "closing-done"), [kinds, typed(c, r.sid)]);
    check("the version and the features", /^0\.4\.(4[cd]|5)$/.test(events(c)[0].version) && ["edge-check", "improve-check", "continue-last"].every((k) => events(c)[0].features.includes(k)), events(c)[0]);
    sentAsLogged(c, r.sid);
  },
  async v44cProposalsCompact() {
    const c = setup("v44c-proposals-compact", { opts: V44C });
    reply = script([{ tool: "start_single_task" }, LIST(["fix a.txt", "in_progress"]), EDIT("a.txt", "x", "y"), LIST(["fix a.txt", "completed"]), { text: "Done." },
                    { text: "No edge cases found; the code is unchanged." }, bash("cat a.txt", { ptok: 9000 }), { text: "1. Rename y. 2. Add a test. Both optional." }, { text: "extra" }]);
    const r = await run(c, "Fix A."); const kinds = await drive(c, r.sid);
    const comp = reqs.findIndex((x) => x.kind === "compaction"), after = reqs.slice(comp + 1).find((x) => x.kind === "agent");
    check("a compaction inside the improvements turn", eq(kinds, ["edge-check", "improve-check"]) && comp > 0 && reqs.slice(0, comp).some((x) => x.kind === "agent" && inView(x, IMPROVE)), [kinds, reqs.map((x) => [x.kind, x.last.slice(0, 40)])]);
    check("the request after it restates the improvements line (not the task) with the status-summary way out", !!after && after.last.includes(`Continue with the last request: "${IMPROVE}"`) && /give a short status summary instead/.test(after.last) && !/Fix A/.test(after.last), after && after.last);
    check("opencode's own continue text reached no request", agents().every((x) => !x.body.includes(STOP_ASK.slice(0, 40))), agents().filter((x) => x.body.includes(STOP_ASK.slice(0, 40))).map((x) => x.last.slice(0, 80)));
    check("the proposals turn changed nothing; the event log names the line it sent", fs.readFileSync(path.join(c.ws, "a.txt"), "utf8") === "y\n" && events(c).some((e) => e.event === "continue-line" && e.kind === "improve-check"), [fs.readFileSync(path.join(c.ws, "a.txt"), "utf8"), events(c).filter((e) => e.event === "continue-line")]);
    sentAsLogged(c, r.sid);
  },
});
const V45 = { edgeCheck: true, improveCheck: true, continueLast: true, multiTurnReset: true, directPath: true, dividerSplit: true, resumeFrame: true, collectedClose: true };
Object.assign(S, {
  async v45Collected() {
    const c = setup("v45-collected", { opts: V45 });
    reply = script([
      LIST(["fix A", "in_progress"]), EDIT("a.txt", "x", "y"), LIST(["fix A", "completed"]), FIN(1),
      LIST(["fix B", "in_progress"]), WRITE("b.txt", "B\n"), LIST(["fix B", "completed"]), FIN(2),
      { text: "Summary of A and B: both fixed and tested." },
      { text: "No edge cases found." },
      { text: "1. Add a helper for a.txt." },
      { text: "extra" },
    ]);
    const r = await run(c, "Fix A ~!@ Fix B"); const kinds = await drive(c, r.sid);
    const assts = messages(c, r.sid).filter((m) => m.info.role === "assistant");
    const lastText = (assts.at(-1)?.parts || []).filter((p) => p.type === "text").map((p) => p.text).join("\n");
    check("edge-check and improve-check both run", eq(kinds, ["edge-check", "improve-check"]), kinds);
    check("final assistant output collects ## Summary and ## Suggested improvements", lastText === "## Summary\nSummary of A and B: both fixed and tested.\n\n## Suggested improvements\n1. Add a helper for a.txt.", lastText);
    check("0.4.5 version + collected-close event", events(c)[0].version === "0.4.6" && events(c).some((e) => e.event === "collected-close"), events(c).map((e) => e.event));
    sentAsLogged(c, r.sid);
  },
});
for (const [name, f] of Object.entries(S)) { if (only.length && !only.includes(name)) continue; reqs = []; const t0 = Date.now(); console.log(`\n== ${name}`); try { await f(); } catch (e) { check("the scenario ran", false, String(e && e.stack || e)); } console.log(`   ${((Date.now() - t0) / 1000).toFixed(1)} s`); }
console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed"); srv.close(); process.exit(failed ? 1 : 0);
