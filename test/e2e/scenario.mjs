// The scripted "model" for the end-to-end test. It reads what the plugin put in the request and behaves like a
// model that follows it -- except on task 2, where it keeps stopping without finishing (to exercise the nudges).
//   planning block            -> file_tasks (3 tasks, written out in full)
//   task 1                    -> bash (fix) -> task_note (reports 9000 prompt tokens: opencode compacts) -> finish_task
//                                (with a summary)
//   task 2                    -> bash (partial) -> stops with text, every time it is asked
//   task 3 (after move-on)    -> bash (fix) -> finish_task with no summary (its result asks for the final test run)
//   all closed                -> bash (run the checks) -> final text
export const REQUEST = [
  "There are three separate problems in this project:",
  "1. config.txt: the request limit is 5 but must be 10 (the line must read `limit = 10`). Requests over 5 fail with \"429 Too Many Requests\".",
  "2. The cache never expires: entries written to cache.txt stay forever; they must expire after 60 seconds.",
  "3. page.txt must contain the line `title: Home`; without it the home page shows \"Untitled\".",
  "Please fix all three.",
].join("\n");

export const TASKS = [
  { title: "Raise the request limit in config.txt", details: "config.txt sets the request limit to 5; it must be 10, and the line must read exactly `limit = 10`. Symptom: requests over 5 fail with \"429 Too Many Requests\"." },
  { title: "Make cache entries expire", details: "Entries written to cache.txt never expire and stay forever. They must expire after 60 seconds." },
  { title: "Add the home page title", details: "page.txt must contain the line `title: Home`. Without it the home page shows \"Untitled\"." },
];

export function textOf(c) {
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return c.map((x) => (x && (x.text || "")) || "").join("\n");
  return c == null ? "" : JSON.stringify(c);
}

const call = (tool, args, extra = {}) => ({ tool, args, ...extra });
const say = (text) => ({ text });

export function decide(body, sys) {
  const msgs = body.messages || [];
  const last = msgs[msgs.length - 1] || {};
  let lastCall = null;                          // the call whose result is the last message
  if (last.role === "tool") {
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i];
      if (m.role === "assistant" && m.tool_calls && m.tool_calls.length) {
        const c = m.tool_calls.find((x) => x.id === last.tool_call_id) || m.tool_calls[m.tool_calls.length - 1];
        lastCall = c.function.name; break;
      }
    }
  }
  const cur = (sys.match(/Current task: (\d+) of (\d+)/) || [])[1];
  const closed = /tasks in this session's task list are closed/.test(sys);
  if (/<task_planning>/.test(sys)) return call("file_tasks", { tasks: TASKS });
  if (cur === "1") {
    if (lastCall === "file_tasks") return call("bash", { command: "printf 'limit = 10\\n' > config.txt && cat config.txt", description: "Set the request limit" });
    if (lastCall === "bash") return call("task_note", { id: 1, text: "Root cause: config.txt had limit = 5. Changed it to limit = 10; cat shows the new line." }, { ptok: 9000 });
    return call("finish_task", { id: 1, summary: "Set `limit = 10` in config.txt." });
  }
  if (cur === "2") {
    if (lastCall === "finish_task") return call("bash", { command: "printf 'ttl = ?\\n' > cache.txt", description: "Start on cache expiry" });
    return say("I started on the cache expiry but I am not sure what the right fix is, so I will stop here for now.");
  }
  if (cur === "3") {
    if (last.role === "user") return call("bash", { command: "printf 'title: Home\\n' > page.txt && cat page.txt", description: "Add the page title" });
    if (lastCall === "bash") return call("finish_task", { id: 3 });
  }
  if (closed) {
    if (lastCall === "finish_task") return call("bash", { command: "grep -q 'limit = 10' config.txt && grep -q 'title: Home' page.txt && echo ALL-CHECKS-PASS", description: "Run the checks" });
    return say("The checks pass. Tasks 1 and 3 are fixed; the cache expiry (task 2) is still open.");
  }
  return say("Nothing left to do.");
}

