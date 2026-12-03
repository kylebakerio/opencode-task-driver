// A content-aware OpenAI-compatible chat server for the end-to-end test: no GPU, no model, no network.
// Title requests get a title, summarizer requests (no tools) get a summary, and agent requests get whatever
// scenario.mjs decides from the request itself (the system prompt's task block, the last message).
// Every request is logged; GET /__log returns the log.
import http from "node:http";
import crypto from "node:crypto";
import { decide, decideEnforce, decideFocus, decideV4, decideV4Multi, decideV41, decideV42, decideV42Multi, decideV421, decideV421Deadlock, decideV421Single, decideV421Malformed, decideV422, decideV431, textOf } from "./scenario.mjs";

// what the task tools take, as opencode sent them to the model
const argsOf = (body, name) => { const t = (body.tools || []).find((x) => x.function && x.function.name === name); return t ? t.function.parameters : undefined; };
// the plugin's own block in the system prompt (opencode's prompt around it says what it says)
const pluginBlock = (sys) => (sys.match(/<task_(planning|list|context)>[\s\S]*?<\/task_\1>/) || [null])[0];

// the plugin's part of the summarizer's prompt (its lines have no blank line; opencode's own template is around it)
const pluginContext = (msgs) => {
  const t = msgs.map((m) => textOf(m.content)).find((x) => /This session keeps a task list outside the conversation/.test(x));
  return t ? t.slice(t.indexOf("This session keeps a task list outside the conversation")).split("\n\n")[0] : null;
};
// v4: the checklist ask (the anchor's part of the summarizer's prompt), from its first line to the end of that message
const anchorAsk = (msgs) => {
  const t = msgs.map((m) => textOf(m.content)).find((x) => x.includes("Additional requirement for this summary"));
  return t ? t.slice(t.indexOf("Additional requirement for this summary")) : null;
};
// what the model was shown besides the system prompt: role, text (or tool calls) of each message
const digest = (msgs, n = 400) => msgs.filter((m) => m.role !== "system").map((m) => {
  const d = { role: m.role, text: textOf(m.content).slice(0, n) };
  if (m.tool_calls) d.calls = m.tool_calls.map((c) => c.function.name + " " + c.function.arguments.slice(0, 200));
  return d;
});