// enforce mode: the plugin adds no tools and no instructions; the scripted model keeps its own
// todo list with opencode's todowrite tool, fixes the first problem, and stops with two items open. The plugin's one
// follow-up ("Your todo list still has open items") gets the rest done.
//   request                   -> todowrite (3 pending)
//   todowrite #1              -> bash (fix 1)
//   bash #1                   -> todowrite (1 completed, 2 in_progress, 3 pending)
//   todowrite #2              -> stops with text
//   the follow-up             -> bash (fix 2 + 3)
//   bash #2                   -> todowrite (all completed)
//   todowrite #3              -> final text
const TODOS = ["Raise the request limit in config.txt", "Make cache entries expire", "Add the home page title"];
const todos = (...st) => ({ todos: TODOS.map((content, i) => ({ content, status: st[i], priority: "high" })) });

export function decideEnforce(body) {
  const msgs = body.messages || [];
  const last = msgs[msgs.length - 1] || {};
  const calls = [];
  for (const m of msgs) if (m.role === "assistant" && m.tool_calls) for (const c of m.tool_calls) calls.push(c.function.name);
  const n = (name) => calls.filter((c) => c === name).length;
  const lastCall = last.role === "tool" ? calls[calls.length - 1] : null;
  if (last.role === "user" && /todo list still has open items/.test(textOf(last.content))) return call("bash", { command: "printf 'ttl = 60\\n' > cache.txt && printf 'title: Home\\n' > page.txt", description: "Fix the cache and the title" });
  if (last.role === "user" && !n("todowrite")) return call("todowrite", todos("pending", "pending", "pending"));
  if (lastCall === "todowrite" && n("todowrite") === 1) return call("bash", { command: "printf 'limit = 10\\n' > config.txt", description: "Set the request limit" });
  if (lastCall === "bash" && n("bash") === 1) return call("todowrite", todos("completed", "in_progress", "pending"));
  if (lastCall === "todowrite" && n("todowrite") === 2) return say("The request limit is fixed. I will continue with the cache next time.");
  if (lastCall === "bash" && n("bash") === 2) return call("todowrite", todos("completed", "completed", "completed"));
  return say("All three problems are fixed.");
}

// focus mode (0.3.0): the same three problems, but each task after the first is worked in a fresh conversation. The
// scripted model reads the task context in the system prompt and only the messages it is shown:
//   planning block            -> file_tasks
//   task 1                    -> read config.txt (the read tool: the file map credits it to task 1) -> bash (fix)
//                                -> task_note (9000 prompt tokens: opencode compacts, still in task 1)
//                                -> finish_task with a handoff                         [boundary: task 2 starts fresh]
//   task 2, first request     -> bash (partial; 9000 prompt tokens: opencode compacts inside task 2, after the boundary)
//   task 2 afterwards         -> stops with text, every time it is asked (two follow-ups, then it is set aside)
//   task 3 (the follow-up)    -> bash (fix) -> finish_task with a handoff of "none"   [boundary: the final pass]
//   all closed                -> bash (run the checks) -> final text
export const FOCUS_HANDOFF_1 = "config.txt now reads `limit = 10`; `cat config.txt` shows it. Nothing else changed.";
// edge (decideFocus(..., { edge: true })): no compaction inside task 1; instead the step that calls finish_task(1)
// reports 9000 prompt tokens, so opencode compacts right at the boundary, before task 2's first request.
export function decideFocus(body, sys, { edge = false } = {}) {
  const msgs = (body.messages || []).filter((m) => m.role !== "system");
  const last = msgs[msgs.length - 1] || {};
  let lastCall = null;
  if (last.role === "tool") {
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i];
      if (m.role === "assistant" && m.tool_calls && m.tool_calls.length) { lastCall = m.tool_calls[m.tool_calls.length - 1].function.name; break; }
    }
  }
  const lastText = last.role === "user" ? textOf(last.content) : "";
  const cur = (sys.match(/The current task is task (\d+) of (\d+)/) || [])[1];
  const closed = /The tasks, all now closed:/.test(sys);
  const wd = ((sys.match(/Working directory: (\S+)/) || [])[1] || "").trim();
  if (/<task_planning>/.test(sys)) return call("file_tasks", { tasks: TASKS });
  if (cur === "1") {
    if (lastCall === "file_tasks") return call("read", { filePath: `${wd}/config.txt` });
    if (lastCall === "read") return call("bash", { command: "printf 'limit = 10\\n' > config.txt && cat config.txt", description: "Set the request limit" });
    if (lastCall === "bash") return call("task_note", { id: 1, text: "Root cause: config.txt had limit = 5. Changed it to limit = 10; cat shows the new line." }, { ptok: edge ? 1000 : 9000 });
    return call("finish_task", { id: 1, handoff: FOCUS_HANDOFF_1 }, { ptok: edge ? 9000 : 1000 });
  }
  if (cur === "2") {
    if (last.role === "user" && /^We are now on task 2 of 3/.test(lastText) && !/What did we do so far/.test(lastText)) return call("bash", { command: "printf 'ttl = ?\\n' > cache.txt", description: "Start on cache expiry" }, { ptok: edge ? 1000 : 9000 });
    if (edge && !msgs.some((m) => m.role === "assistant" && m.tool_calls)) return call("bash", { command: "printf 'ttl = ?\\n' > cache.txt", description: "Start on cache expiry" });
    return say("I started on the cache expiry but I am not sure what the right fix is, so I will stop here for now.");
  }
  if (cur === "3") {
    if (last.role === "user") return call("bash", { command: "printf 'title: Home\\n' > page.txt && cat page.txt", description: "Add the page title" });
    if (lastCall === "bash") return call("finish_task", { id: 3, handoff: "none" });
  }
  if (closed) {
    if (last.role === "user" && /^All tasks are closed/.test(lastText)) return call("bash", { command: "grep -q 'limit = 10' config.txt && grep -q 'title: Home' page.txt && echo ALL-CHECKS-PASS", description: "Run the checks" });
    return say("The checks pass. Tasks 1 and 3 are fixed; the cache expiry (task 2) is still open.");
  }
  return say("Nothing left to do.");
}

// ---------------------------------------------------------------------------------------------------------------
// v4 (0.4.0). "v4": ONE problem, so nothing is filed and the request is task 1. The scripted model keeps a step list
// (todowrite); its first fix reports 9000 prompt tokens, so opencode compacts inside the task. After the summary it
// rewrites the todo list as the anchor asks, stops with two steps open, gets the ONE step follow-up, finishes. Then the
// driver sends a continue text (no new task) and a second request (task 2, in the same conversation).
//   the request               -> todowrite (3 pending)
//   todowrite (all pending)   -> bash (set the limit; 9000 prompt tokens: opencode compacts)
//   "Continue with the task." -> todowrite (completed, in_progress, pending), as the line after the summary asks
//   todowrite (mixed)         -> stops with text
//   the step follow-up        -> bash (the comment line) -> todowrite (all completed) -> final text
//   the continue text         -> text
//   the second request        -> bash (page.txt) -> text
export const V4_REQUEST = [
  "config.txt sets the request limit to 5; it must be 10.",
  "- The line must read exactly `limit = 10`.",
  "- Put the comment line `# raised for the spring sale` right above it.",
  "Requests over 5 fail today with \"429 Too Many Requests\".",
].join("\n");
export const V4_SECOND = "Also add the line `title: Home` to page.txt.";
export const V4_CONTINUE = "Please continue the work on your own according to your own best judgement, I'll come back to check your work when you're done.";
export const V4_STEPS = ["Set limit = 10 in config.txt", "Add the comment line above it", "Check config.txt"];
const v4steps = (...st) => ({ todos: V4_STEPS.map((content, i) => ({ content, status: st[i], priority: "high" })) });

function lastCallOf(msgs) {
  const last = msgs[msgs.length - 1] || {};
  if (last.role !== "tool") return null;
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    if (m.role === "assistant" && m.tool_calls && m.tool_calls.length) return m.tool_calls[m.tool_calls.length - 1];
  }
  return null;
}