// strict: reject (HTTP 500, as llama.cpp does) any request with a system message that is not the first message --
// what Qwen3.8 Flash-Next's chat template does ("System message must be at the beginning"); opencode then retries.
export function startMock(port, { scenario = "tasks", strict = false } = {}) {
  const log = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      if (req.method === "GET" && req.url.endsWith("/models")) return json(res, 200, { object: "list", data: [{ id: "mock-20k", object: "model" }] });
      if (req.method === "GET" && req.url === "/__log") return json(res, 200, log);
      let body = {};
      try { body = JSON.parse(raw || "{}"); } catch {}
      const msgs = body.messages || [];
      if (strict && msgs.some((m, i) => i > 0 && m.role === "system")) {
        log.push({ i: log.length, kind: "rejected", system_parts: msgs.filter((m) => m.role === "system").length, positions: msgs.map((m, i) => (m.role === "system" ? i : -1)).filter((i) => i >= 0) });
        return json(res, 500, { error: { code: 500, message: "Jinja Exception: System message must be at the beginning.", type: "server_error" } });
      }
      const system = msgs.filter((m) => m.role === "system").map((m) => textOf(m.content));
      const sysText = system.join("\n");
      let kind, reply;
      if (/You are a title generator/.test(sysText)) { kind = "title"; reply = { text: "Fix three problems" }; }
      else if (!body.tools || !body.tools.length) {
        kind = "compaction";
        const input = msgs.map((m) => textOf(m.content)).join("\n");
        // v4: asked for a checklist first, the scripted summarizer starts with one
        const list = /start the summary with a section "## Task checklist"/.test(input)
          ? (scenario === "v4" || scenario === "v4.2" ? "## Task checklist\n- [in progress] limit = 10 (config.txt now reads `limit = 10`)\n- [not started] the comment line above it\n\n" : "## Task checklist\n- [in progress] the current task\n\n") : "";
        reply = scenario === "v4" || scenario === "v4.2"
          ? { text: list + "## Objective\n- Raise the request limit in config.txt to 10 with a comment line above it.", ptok: 600 }
          : /covers only the current task \(task 2 of 3/.test(input)
          ? { text: list + "## Summary\nTask 2: started on the cache expiry (cache.txt holds a placeholder).", ptok: 600 }
          : { text: list + "## Summary\nWe filed three tasks and fixed config.txt (task 1); a note was recorded.", ptok: 600 };
      } else { kind = "agent"; reply = scenario === "enforce" ? decideEnforce(body) : scenario === "v4" ? decideV4(body) : scenario === "v4-multi" ? decideV4Multi(body, sysText) : scenario === "v4.1" ? decideV41(body, sysText) : scenario === "v4.2" ? decideV42(body) : scenario === "v4.2-multi" ? decideV42Multi(body, sysText) : scenario === "v4.2.1" ? decideV421(body, sysText) : scenario === "v4.2.1-deadlock" ? decideV421Deadlock(body, sysText) : scenario === "v4.2.1-single" ? decideV421Single(body, sysText) : scenario === "v4.2.1-malformed" ? decideV421Malformed(body, sysText) : scenario === "v4.2.2" ? decideV422(body, sysText) : scenario.startsWith("v4.3-2") ? decideV431(body, sysText, scenario.replace("v4.3-2", "v4.3-1")) : scenario.startsWith("v4.3-1") ? decideV431(body, sysText, scenario) : scenario.startsWith("focus") ? decideFocus(body, sysText, { edge: scenario === "focus-edge" }) : decide(body, sysText); }
      const v4 = scenario.startsWith("v4"), viewed = scenario.startsWith("focus") || v4;
      const last = msgs[msgs.length - 1] || {};
      log.push({
        i: log.length, kind, system_sha: crypto.createHash("sha256").update(JSON.stringify(system)).digest("hex").slice(0, 12),
        system_parts: system.length, current: (sysText.match(/(?:Current task: |The current task is task )(\d+) of (\d+)/) || [])[1] || (/<task_planning>/.test(sysText) ? "planning" : /tasks in this session's task list are closed|The tasks, all now closed:/.test(sysText) ? "closed" : null),
        last_role: last.role, last_text: textOf(last.content).slice(0, 300),
        task_tools: kind === "agent" ? (body.tools || []).some((t) => t.function && t.function.name === "file_tasks") : undefined,
        todowrite_tool: kind === "agent" ? (body.tools || []).some((t) => t.function && t.function.name === "todowrite") : undefined,
        compaction_has_tasklist: kind === "compaction" ? msgs.some((m) => /keeps a task list outside the conversation/.test(textOf(m.content))) : undefined,
        compaction_text: kind === "compaction" ? pluginContext(msgs) : undefined,
        compaction_input: kind === "compaction" && viewed ? msgs.map((m) => textOf(m.content)).join("\n") : undefined,
        anchor_ask: kind === "compaction" && v4 ? anchorAsk(msgs) : undefined,
        view: kind === "agent" && viewed ? digest(msgs, v4 ? 4000 : 400) : undefined,
        plugin_block: kind === "agent" ? pluginBlock(sysText) : undefined,
        tool_descs: kind === "agent" ? Object.fromEntries((body.tools || []).filter((t) => t.function).map((t) => [t.function.name, t.function.description])) : undefined,
        task_args: kind === "agent" && argsOf(body, "file_tasks") ? { file_tasks: argsOf(body, "file_tasks"), add_task: argsOf(body, "add_task"), finish_task: argsOf(body, "finish_task") } : undefined,
        reply: reply.tool ? { tool: reply.tool, args: reply.args, ...(reply.raw != null ? { raw: reply.raw } : {}), ...(reply.calls ? { calls: reply.calls.map((c) => c.tool) } : {}) } : { text: reply.text },
      });
      send(res, body, reply, log.length);
    });
  });
  return new Promise((resolve) => server.listen(port, "127.0.0.1", () => resolve({ server, log })));
}

function json(res, code, obj) {
  const b = Buffer.from(JSON.stringify(obj));
  res.writeHead(code, { "Content-Type": "application/json", "Content-Length": b.length }); res.end(b);
}

function send(res, body, item, n) {
  const id = "chatcmpl-" + crypto.randomBytes(6).toString("hex"), now = Math.floor(Date.now() / 1000);
  const pt = item.ptok || 1000;
  const usage = { prompt_tokens: pt, completion_tokens: 40, total_tokens: pt + 40 };
  let delta, finish;
  if (item.tool) {
    // v4.2.1: `calls` -- several tool calls in one response (made in parallel); `raw` -- the arguments exactly as written
    // (a malformed call: not JSON)
    const list = item.calls || [item];
    delta = { role: "assistant", content: null, tool_calls: list.map((c, i) => ({ index: i, id: `call_${n}_${i}`, type: "function", function: { name: c.tool, arguments: c.raw != null ? c.raw : JSON.stringify(c.args || {}) } })) };
    finish = "tool_calls";
  } else { delta = { role: "assistant", content: item.text || "" }; finish = "stop"; }
  if (!body.stream) return json(res, 200, { id, object: "chat.completion", created: now, model: body.model, choices: [{ index: 0, message: delta, finish_reason: finish }], usage });
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  const base = { id, object: "chat.completion.chunk", created: now, model: body.model };
  const w = (o) => res.write("data: " + JSON.stringify(o) + "\n\n");
  w({ ...base, choices: [{ index: 0, delta, finish_reason: null }] });
  w({ ...base, choices: [{ index: 0, delta: {}, finish_reason: finish }] });
  w({ ...base, choices: [], usage });
  res.end("data: [DONE]\n\n");
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.argv[2] || 18080), scenario = process.argv[3] || "tasks";   // node mock-llm.mjs [port] [focus|tasks|enforce] [strict]
  const strict = process.argv[4] === "strict";
  startMock(port, { scenario, strict }).then(() => console.log(`mock (${scenario}${strict ? ", strict" : ""}) on 127.0.0.1:${port}`));
}