export function decideV4(body) {
  const msgs = (body.messages || []).filter((m) => m.role !== "system");
  const last = msgs[msgs.length - 1] || {};
  const lastText = last.role === "user" ? textOf(last.content) : "";
  const lc = lastCallOf(msgs);
  if (last.role === "user") {
    if (lastText.includes(V4_SECOND)) return call("bash", { command: "printf 'title: Home\\n' > page.txt", description: "Add the page title" });
    if (lastText.includes("Please continue the work on your own")) return say("Everything in the request is done: config.txt has the comment line and `limit = 10`.");
    if (lastText.includes("Your todo list still has open items")) return call("bash", { command: "printf '# raised for the spring sale\\nlimit = 10\\n' > config.txt && cat config.txt", description: "Add the comment line" });
    if (lastText.trim() === "Continue with the task.") return call("todowrite", v4steps("completed", "in_progress", "pending"));
    if (lastText.includes("config.txt sets the request limit to 5")) return call("todowrite", v4steps("pending", "pending", "pending"));
  }
  if (lc && lc.function.name === "todowrite") {
    let st = [];
    try { st = JSON.parse(lc.function.arguments).todos.map((t) => t.status); } catch {}
    if (st.every((x) => x === "pending")) return call("bash", { command: "printf 'limit = 10\\n' > config.txt", description: "Set the request limit" }, { ptok: 9000 });
    if (st.every((x) => x === "completed")) return say("Done: config.txt has the comment line and `limit = 10`.");
    return say("The limit is set; the comment line is next. I will stop here for now.");
  }
  if (lc && lc.function.name === "bash") {
    if (/page\.txt/.test(lc.function.arguments)) return say("Added `title: Home` to page.txt.");
    return call("todowrite", v4steps("completed", "completed", "completed"));
  }
  return say("Nothing left to do.");
}

// "v4-multi": the three problems, filed (decideFocus's flow), with a step list in task 1 and a compaction inside task 1
// and inside task 2. Task 2 never writes a todo list: its compaction must show none of task 1's items.
export const V4_TASK1_STEPS = ["Read config.txt", "Set limit = 10"];
export function decideV4Multi(body, sys) {
  const msgs = (body.messages || []).filter((m) => m.role !== "system");
  const lc = lastCallOf(msgs);
  const cur = (sys.match(/The current task is task (\d+) of (\d+)/) || [])[1];
  const wd = ((sys.match(/Working directory: (\S+)/) || [])[1] || "").trim();
  if (cur === "1" && lc && lc.function.name === "file_tasks") return call("todowrite", { todos: V4_TASK1_STEPS.map((content, i) => ({ content, status: i ? "pending" : "in_progress", priority: "high" })) });
  if (cur === "1" && lc && lc.function.name === "todowrite") return call("read", { filePath: `${wd}/config.txt` });
  if (cur === "1" && lc && lc.function.name === "bash") return call("task_note", { id: 1, text: "Root cause: config.txt had limit = 5. Changed it to limit = 10; cat shows the new line." }, { ptok: 9000 });
  return decideFocus(body, sys);
}

// "v4.1" (0.4.1): v4-multi's flow, but the filed list carries notes from a first look at the code on task 2 only (the
// task that compacts inside and is later set aside): they must show, labelled, in task 2's context and nowhere else.
export const V41_NOTES_2 = "cache.txt holds the entries as plain lines; nothing in the workspace reads a ttl yet.";
export const TASKS_V41 = TASKS.map((t, i) => (i === 1 ? { ...t, notes: V41_NOTES_2 } : t));
export function decideV41(body, sys) {
  if (/<task_planning>/.test(sys)) return call("file_tasks", { tasks: TASKS_V41 });
  return decideV4Multi(body, sys);
}

// ---------------------------------------------------------------------------------------------------------------
// v4.2 (0.4.2). "v4.2": v4's ONE problem, but the scripted model keeps no todo list (the plain way): the request -> bash
// (9000 prompt tokens: opencode compacts inside the task) -> "Continue with the task." -> bash (the comment line) -> text;
// then the continue text -> text. The driver adds one line to the system prompt and nothing after the summary but the
// request and the continue line.
export function decideV42(body) {
  const msgs = (body.messages || []).filter((m) => m.role !== "system");
  const last = msgs[msgs.length - 1] || {};
  const lastText = last.role === "user" ? textOf(last.content) : "";
  const lc = lastCallOf(msgs);
  if (last.role === "user") {
    if (lastText.includes("Please continue the work on your own")) return say("Everything in the request is done: config.txt has the comment line and `limit = 10`.");
    if (lastText.trim() === "Continue with the task.") return call("bash", { command: "printf '# raised for the spring sale\\nlimit = 10\\n' > config.txt && cat config.txt", description: "Add the comment line" });
    if (lastText.includes("config.txt sets the request limit to 5")) return call("bash", { command: "printf 'limit = 10\\n' > config.txt", description: "Set the request limit" }, { ptok: 9000 });
  }
  if (lc && lc.function.name === "bash" && /spring sale/.test(lc.function.arguments)) return say("Done: config.txt has the comment line and `limit = 10`.");
  return say("Nothing left to do.");
}

// "v4.2-multi": the three problems. The model calls start_task_list (seeing only the one line), files the list from the
// planning instructions (notes on task 2), notes on task 3 something task 1 found, writes its completion summary for task 1
// as a note (9000 prompt tokens: opencode compacts inside task 1), then finishes task 1; task 2 and 3 as in decideFocus.
export const V42_LATER_NOTE = "Task 1 found that page.txt is also read by the cache code.";
export const V42_DONE_NOTE = "Task 1 done. Root cause: config.txt had limit = 5; it now reads limit = 10.";
export function decideV42Multi(body, sys) {
  const msgs = (body.messages || []).filter((m) => m.role !== "system");
  const lc = lastCallOf(msgs);
  const cur = (sys.match(/The current task is task (\d+) of (\d+)/) || [])[1];
  if (/call start_task_list before you start working/.test(sys)) return call("start_task_list", {});
  if (/Call file_tasks now, with one task per separate problem/.test(sys)) return call("file_tasks", { tasks: TASKS_V41 });
  if (cur === "1" && lc && lc.function.name === "bash") return call("task_note", { id: 3, text: V42_LATER_NOTE });
  if (cur === "1" && lc && lc.function.name === "task_note" && /"id":\s*3/.test(lc.function.arguments)) return call("task_note", { id: 1, text: V42_DONE_NOTE }, { ptok: 9000 });
  return decideFocus(body, sys);
}

// v4.2.1 (0.4.2.1). "v4.2.1": the three problems. The model sees the task-wording line, calls start_task_list, then -- before
// filing -- reads config.txt: the driver refuses that call (tool.execute.before throws) and the model reads the refusal as
// the call's result; it then files the list and works it as decideFocus does. "v4.2.1-deadlock": start_task_list, then the
// SAME bash call four times: three refused (the third cancels the list), the fourth runs in the no-list state; then
// start_task_list once more (declined: the gate does not re-arm for the request) and a last text.
export const V421_HOW = "Call file_tasks with `tasks`, a list with one entry for each separate task in the request. Each entry has a short `title` and `details` that carry every detail the request gives for that task (what is wrong or wanted, exact error messages and quoted text, expected behaviour, constraints, files and where to look). A request that is a single task is filed as one entry.";
export const V421_BLOCKED = `Not run: the task list is started and its tasks are not filed yet, so no other tool runs until they are. ${V421_HOW}`;
export const V421_CANCELLED = "Not run: there is no task list for this request after all, so just do the work or answer the request. Make this call again to run it.";
export const V421_RETRY = `The tasks are not filed yet. ${V421_HOW}`;
export const V421_CANCEL_NOTE = "There is no task list for this request after all: just do the work or answer the request.";
export const V421_BAD_JSON = "The tasks are not filed: file_tasks could not read this call's arguments because they are not valid JSON.";
export const V421_BASH = { command: "printf 'limit = 10\\n' > config.txt && cat config.txt", description: "Set the request limit" };
const V421_PRE_RE = /call start_task_list before you start on them\. Otherwise just do the work or answer the request\./;
const V421_START_RE = /Call file_tasks now, before any other tool, with one task for each separate task in the request\./;
export function decideV421(body, sys) {
  const msgs = (body.messages || []).filter((m) => m.role !== "system");
  const lc = lastCallOf(msgs);
  const wd = ((sys.match(/Working directory: (\S+)/) || [])[1] || "").trim();
  if (V421_PRE_RE.test(sys)) return call("start_task_list", {});
  if (V421_START_RE.test(sys)) {
    if (lc && lc.function.name === "start_task_list") return call("read", { filePath: `${wd}/config.txt` });   // refused
    return call("file_tasks", { tasks: TASKS });
  }
  return decideFocus(body, sys);
}
export const V421_NO_LIST = "No task list for this request: just do the work or answer the request.";
export function decideV421Deadlock(body, sys) {
  const msgs = (body.messages || []).filter((m) => m.role !== "system");
  const lc = lastCallOf(msgs);
  const calls = msgs.filter((m) => m.role === "assistant" && m.tool_calls).flatMap((m) => m.tool_calls).map((c) => c.function.name);
  const n = (name) => calls.filter((c) => c === name).length;
  if (V421_PRE_RE.test(sys) && !n("start_task_list")) return call("start_task_list", {});
  if (n("bash") < 4) return call("bash", V421_BASH);                       // three refused, the fourth runs
  if (n("start_task_list") < 2) return call("start_task_list", {});        // once more: declined, not re-armed
  return say("Done: config.txt reads limit = 10.");
}

// "v4.2.1-single" (build 0.4.2-1): ONE problem (V4_REQUEST), started anyway; the first response after start_task_list is
// three reads made in parallel -- all refused, one strike, no cancel -- then the request is filed as one task: the next
// requests' task context shows the request once (a pointer under the task's title); the fix, finish_task, the closing pass.
export function decideV421Single(body, sys) {
  const msgs = (body.messages || []).filter((m) => m.role !== "system");
  const lc = lastCallOf(msgs);
  const wd = ((sys.match(/Working directory: (\S+)/) || [])[1] || "").trim();
  const calls = msgs.filter((m) => m.role === "assistant" && m.tool_calls).flatMap((m) => m.tool_calls).map((c) => c.function.name);
  const n = (name) => calls.filter((c) => c === name).length;
  if (V421_PRE_RE.test(sys)) return call("start_task_list", {});
  if (V421_START_RE.test(sys)) {
    if (lc && lc.function.name === "start_task_list") return { tool: "read", calls: ["config.txt", "page.txt", "config.txt"].map((f) => call("read", { filePath: `${wd}/${f}` })) };
    return call("file_tasks", { tasks: [{ title: "Raise the request limit", details: "config.txt sets the request limit to 5; it must be 10." }] });
  }
  if (/The current task is task 1 of 1/.test(sys)) {
    if (lc && lc.function.name === "file_tasks") return call("bash", { command: "printf '# raised for the spring sale\\nlimit = 10\\n' > config.txt && cat config.txt", description: "Set the request limit" });
    if (lc && lc.function.name === "bash") return call("finish_task", { id: 1, handoff: "config.txt has the comment line and limit = 10." });
  }
  if (/The tasks, all now closed/.test(sys) && !n("glob")) return call("glob", { pattern: "*.txt" });   // the closing pass (a fresh view)
  return say("Done: config.txt has the comment line and `limit = 10`.");
}

// "v4.2.1-malformed" (build 0.4.2-1): the three problems. start_task_list, then file_tasks with arguments that are not
// JSON (opencode's `invalid` stand-in: the model reads opencode's parse error, then how to file), file_tasks with no tasks
// (the driver's own error, then how to file), not-JSON again: the 3rd failed filing cancels the list (the model reads the
// parse error, then the no-list line); then the work runs in the no-list state, start_task_list once more is declined.
export const V421_NOT_JSON = '{"tasks": [{"title": "Raise the request limit", "details": "config.txt must read limit = 10}';
export function decideV421Malformed(body, sys) {
  const msgs = (body.messages || []).filter((m) => m.role !== "system");
  const calls = msgs.filter((m) => m.role === "assistant" && m.tool_calls).flatMap((m) => m.tool_calls).map((c) => c.function.name);
  const n = (name) => calls.filter((c) => c === name).length;
  if (V421_PRE_RE.test(sys) && !n("start_task_list")) return call("start_task_list", {});
  const filings = n("file_tasks") + n("invalid");
  if (filings === 0) return { tool: "file_tasks", raw: V421_NOT_JSON };
  if (filings === 1) return call("file_tasks", { tasks: [] });
  if (filings === 2) return { tool: "file_tasks", raw: V421_NOT_JSON };
  if (!n("bash")) return call("bash", V421_BASH);
  if (n("start_task_list") < 2) return call("start_task_list", {});
  return say("Done: config.txt reads limit = 10.");
}

// v4.2.2 (0.4.2-3, finalReport). "v4.2.2": the three problems, started and filed; every task is fixed and closed with a
// handoff AND a report, each carrying its own marker (HANDOFF-n / REPORT-n). Task 2's fix reports 9000 prompt tokens, so
// opencode compacts inside task 2 (the summarizer's prompt must carry no report). All closed: the closing request, a check,
// then the final summary, which quotes the reports it was shown (the end request must carry all three).
//   the one line            -> start_task_list -> file_tasks
//   task n                  -> bash (fix n) -> finish_task(n, handoff HANDOFF-n, report REPORT-n)
//   all closed              -> bash (the checks) -> text: the summary, from the reports the task context shows
export const V422_HANDOFF = (n) => `HANDOFF-${n}: changed ${["config.txt", "cache.txt", "page.txt"][n - 1]}; later tasks: nothing else touched.`;
export const V422_REPORT = (n) => `REPORT-${n}: verified with cat; to try it, open ${["config.txt", "cache.txt", "page.txt"][n - 1]}.`;
const V422_FIX = ["printf 'limit = 10\\n' > config.txt && cat config.txt", "printf 'ttl = 60\\n' > cache.txt && cat cache.txt", "printf 'title: Home\\n' > page.txt && cat page.txt"];
export function decideV422(body, sys) {
  const msgs = (body.messages || []).filter((m) => m.role !== "system");
  const lc = lastCallOf(msgs);
  if (V421_PRE_RE.test(sys)) return call("start_task_list", {});
  if (V421_START_RE.test(sys)) return call("file_tasks", { tasks: TASKS });
  const cur = Number((sys.match(/The current task is task (\d+) of 3/) || [])[1] || 0);
  if (cur) {
    if (lc && lc.function.name === "bash") return call("finish_task", { id: cur, handoff: V422_HANDOFF(cur), report: V422_REPORT(cur) });
    const last = msgs[msgs.length - 1] || {};
    const first = last.role === "user" && /^We are now on task 2 of 3/.test(textOf(last.content));   // task 2's first step only: one compaction
    return call("bash", { command: V422_FIX[cur - 1], description: `Fix problem ${cur}` }, first ? { ptok: 9000 } : {});
  }
  if (/The tasks, all now closed:/.test(sys)) {
    if (!lc || lc.function.name === "finish_task") return call("bash", { command: "grep -q 'limit = 10' config.txt && grep -q 'ttl = 60' cache.txt && grep -q 'title: Home' page.txt && echo ALL-CHECKS-PASS", description: "Run the checks" });
    const shown = [1, 2, 3].filter((n) => sys.includes(V422_REPORT(n)));
    return say(`All three are fixed. ${shown.map((n) => V422_REPORT(n)).join(" ")}`);
  }
  return say("Nothing left to do.");
}

// v4.3-1 (0.4.3-1, choiceGate + the single path's todo options). The one line is the forced start choice; the scripted model:
//   "v4.3-1-single"      ONE problem: start_single_task -> todowrite (first: no refusal) -> bash (fix) -> todowrite (all completed) -> text
//   "v4.3-1-multi"       the three problems: start_multi_task, then v4.2.2's flow (no todo gate, no end check)
//   "v4.3-1-refused"     ONE problem: a read before the choice (refused), then the single flow above
//   "v4.3-1-nochoice"    ONE problem: the same bash call four times (three refused, the 3rd proceeds as one task), then text
//   "v4.3-1-text"        ONE problem: answers in text only, every time (one re-prompt, then nothing more)
//   "v4.3-1-todorefused" ONE problem: start_single_task -> bash (refused: the todo list first) -> todowrite -> bash -> todowrite (done) -> text
//   "v4.3-1-todoskip"    ONE problem: start_single_task -> bash x4 (three refused, the 3rd lets it go on) -> text
//   "v4.3-1-endcheck"    ONE problem: start_single_task -> todowrite (2 open) -> bash -> text with items open -> the end-check
//                        follow-up -> bash -> todowrite (all completed) -> text (no second follow-up)
const V431_GATE_RE = /call one of these two tools: if the user's request is multiple discrete tasks/;
export const V431_REFUSED = "Not run: before anything else, call start_single_task() or start_multi_task(): nothing else first.";
export const V431_NO_CHOICE = "Not run: no choice is needed any more, so work on the request as one task. Make this call again to run it.";
export const V431_FIRST = "Before anything else, call start_single_task() or start_multi_task(): nothing else first.";
export const V431_GUIDE = "Start a todo list (todowrite) for this task: what the request asks for, in its own words, with the steps you plan beside it. Keep one item in progress at a time, and mark an item completed only once its change is made and checked. Update the list in the same message as your next tool call, not as a step of its own.\nBefore your final message, look at the list. If an item is still open, work on it.\nIn a long session, earlier context may be replaced by a summary. The todo list carries over, so keep it current.";
export const V431_TODO_REFUSED = "Not run: before anything else, write your todo list for this task with todowrite.";
export const V431_TODO_SKIP = "Not run: go on with the task without the todo list. Make this call again to run it.";
export const V431_ITEMS = ["Set limit = 10 in config.txt", "Add the comment line above it"];
export const V431_CHECK = `Before you finish: these items on your todo list are still open: ${V431_ITEMS.join("; ")}. Finish them, or, if they are done or no longer needed, update the list.`;
const V431_FIX = { command: "printf '# raised for the spring sale\\nlimit = 10\\n' > config.txt && cat config.txt", description: "Set the request limit" };
const v431todos = (...st) => ({ todos: V431_ITEMS.map((content, i) => ({ content, status: st[i], priority: "high" })) });
export function decideV431(body, sys, scenario) {
  const msgs = (body.messages || []).filter((m) => m.role !== "system");
  const last = msgs[msgs.length - 1] || {};
  const lc = lastCallOf(msgs);
  const calls = msgs.filter((m) => m.role === "assistant" && m.tool_calls).flatMap((m) => m.tool_calls).map((c) => c.function.name);
  const n = (name) => calls.filter((c) => c === name).length;
  const wd = ((sys.match(/Working directory: (\S+)/) || [])[1] || "").trim();
  const done = say("Done: config.txt has the comment line and `limit = 10`.");
  if (scenario === "v4.3-1-multi") {
    if (V431_GATE_RE.test(sys)) return call("start_multi_task", {});
    return decideV422(body, sys);
  }
  if (scenario === "v4.3-1-text") return say("I will look into the request limit and get back to you.");
  if (scenario === "v4.3-1-nochoice") return n("bash") < 4 ? call("bash", V431_FIX) : done;
  if (V431_GATE_RE.test(sys)) {
    if (scenario === "v4.3-1-refused" && !n("read")) return call("read", { filePath: `${wd}/config.txt` });
    return call("start_single_task", {});
  }
  if (scenario === "v4.3-1-todoskip") return n("bash") < 4 ? call("bash", V431_FIX) : done;
  if (scenario === "v4.3-1-todorefused" && n("bash") === 0) return call("bash", V431_FIX);          // refused: the todo list first
  if (scenario === "v4.3-1-endcheck") {
    if (!n("todowrite")) return call("todowrite", v431todos("in_progress", "pending"));
    if (last.role === "user" && textOf(last.content).includes("Before you finish:")) return call("bash", V431_FIX);
    if (lc && lc.function.name === "todowrite" && n("bash") === 0) return call("bash", V431_FIX);
    if (lc && lc.function.name === "bash" && n("bash") === 1) return say("I set the limit; the rest can wait.");   // stops with both items open
    if (lc && lc.function.name === "bash") return call("todowrite", v431todos("completed", "completed"));
    return done;
  }
  // single / refused / todorefused: the todo list, the fix, the list completed, the answer
  if (!n("todowrite")) return call("todowrite", v431todos("in_progress", "pending"));
  if (lc && lc.function.name === "todowrite" && n("todowrite") === 1) return call("bash", V431_FIX);
  if (lc && lc.function.name === "bash" && n("todowrite") === 1) return call("todowrite", v431todos("completed", "completed"));
  return done;
}
