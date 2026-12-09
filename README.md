# opencode-task-driver

An [opencode](https://opencode.ai) plugin for requests that hold several separate problems ("there are three bugs:
..."). It has the agent split the request into a task list, keeps that list outside the conversation, and works the
tasks one at a time: the current task is shown in full on every step, a follow-up goes out when the agent stops with a
task still open, and one full test run closes the session.

Since 0.4.0 every `focus` session is a task list, whatever it holds: a single long issue, a greenfield project or a
research question is task 1 on its own (no tool call needed), each later message the user sends is a new task, every
task keeps a short step list in opencode's todo list, and the compaction handling (a checklist of the current task for
the summarizer; after the summary, the task's own words, its step list and a line asking to bring the todo list in line
with the checklist) is always on. See [Every session is a task list (0.4.0)](#every-session-is-a-task-list-040).

Since 0.4.3 the agent first chooses how to work a request: `start_multi_task` for several separate tasks (filed as a
task list before anything else runs) or `start_single_task` for one, which it works with a todo list. See
[The start choice (0.4.3)](#the-start-choice-043).

Since 0.4.4 the agent investigates before it changes anything: once it has chosen how to work, it is told to read the
code and, for a bug, find the underlying cause, then write a short step list. File changes (including ones made through
`bash`) are refused until that task has a list; reading and running commands never are. The task tools stay hidden until a
task list is started, and opencode's own todo prompts are replaced by this. See
[Investigate first (0.4.4)](#investigate-first-044).

Since 0.4.4b one more closing turn follows a request that changed a file: once the agent has finished (after the task list's
closing message, or after its final answer on a one-task request), it is asked once "Are there any edge cases you might
have missed in this implementation? Check them and fix any you find. If you find nothing, leave the code as it is and
say so." The option `edgeCheck: false` turns it off. See [The edge check (0.4.4b)](#the-edge-check-044b).

Since 0.4.4c a second closing turn follows it: "Did you see any obvious candidates for easy improvements to the code you
had your hands in? If so, propose them to the user as optional follow-up tasks." (`improveCheck: false` turns it off). And
opencode's own turn after a summary ("Continue if you have next steps, or stop and ask ...") never reaches the model: it
reads the last request, quoted, and "If it is already done, give a short status summary instead." (`continueLast`). See
[The improvements line and the continue line (0.4.4c)](#the-improvements-line-and-the-continue-line-044c).

- One JavaScript file, no dependencies.
- Tested together with a system prompt, v1.3b (0.4.4; 0.4.3-2 used v1.3), which this repo ships with the small plugin that
  puts it in place of opencode's own instructions. See [The system prompt it was tested with](#the-system-prompt-it-was-tested-with-v13b).
- Modes: `focus` (default), `tasks`, `enforce` and `off`. See [Modes](#modes).
- Tested with opencode 1.18.34 on Linux. See [Compatibility](#compatibility).
- How it did, with charts and caveats: [Results](#results).

## Quick start

```sh
git clone https://github.com/kylebakerio/opencode-task-driver
mkdir -p ~/.config/opencode/plugin
cp opencode-task-driver/dist/opencode-task-driver.js ~/.config/opencode/plugin/
```

Start opencode as usual; the plugin runs in `focus` mode. To choose a mode, set `OPENCODE_TASK_DRIVER=tasks` (or
`focus`, `enforce`, `off`) in opencode's environment, or load the plugin from `opencode.json` with options (see
[Install](#install)).

## Why

Given one request that bundles several separate bugs or changes, a coding agent often fixes some of them and stops, or
never reads the code behind the others. The plugin turns a multi-problem request into a sequence of single-problem
steps, without changing what the user types: each task is written out in full from the request, handed to the agent on
its own, and followed up until it is finished, given up, or set aside.

## Results

**0.4.4 against 0.4.3-2.** On 111 pairs of the same problem run on the same model and settings (four models), 0.4.4 with
the v1.3b prompt solved 77 on the first attempt and 0.4.3-2 with v1.3 solved 82. That difference is well inside chance
(McNemar p = 0.36; on the latest attempt each it is 77 to 77). 0.4.4 is leaner: each model request carries a tool
section about 45% smaller (about 2,700 fewer prompt tokens per request), and a run took about 12% less time. On one
model (Qwen3.8-27B on hipfire) it made about 20% more requests, so it was not cheaper there. The prompt changed with the
driver, so these pairs do not separate the two.

**0.4.4 against plain opencode, first data.** On Qwen4-35B-A3B (UD-IQ4_XS, one RX 7900 XTX), two attempts per problem on
11 problems: 0.4.4 + v1.3b solved 12 of the 22 attempts, was ahead of plain opencode on 5 problems, behind on 1 and level
on 5. That is too few problems for a significance claim.

The rest of this section is 0.4.3-2's results. They are for the driver together with the v1.3 system prompt, not for
either one alone.

On a set of 46 coding problems in real projects (mostly bugs to fix, one request each), task driver 0.4.3-2 with the v1.3 system
prompt solved more problems on the first attempt than plain opencode on all three models that have run the whole set. On
multi-bug sessions (several bugs in one request), 6 of 8 paired first attempts were solved with the driver, and 1 of 8
without it. The differences are not statistically significant for any single model, and on the two models still being
tested the driver row is behind so far. Details and caveats follow.

![Problems solved on the first attempt, with and without the driver](docs/images/driver-vs-plain-official.svg)

| Model (engine) | driver + v1.3 prompt | plain opencode | solved only with / only without | sign test p | hours, driver / plain |
|---|---|---|---|---|---|
| Qwen3.8 Flash-Next IQ3_KS (Avalon) | 44/46 (86-99%) | 39/46 (72-92%) | 6 / 1 | 0.125 | 2.35x |
| Qwen3.8-27B MQ4 (hipfire) | 36/46 (64-88%) | 31/46 (53-79%) | 10 / 5 | 0.30 | 1.47x |
| Inkling 2 Mini UD-Q3_K_XL (PolyStrata, 131k, reasoning effort 0.4) | 34/46 (60-84%) | 30/46 (51-77%) | 8 / 4 | 0.39 | 0.87x |
| Ternary Bonsai 2.5 27B (partial: 21 of 46 so far) | 10/21 (28-68%) | 12/21 (37-76%) | 2 / 4 | 0.69 | 1.57x |
| GLM-5.3-Flash (Maya) (partial: 7 of 46 so far) | 4/7 (25-84%) | 6/7 (49-97%) | 1 / 3 | 0.63 | 1.90x |

Percentages in brackets are 95% intervals (Wilson).

![Driver vs plain opencode on multi-bug sessions](docs/images/driver-vs-plain-composites.svg)

![For reference: Claude on the same problems](docs/images/claude-reference.svg)

**Caveats**

- **One attempt per problem per arm.** n is 46 for each complete row and 8 for the multi-bug sessions, so the intervals
  are wide and overlap.
- **No single-model difference is significant.** Paired sign tests on the problems where the two arms differ: p = 0.125
  (Flash-Next), 0.30 (Qwen3.8-27B), 0.39 (Inkling 2 Mini). The multi-bug sessions: 5 solved only with the driver, none only
  without, p = 0.06.
- **A second attempt scores lower so far.** With the driver, Qwen3.8 Flash-Next solved 11 of 14 problems on its second
  attempt against 14 of 14 on its first attempt at the same problems (as of 2026-12-02; the second attempts are still
  running). Part of the first-attempt lead may be luck.
- **The driver and the prompt changed together.** The plain arm is stock opencode: its own system prompt, no plugins.
- **Hardware and engine differ by row.** Driver and plain ran on the same setup within a row (Flash-Next and Qwen3.8-27B
  each on one AMD RX 7900 XTX; Inkling 2 Mini on an NVIDIA card held to 8 GB), so compare within a row, not across rows.
- **It costs time.** The driver arm took 2.35x plain's hours on Flash-Next, 1.47x on Qwen3.8-27B and 1.57x and 1.90x on
  the partial rows, with 1.3-2.0x the output tokens; on Inkling 2 Mini it took 0.87x the hours.
- **Claude is for reference only.** Claude Sonnet 5.5 (medium effort) solved 33 of the 45 problems it also ran (59-84%),
  and Claude Opus 5.5 (high effort) 30 of the 34 it ran (73-95%): its first attempt per problem, in runs from September
  and October 2026, with Claude Code as the agent. The local rows in that chart are restricted to the same problems.

More detail: [A task-list plugin for opencode](https://lab.kylebaker.io/blog/opencode-task-driver-plugin),
[Re-inserting the task after compaction](https://lab.kylebaker.io/blog/two-fixes-for-compaction),
[Multi-bug sessions and compaction](https://lab.kylebaker.io/blog/composite-tasks-and-compaction),
[A bug inside a multi-bug session](https://lab.kylebaker.io/blog/composite-versus-single-bugs),
[A forced to-do list or a written plan did not raise Inkling's solve rate](https://lab.kylebaker.io/blog/planning-step-no-measurable-gain),
[One extra message after a failed run](https://lab.kylebaker.io/blog/one-more-message-after-a-failed-run),
[The best setup for an 8 GB laptop](https://lab.kylebaker.io/blog/best-setup-8gb-laptop) and
[Local models against Claude on real bugs](https://lab.kylebaker.io/blog/local-vs-cloud-on-real-bugs).

## Modes

| mode | what the agent gets | use it when |
|---|---|---|
| `focus` (default) | `tasks`, plus a clean slate per task: once a task is closed, the agent sees a fresh conversation for the next one, framed by a task context (the request as background, the task list with what each closed task handed off, the files changed so far, the current task last). `finish_task` and `give_up_task` take a handoff | long multi-problem sessions, where the earlier tasks' conversation crowds out the current one |
| `tasks` | the planning instructions, six task tools, the current task in the system prompt, follow-ups, a final test run; the whole conversation stays in view | the requests you give the agent often hold several separate problems |
| `enforce` | no instructions and no tools. The plugin follows opencode's built-in todo list (`todowrite`): if the agent stops with todo items still `pending` or `in_progress`, a follow-up asks it to continue them | you only want "do not stop with open todo items", and nothing added to the prompt |
| `off` | the plugin loads and does nothing | |

Set the mode with the environment variable `OPENCODE_TASK_DRIVER` (it wins) or the `mode` option. An unknown value
disables the plugin and writes an `error` line to the event log.

## Install

The plugin is one file, `dist/opencode-task-driver.js` (committed; `npm run build` regenerates it from `src/`). It is
not published to npm.

**Copy it into a plugin directory.** opencode loads `*.js` files from `~/.config/opencode/plugin/` (all projects) and
from a project's `.opencode/plugin/` (`plugins/` works too). Options cannot be passed this way; use
`OPENCODE_TASK_DRIVER` for the mode, and the other options keep their defaults.

**Or name it in `opencode.json`**, with options:

```json
{
  "plugin": [
    ["file:///path/to/opencode-task-driver/dist/opencode-task-driver.js", { "mode": "focus" }]
  ]
}
```

`opencode run --pure` skips every external plugin, this one included.

## The system prompt it was tested with (v1.3b)

0.4.4 was measured together with a replacement for opencode's own general instructions: `prompts/v1-3b.md`, put in place
by `prompts/system-prompt.js`. v1.3b is 0.4.3-2's v1.3 (`prompts/v1-3.md`) without one sentence, "Work out the cause
before you change anything, and fix the cause rather than the symptom.": 0.4.4 says that itself, at the point the agent
starts a task. Results are for each driver together with its prompt; the two changed together, so they cannot be told
apart in those numbers.

- `prompts/system-prompt.js` replaces only the first part of opencode's system message, its own instructions (the text
  that starts "You are opencode, ..."), with the file's text, used exactly as it is. The lines about the model and the
  environment, your project's `AGENTS.md` and the skills list stay as opencode writes them, in the one system message.
  The title writer, the summarizer and other agents with their own prompt are left alone.
- The prompt asks the agent to work without asking until the work is done, to find and read the code involved before
  changing it, to run the tests that cover a change, and to end with a short report. Its *Questions* section is the
  part to change if you want the agent to ask questions as it goes.
- opencode's `instructions` setting adds text after opencode's own instructions instead of replacing them, so it is not
  the same setup.

To use both, name them in `opencode.json`, the prompt plugin first (both files are also attached to the release):

```json
{
  "plugin": [
    ["file:///path/to/opencode-task-driver/prompts/system-prompt.js", { "file": "/path/to/opencode-task-driver/prompts/v1-3b.md" }],
    ["file:///path/to/opencode-task-driver/dist/opencode-task-driver.js", { "mode": "focus" }]
  ]
}
```

## Configuration

All options are optional.

| option | default | meaning |
|---|---|---|
| `mode` | `focus` | `focus`, `tasks`, `enforce` or `off`; the environment variable `OPENCODE_TASK_DRIVER` overrides it |
| `delivery` | `auto` | how follow-ups are sent: `prompt`, `file` or `auto`; see [`opencode run`](#opencode-run-and-outside-drivers) |
| `dir` | `$XDG_DATA_HOME/opencode/task-driver` (else `~/.local/share/opencode/task-driver`) | where the state files and the event log go |
| `maxNudgesPerTask` | `2` | follow-ups for one task (or todo item) before it is set aside as unfinished |
| `maxPrompts` | `24` | follow-ups per session, all kinds together |
| `finalPass` | `true` | ask for one full test run once every task is closed |
| `fileMap` | `true` | `focus` only: record the files each task read and changed and show them to the tasks after it; the handoff asks for locations |
| `testRule` | `true` | `focus` only: the work rules say to run only the task's tests while working and the full suite (and any build or lint) once, at the end |
| `requirementsCheck` | `true` | `focus` only: the closing request also asks to re-read the request and check each stated requirement and example against the changes |
| `implicitTasks` | `true` | `focus` only (0.4.0): the request is task 1 when nothing is filed, and each new user message a new task |
| `compactionAnchor` | `true` | `focus` only (0.4.0): the compaction handling, scoped to the current task |
| `stepLists` | `true` | `focus` only (0.4.0): a step list per task in the todo list; one follow-up for open steps of a request that was not split |
| `requestWords` | `true` | `focus` only (0.4.0): the filing texts ask for each task's title and the request's own words about it |
| `continueTexts` | `[]` | `focus` only (0.4.0): messages that continue the current task instead of starting a new one (an outside driver's "continue" turns) |
| `plannerNotes` | `true` | `focus` only (0.4.1): `file_tasks` takes optional notes per task on what the model saw in the code, shown labelled in that task's context only |
| `doneNotes` | `true` | `focus` only (0.4.2): a `task_note` result ends with the task's status (open: `finish_task`'s handoff is where the completion summary goes); notes are shown as progress notes under the task's status |
| `notesAnyTask` | `true` | `focus` only (0.4.2): `task_note` says a note can go on any task, a later one too (it shows when that task starts) |
| `startGate` | `true` | `focus` only (0.4.2): before any task list the system prompt gets one line (call `start_task_list` for more than one separate problem); the planning instructions are that tool's result |
| `leanTools` | `true` | `focus` only (0.4.2): one-line task-tool descriptions until a task list is started (`tool.definition`) |
| `interactiveAnswers` | `true` | `focus` only (0.4.2): follows the session's interaction mode from a shared in-process key; inert without it |
| `typedFirstMessage` | `true` | `focus` only (0.4.2): the request kept for the task context is the text the user typed (no synthetic parts) |
| `taskWording` | `true` | `focus` only (0.4.2-2): the request's items are called tasks (bugs, features, questions) in the line before a list, `start_task_list`'s instructions and the tool texts |
| `fileFirst` | `true` | `focus` only (0.4.2-2): between starting a list and filing it, every other tool call is refused with how to file; the 3rd refusal, or the 3rd failed filing, drops the list and the request is worked in one piece |
| `finalReport` | `true` | `focus` only (0.4.2-3): `finish_task` and `give_up_task` take a `report` for the user beside the handoff; reports are shown to no later task, and the final summary is built from them |
| `choiceGate` | `true` | `focus` only (0.4.3-1): before any list, the agent must call `start_multi_task` or `start_single_task`; see [The start choice](#the-start-choice-043) |
| `singleTodoFirst` | `true` | `focus` only (0.4.3-1): after `start_single_task`, other tool calls wait for a first todo list (`todowrite`); the 3rd refusal goes on without one |
| `singleTodoEndCheck` | `true` | `focus` only (0.4.3-1): a stop on a one-task request with open todo items gets a follow-up naming them, at most 2 per session |
| `choiceOneTask` | `true` | `focus` only (0.4.3-2): the choice line adds "Several symptoms of one bug, the steps of one change, and investigating then fixing one problem are each one task." |
| `todo` | `false` | `focus` only (0.4.4): `true` brings back 0.4.3-2's todo behaviour (the todo list first on the one-task path, its texts); see [Investigate first](#investigate-first-044) |
| `hideTools` | `true` | `focus` only (0.4.4): the six task-list tools are in the model's tool list only once a task list is started (and never in a sub-agent session) |
| `singleInert` | `true` | `focus` only (0.4.4): outside a task list those tools answer one line and change nothing; a request worked as one task gets no closing request |
| `shortBash` | `true` | `focus` only (0.4.4): opencode's `bash` description in about 1,000 characters |
| `twoStepClose` | `true` | `focus` only (0.4.4): a task list's closing request in two turns; `shortClose` (on) replaces it with one message |
| `planLine` | `true` | `focus` only (0.4.4): the one-task reply's base text |
| `shortClose` | `true` | `focus` only (0.4.4): when the last task of a list closes, one message: run the tests once, fix what the changes broke, then the final summary from the reports |
| `singleCheck` | `false` | `focus` only (0.4.4): one last requirements check after the final message of a one-task request |
| `todoBeforeWrite` | `true` | `focus` only (0.4.4): in the current task, a file change is refused until a step list (`todowrite` with an open item) exists for that task; the 3rd refusal goes through |
| `bashWriteGate` | `true` | `focus` only (0.4.4): a `bash` command that changes a file counts as a file change for that gate (reads, searches, test and build runs never do) |
| `investigateFirst` | `true` | `focus` only (0.4.4): the investigate-first wording in the one-task reply, each task's step-list line and the refusal |
| `edgeCheck` | `true` | `focus` only (0.4.4b): one closing follow-up asking about missed edge cases, after everything else, when the request changed a file; `false` turns it off |
| `improveCheck` | `true` | `focus` only (0.4.4c): after the edge check, one more closing follow-up asking the agent to propose easy improvements as optional follow-up tasks, when the request changed a file; `false` turns it off |
| `continueLast` | `true` | `focus` only (0.4.4c): opencode's post-summary "Continue if you have next steps ..." turn reads the last request (quoted) or the open task instead, with "If it is already done, give a short status summary instead." |

Fixed limits: 40 tasks per session; longer text is clipped at 200 characters for a title, 20,000 for task details or a
handoff, 4,000 for a note, a summary or a reason, 8,000 for a task's notes from a first look at the code, and 32,000 for
the request repeated in the task context; a task keeps
its last 50 notes; the task context lists at most 100 changed files.

## How it works

1. **Planning.** Until tasks are filed, every main-agent request carries a short system-prompt block (832 characters):
   if the request contains more than one separate problem, call `file_tasks` before starting, one task per problem,
   each written out completely (symptoms, exact error text and quotes, expected behaviour, constraints, where to look)
   so it can be done from its own text alone. (`focus` in 0.4.0 adds a line asking for a short step list, and its
   `file_tasks` text asks for the request's own words; see [Every session is a task list](#every-session-is-a-task-list-040).)
2. **The list lives outside the conversation**, in a JSON state file per session. From then on every request carries
   the *current* task in full (details and notes) plus the titles and status of the others. The block changes only
   when the current task changes, a task is added or closed, or the session is compacted, so the system prompt stays
   byte-identical across the steps of one task and a model server's prompt cache keeps its prefix. When opencode
   compacts the session, the task list (status, notes, summaries) goes into the summarizer's prompt.
3. **Tools** (`tasks` mode):

   | tool | what it does |
   |---|---|
   | `file_tasks(tasks[{title, details}])` | files the list (once); returns task 1 in full |
   | `add_task(title, details)` | adds a separate problem found while working |
   | `task_note(id, text)` | records a finding or progress; notes survive compaction and are shown with the task |
   | `finish_task(id, summary)` | closes a task; the summary of what changed is optional; returns the next task in full |
   | `give_up_task(id, reason)` | closes a task that cannot be done; returns the next task |
   | `list_tasks()` | the list with statuses, and the current task in full |

   opencode 1.18 shows every top-level argument of a plugin tool as required, so the model sees `summary` as required;
   its description says it may be left empty, and an empty or missing one is accepted.
4. **One at a time.** When the session goes idle with the current task still open, the plugin sends a follow-up:
   "Task k of N (title) is still open." plus the task's full text and "Continue working on this task. When it is done,
   call finish_task; if it cannot be done, call give_up_task with the reason." After 2 follow-ups the task is set aside
   as unfinished and the next one is handed over in full.
5. **Final pass.** When every task is closed, one request to run the project's full test suite (or the closest
   equivalent) once, to check the changes work together; then the plugin stops. If the agent closed the last task
   itself, this request is part of the `finish_task` / `give_up_task` result (no extra turn); if the plugin set the last
   task aside, it is a follow-up.
6. **Caps and safety.** At most 24 follow-ups per session. No follow-up after an error or an abort (a failure is never
   turned into another turn). Sub-agent sessions are left alone, and opencode's title and summary requests get nothing.

Everything the model sees is plain workflow language. The agent is never asked to state or prove how it checked a
task.

## Focus mode

`focus` is `tasks` with a clean slate per task. Task 1 is worked in the conversation the request arrived in. From
then on, each time a task is closed and the next becomes current, the conversation the agent sees starts afresh:

- **The view, not the session.** Through `experimental.chat.messages.transform` the plugin leaves out every message
  from before the boundary (whole messages, so a tool call is never separated from its result) and opens with one
  start message ("We are now on task 2 of 3: ... Work on this task now." -- or, after the last task, the final-pass
  request). When the plugin itself moved on (a task set aside after its follow-ups), its follow-up is the start
  message. The stored session is never changed: `opencode export` still has everything.
- **The task context** (appended to opencode's own system prompt, so the request still has exactly one system
  message; byte-stable within a task), in this order: the request, verbatim, marked as
  background ("It is here for reference: we broke it down into the tasks listed after it ..."); the task list, with
  each closed task's handoff (and a given-up task's reason; a task set aside without a handoff shows its notes); the files
  changed so far, from git (`git diff --name-status <the commit at the start>` plus untracked files, minus what was
  already changed when the work began), refreshed at each task start; and the current task in full, last.
- **Handoffs.** `finish_task(id, handoff)` and `give_up_task(id, reason, handoff)`: what the remaining tasks need from
  this one (files, helpers, test commands, cautions), asked to be focused and terse. No length rule. In `focus` the
  handoff is `finish_task`'s one prose field (no summary).
- **File map** (`fileMap`, on by default). The files each task read (opencode's `read` tool, and the files a `bash`
  command reads: `cat`, `sed -n`, `head`, `tail`, `nl`, `less`, `wc`, and `grep` / `rg` file arguments, after any `cd`;
  existing files inside the workspace only) and changed (`edit`,
  `write`, patches, and what git shows changed by the end of the task) are kept with the task list. Every later task's
  context lists them under "Files the earlier tasks looked at (task numbers; * = changed in that task)", one line per
  file (`- src/sync.js: 1*, 2`), at most 60. With it on, the handoff asks for "where things are and what you changed:
  the files and functions that matter for the remaining tasks, how they connect, and any gotchas. No test-status report
  (the task list tracks status)."
- **Test discipline** (`testRule`, on by default). The work rules add: "While working on a task, run only the tests for
  that task; the full test suite (and any build or lint step) runs once, at the end, after the last task."
- **Requirements check** (`requirementsCheck`, on by default). The one closing request, once every task is closed,
  reads: "As a last step, re-read the original request (it is in the task context) and check each requirement and
  example it states against the changes made, especially the conditions that tell cases apart (for example a case that
  should still behave as it does now). Fix any gap you find. Then run the project's full test suite (and any build or
  lint step, or the closest equivalent) once, ..." It is still one follow-up (or part of the last `finish_task` result).
- **Planning** also asks for the tasks in dependency order, with a note in a task's details when it needs another
  task's change (for example a button another task adds).
- **Compaction.** opencode runs the same transform on the messages it hands its summarizer, so a compaction inside a
  task summarizes only that task's conversation. The task list goes into the summarizer's prompt as in `tasks`. If
  opencode's previous summary was written before the current task began, opencode would ask the summarizer to carry it
  forward; the plugin then supplies the whole summarizer prompt itself (`output.prompt`), without that summary. A
  compaction opencode starts right at a boundary (the closing step still counted the old, full conversation)
  summarizes nothing of the new task; it is left out of the view, together with opencode's "Continue if you have
  next steps, or stop and ask ..." message.
- The final full-test-suite request stays: it is the check that the tasks' changes work together.

## Every session is a task list (0.4.0)

With the four 0.4.0 options on (the default), `focus` drives every session, not only multi-problem ones. With all four
off it is 0.3.2's `focus` exactly (`test/v4-compat.test.js` compares every string the model sees, every state file and
event against the frozen 0.3.2 build).

- **The request is task 1** (`implicitTasks`). When the user's message arrives (`chat.message`), it becomes task 1 of
  the session's list: its text is the user's words verbatim (the typed parts; opencode's synthetic parts are left out),
  its title the first line. No tool call is needed, and nothing about the conversation changes: the planning block
  stays as it is, so the model can still split the request with `file_tasks`, and when it does the filed list takes
  over (task 1 is replaced by the filed tasks, which keep what was found before filing: notes, files read and changed,
  the step list). A later message from the user is a new task appended to the list (an unsplit request before it is
  closed); it keeps the normal conversation (no clean slate). Not a new task: the plugin's own follow-up, opencode's
  automatic turns, a message that repeats the current task's text (a re-sent request), and any text listed in
  `continueTexts` or opencode's "Continue if you have next steps, ..." sent as a message.
- **A step list per task** (`stepLists`). The planning block ends "For work with several steps, keep a short step list
  in the todo list (todowrite) and update it as you go."; a filed task's context ends "For a task with several steps,
  start a short step list for it in the todo list (todowrite), replacing any earlier items, and update it as you go."
  The todo list (`todo.updated`) is kept with the task that is current when the model writes it, so a new task starts
  with none: the plugin cannot clear opencode's todo list itself (opencode 1.18.34's API reads it, `GET
  /session/{id}/todo`; only the model's `todowrite` tool writes it), so it asks the model to replace the items, and the
  previous task's items never count as the new task's steps. When the model stops while an unsplit request's step list
  still has open items, one follow-up lists them ("Your todo list still has open items: ... Continue working on them.
  If an item is already done or no longer needed, update the todo list to say so."), at most once per task. Filed
  tasks keep their follow-ups, set-aside and closing request as before.
- **Compaction handling, always on** (`compactionAnchor`), scoped to the current task. The summarizer's prompt ends with
  a checklist ask: start the summary with "## Task checklist", one line per task, issue or requirement of the current
  task (the request word for word for an unsplit request; the task's text for a filed one), each marked [done],
  [in progress] or [not started], with the task's step list as evidence of progress. After the summary, the model's
  view has: the request repeated word for word at the summary (an unsplit request; for a filed task the task context
  in the system prompt carries its text), the step list as it stood under the summary, and the line "Next: use the
  todowrite tool to make the todo list match the task checklist above, ... and check it before you finish."; opencode's
  automatic "Continue if you have next steps, or stop and ask for clarification ..." turn reads "Continue with the
  task." Nothing is added to the summarizer's own view, and the request keeps one system message.
- **Filing wording** (`requestWords`). `file_tasks`: "Split the user's request into separate tasks, one per problem,
  and keep them in a task list outside the conversation. Call it before starting work when the request contains more
  than one separate problem. For each task, give a short title and the request's own words about that problem. List
  the tasks so that a task comes after any task it depends on. Returns the first task."; a task's `details`: "The
  request's own words about this problem." The planning block stays 0.3.2's (only the step-list line is added): a probe
  that also replaced its "Write each task out completely and losslessly ..." line with the request's-own-words sentence
  made the model compress its task texts (one list lost a real detail), while the tool texts alone kept the request's
  words without losing anything.

## Notes from a first look at the code (0.4.1)

With the request's own words as each task's text (0.4.0), what the model found in the code before it filed the list --
the files, the functions, a constraint that two tasks share -- had nowhere to go. 0.4.1 (`plannerNotes`, on by default)
gives each `file_tasks` entry an optional third field, `notes`: "Optional. What you saw in the code for this problem: the
files, functions and constraints that matter. Only what you saw in the code." (`file_tasks`' description adds "A task can
also carry notes on what you saw in the code for it."). The task's text stays the request's own words; the notes are kept
apart (`planner_notes` in the state file; empty notes, `false` or a bare "n/a" are dropped) and shown in that task's context only,
right after its text:

```
The current task is task 2 of 3: ...

<the request's own words about it>

Notes from a first look at the code (not verified; check before relying on them):
<the notes>
```

They are not repeated anywhere else: not in the other tasks' lines, a tool result, a follow-up, the summarizer's prompt or
the checklist ask (the checklist follows the task's own words). After a compaction the task context is shown again with
them. `add_task` is unchanged. With `plannerNotes: false`, `focus` records exactly what the frozen 0.4.0 build records
(`test/v41-compat.test.js`).

## A single problem stays plain; notes and answers (0.4.2)

Six focus options, all on by default; all six off, `focus` records exactly what the frozen 0.4.1 build records
(`test/v42-compat.test.js`).

**`startGate`, `leanTools`.** Before any task list, the plugin's part of the system prompt is one line:

```
<task_planning>
If the user's request contains more than one separate problem (for example several bugs, or several changes that can each be made on their own), call start_task_list before you start working. Otherwise just do the work.
</task_planning>
```

`start_task_list` (no arguments) returns the planning instructions -- 0.4.1's lines on lossless task texts, planner
notes, order and dependencies, and fresh conversations -- and the same lines are the planning block until `file_tasks`.
Until the list is started the six task tools carry one-line descriptions (opencode 1.18.34's `tool.definition` hook,
called on every step; only descriptions change, never parameters), so a single-problem session carries one line and
seven short tool texts. `file_tasks` or `add_task` without `start_task_list` still work and count as starting the list.
A single problem gets no step-list line, and after a summary its request is repeated word for word (the checklist ask
stays) but it is not asked to rebuild a todo list unless the model already keeps one.

**`doneNotes`, `notesAnyTask`.** A note's result ends with "This task is still open. When it is finished, call
finish_task; its handoff is where the completion summary goes." (a closed task: "This task is closed (done)."). Wherever
notes are shown -- the task context, the compaction context, a follow-up, `list_tasks` -- they sit under the task's status:
"Status: open." then "Progress notes (written while working; the status above is what counts):". Notes never change the
view key, so the system prompt stays byte-stable within a task. `task_note` says a note can go on a later task; such a
note shows, labelled, when that task starts.

**`interactiveAnswers`.** The plugin reads `globalThis[Symbol.for("opencode.interaction-mode")]`, a `Map` of session id to
`"interactive"`, `"plan-first"` or `"autonomous"`, at each decision (no Map, no entry or any other value: autonomous,
which is 0.4.1's behaviour exactly). Interactive: a message typed before any list is filed is added to the request (task
1 stays open, the request keeps the original words plus "Added later:" and the answer); a message while a filed task is
current becomes a progress note on it ("From the user: ..."); an idle gets no follow-up. Plan-first: the plugin that
publishes the Map owns the planning window -- "plan-first" while it is open, "autonomous" once it closes -- and while it
reads "plan-first" a typed message joins the request and an idle gets no follow-up. The window is recorded (`plan_phase`
in the state file, a `plan-phase-ended` event with why: `answer`, `filed`, `changed` or `window-closed`). The owner may
flip the key on the very message that answers its question before this plugin sees that message, so a message that
arrives while the recorded window is still open joins the request too.

**`typedFirstMessage`.** The first-message capture (for the request in the task context) leaves out opencode's synthetic
text parts, as the request handling already did.

## Filing first and final reports (0.4.2-2, 0.4.2-3)

- **Filing first** (`fileFirst`): once the agent starts a task list, every other tool call is refused until the tasks are
  filed, and each refusal says how to call `file_tasks` (in words, with no example call to copy). Calls made in parallel
  in one response count as one refusal. The 3rd refusal, or the 3rd filing that fails (malformed arguments, an empty title
  or details), drops the list, and the request is worked in one piece.
- **Task wording** (`taskWording`): the texts call the request's items tasks (bugs to fix, features to build, questions to
  research), not problems.
- **Final reports** (`finalReport`): `finish_task` and `give_up_task` take a `report` beside the `handoff`. The handoff is
  for the later tasks (what changed, what to watch for); the report is for the user (what changed, how it was checked).
  Reports are kept with their task and shown to no later task; once every task is closed, the closing request asks for the
  final summary built from them.

With these options off, `focus` records exactly what the frozen 0.4.2 build (`test/v421-compat.test.js`) and 0.4.2-2
build (`test/v422-compat.test.js`) record.

## The start choice (0.4.3)

Before any task list, the one line in the system prompt asks the agent to choose (`choiceGate`, 0.4.3-1):

> Before you start working, call one of these two tools: if the user's request is multiple discrete tasks that can be
> split up and worked on sequentially, call start_multi_task(); otherwise, if it is one task (even if it may have many
> sub-tasks as you work towards completion), call start_single_task().

0.4.3-2 (`choiceOneTask`) adds: "Several symptoms of one bug, the steps of one change, and investigating then fixing one
problem are each one task."

- **`start_multi_task`** starts the task-list flow: filing first, then the tasks one at a time, with handoffs and reports.
- **`start_single_task`** works the request as one task. Its reply asks for a todo list (what the request asks for, in its
  own words, with the planned steps); until the agent writes one, other tool calls are refused (`singleTodoFirst`; the 3rd
  refusal goes on without it). If the agent stops with todo items still open, a follow-up names them
  (`singleTodoEndCheck`, at most twice per session).
- **Before the choice**, every other tool call is refused, one strike per step; the 3rd strike goes on with the request as
  one task. If the agent stops with only a reply, it is asked once to choose. Each new request makes its own choice.

With `choiceGate` off, `focus` records exactly what the frozen 0.4.2-3 build records (`test/v431-compat.test.js`); with
`choiceOneTask` off, what 0.4.3-1 records (`test/v432-compat.test.js`).

## Investigate first (0.4.4)

After the start choice, the agent is told to investigate before it writes:

- **One task** (`start_single_task`): the reply is "Noted: work on the request as one task. First investigate: read the code
  and, for a bug, work out the underlying cause, not just the symptom. When you understand it, write a short step list
  with todowrite. Reading and running commands is fine before that; file changes are refused until the list exists."
- **Several tasks**: each filed task's context carries the same line for that task ("First investigate this task: ...").
- **The gate**: until the current task has a step list, an edit, a write, a patch or a `bash` command that changes a file is
  refused with "Not run, nothing was changed: first finish investigating (for a bug, its underlying cause), then write a
  short step list for this task with todowrite. File changes are accepted after that." An earlier task's list does not
  count. One strike per step; the 3rd refused change goes through.

What else changed from 0.4.3-2, all by default:

- The six task-list tools are hidden until a task list is started (`start_multi_task`'s reply carries their texts); outside
  a list they do nothing. opencode's `bash` description is shortened to about 1,000 characters.
- The todo list is no longer forced first on the one-task path (`singleTodoFirst` runs only with `todo` on); the step
  list before the first change replaces it. A stop with step-list items still open gets the same follow-up as in 0.4.3-2.
- A task list closes with one short message (run the tests once, fix what the changes broke, then the final summary from
  the reports) instead of 0.4.3-2's longer closing request with its requirements re-read. A request worked as one task
  gets no closing request.
- The interaction modes work as in 0.4.2: in `interactive` and `plan-first` an answer the user types joins the request and
  no follow-up is sent while the agent waits for one.

With `investigateFirst` off, `focus` records exactly what the frozen 0.4.4-cb3.1 build records; each earlier option has its
own compat test back to 0.4.3-2 (`test/c1-compat.test.js`, `test/c2-compat.test.js`, `test/cb-compat.test.js`,
`test/cb2-compat.test.js`, `test/cb3-compat.test.js`). The lab ran 0.4.4 with opencode's sub-agent (`task`) tool turned
off (`"tools": {"task": false}` and `"permission": {"task": "deny"}` in opencode's config); that is part of the tested setup.

## The edge check (0.4.4b)

After everything 0.4.4 does for a request, the session gets one more follow-up, the same line every time:

> Are there any edge cases you might have missed in this implementation? Check them and fix any you find. If you find
> nothing, leave the code as it is and say so.

- **When:** at the idle where 0.4.4 would send nothing more: after a task list's closing message has been answered, or after
  the final answer of a request worked as one task (and its open-items follow-up, if one was sent).
- **Only after a change:** the request must have changed a file, through an edit / write / patch tool or a `bash` command
  that writes one. A question, a review or a request that ended without touching a file never gets it.
- **Once per request.** Nothing follows it for that request; the next request starts its own record.
- **Not where no follow-up is sent:** plan first and interactive sessions (the user is there), sub-agents.
- **Off:** `edgeCheck: false`. With it off, `focus` records exactly what 0.4.4 records (`test/v44b-edge.test.js`).

**Why:** in a small test on one model (Qwen4-35B-A3B, plain opencode runs that had already finished), this line turned 1 of
4 failed problems into a pass, made a real fix in 3 of 6 runs, and broke none of the 6 that had passed. It costs one more
turn: about 9 minutes on average there, with about as many output tokens as the run before it. It is a small sample, so
the lab keeps measuring it: each run is graded before and after the extra turn.

## `opencode run` and outside drivers

The TUI and `opencode serve` keep running, so the plugin sends its follow-ups itself through the SDK client's
`session.promptAsync` (`delivery: "prompt"`).

`opencode run "..."` does not: it exits a few milliseconds after the session first goes idle, and a follow-up sent from
inside it is stored but never answered. So inside `opencode run` the plugin only records the follow-up it decided
(`delivery: "file"`; the default `auto` picks `file` inside `opencode run` and `prompt` everywhere else). The state file
`<dir>/<session id>.json` gets a `pending` entry `{id, kind, task, text}`, and a script sends it as the next turn of the
same session:

```sh
dir=~/.local/share/opencode/task-driver
opencode run --format json "$REQUEST" > turn0.jsonl
sid=$(jq -r 'select(.sessionID) | .sessionID' turn0.jsonl | head -1)
n=0
while text=$(jq -er '.pending.text' "$dir/$sid.json" 2>/dev/null); do
  n=$((n + 1)); opencode run --format json --session "$sid" "$text" > "turn$n.jsonl"
done
```

The plugin recognises the text when it arrives (including the quoting `opencode run` adds to a message argument with
spaces) and counts it as delivered. If anything else is sent instead, the pending follow-up is dropped and the next idle
decides afresh. Counters live in the state file, so they carry over from one process to the next.

With `opencode run --attach <server>` the plugin runs in the server, which answers its own follow-ups after the `run`
client has exited.

## Files

- `<dir>/<session id>.json`: the session's state (tasks with status, notes, summary or reason; counters; `pending`).
  Written atomically (temp file + rename) and synchronously, because `opencode run` disposes the plugin a few
  milliseconds after idle.
- `<dir>/.events.jsonl`: one line per event (`loaded`, `filed`, `noted`, `finished`, `gave-up`, `followup`,
  `delivered`, `superseded`, `compacted`, `shown`, `stopped`, `error`; 0.4.0: `implicit-task`, `continued`,
  `anchor-asked`, `anchor-shown`, ...), for whoever wants to know what happened.

## Hooks used

| hook | stable? | used for |
|---|---|---|
| `tool` | stable | the six task tools (`focus` and `tasks` modes). Arguments are plain JSON Schema, which opencode 1.18 accepts for plugin tools; the plugin validates them itself (local models often send arrays and numbers as strings) |
| `event` | stable | `session.status` / `session.idle` (follow-ups), `session.error` and assistant `message.updated` errors (no follow-up after a failure or abort), `session.created` / `session.updated` (sub-agent sessions are skipped), `session.compacted`, `todo.updated` (`enforce`; `focus` 0.4.0: the current task's step list) |
| `chat.message` | stable | a follow-up arrived (delivered) or the user said something else (`focus` 0.4.0: the request becomes task 1, a later message a new task); remembers the agent and model for `promptAsync` |
| `experimental.chat.messages.transform` | **experimental** | marks "the next system prompt belongs to a main-agent request" (title and summary requests get nothing); `focus`: the clean-slate view, for the agent and for the summarizer; 0.4.0: the compaction anchor on the agent's view after a summary |
| `experimental.chat.system.transform` | **experimental** | adds the planning block / the task block (`focus`: the task context) |
| `experimental.session.compacting` | **experimental** | puts the task list into the summarizer's prompt (`focus`: the whole prompt when opencode's previous summary predates the task; 0.4.0: the checklist ask for the current task) |
| `tool.definition` | stable | `focus` 0.4.2 (`leanTools`): one-line task-tool descriptions until a list is started. opencode 1.18.34 calls it for every tool on every step with only `{toolID}`; the session is the one main session the process has seen |
| `tool.execute.before` | stable | `focus` 0.4.2-2 (`fileFirst`): refuses other tool calls between starting a list and filing it; 0.4.3-1: before the start choice (`choiceGate`) and before the first todo list on the one-task path (`singleTodoFirst`). A refusal is the hook throwing; the agent reads its text as the call's error |
| `tool.execute.after` | stable | `focus`: the file map (0.3.1); 0.4.2: a plan-first session's planning phase ends at its first file change; 0.4.2-2: after a malformed filing call, how to file |
| `dispose` | stable | a last state write |

The experimental hooks can change shape in any opencode release; the tests pin the 1.18.34 behaviour.

## Limits

- The model has to call `file_tasks` to split a request. In `tasks` (and `focus` before 0.4.0) a model that ignores the
  planning block gets plain opencode behaviour, plus the planning block on each request (byte-stable, so a prompt cache
  absorbs it); in 0.4.0's `focus` the unsplit request is still task 1, with its step list and the compaction handling.
- Splitting is only as good as the model's task texts. The instructions ask for the request's own words about each
  task (0.3.x: lossless copies), but a detail left out of a task cannot be recovered from the task alone; the request
  stays in the task context.
- Follow-ups add turns: per task at most 2 follow-ups plus the hand-over to the next task (or the final pass), and never
  more than 24 per session.
- `enforce` counts only what `todowrite` says; a model that never keeps a todo list is never followed up.
- `tasks` mode (as in 0.2.0) adds its block as a second system message. Chat templates that allow only one leading
  system message (Qwen3.8 Flash-Next on llama.cpp `--jinja`: "System message must be at the beginning") reject those
  requests; opencode retries the step without the block, so the agent never sees it. `focus` appends its block to the
  existing system prompt instead and is not affected.
- Sub-agent sessions are never driven or injected into (they can still call the tools, which keep a separate list).
- `leanTools`: `tool.definition` gets no session id. With one main session per process (`opencode run`) it is exact; a
  process that has seen more than one main session (the TUI or `opencode serve` with several) gives every step the
  one-line descriptions and logs `lean-tools-ambiguous` once (the planning block and the task context carry the rules).
- Exercised with `opencode run`, `opencode serve` (HTTP) and the plain TUI.

## Compatibility

Tested with opencode 1.18.34 and the `@opencode-ai/plugin` 1.17.20 types, on Linux. Other 1.18.x releases are likely to
work; the three experimental hooks are the part most likely to break across opencode releases. If a future version
changes them, run the end-to-end test below against it.

## Tests

```sh
npm test       # builds dist/ from src/, then the unit tests: the core state machine, the adapter driven with
               # opencode's event order (both src/ and the built file), focus mode, and test/compat.test.js
npm run e2e    # end to end against the real opencode binary and a scripted mock model
```

`npm test` needs Node 18 or newer and nothing else.

`node test/e2e/c1.mjs [SCENARIO ...]` runs 0.4.4's and 0.4.4b's scenarios the same way (the tools each request really carries, the
investigate-first gate on one task and per task, `bash` writes, the closing message).

`npm run e2e` (`test/e2e/e2e.mjs [MODE|all] [--out DIR]`; the modes are listed in `ALL` at the top of the file, from
`v4.3-2-single`, `v4.3-2-multi` and `v4.3-2-refused` back to `run` and `probe`) runs opencode against a
local mock model, with no GPU and no network. It needs:

- Linux with bubblewrap (`bwrap`): the test re-runs itself inside `bwrap --unshare-net`. `--no-sandbox` skips that, at
  the risk of opencode reaching for the network.
- opencode 1.18.x on `PATH` (or at `~/.opencode/bin/opencode`), run at least once so `~/.cache/opencode` exists; it is
  copied into the test's own XDG directories so nothing is fetched.
- an existing `@opencode-ai/plugin` install in `~/.config/opencode` (`package.json` + `node_modules`, which opencode
  creates on first start). Without it every opencode start waits about 70 s for an install that cannot happen offline.

Your opencode setup and sessions are not touched: each mode gets its own XDG config, data, state and cache directories
and a scratch git workspace. Each mode writes a readable `transcript.md`. The scenario: a three-problem request; the
model files three tasks, fixes the first (with a note that survives a forced compaction), stalls on the second (two
follow-ups, then it is set aside), is handed the third, finishes it, runs the final test pass, and stops. `probe` checks
that `opencode run` still exits at the first idle without answering an in-process follow-up, so an opencode upgrade
that changes this shows up. The `focus` modes run the same scenario and check, request by request, what the model was
shown after each boundary and what the summarizer was given for a compaction inside task 2; `focus-edge` has opencode
compact right at a boundary. `v4` (0.4.0's defaults) gives a single-problem request: the model keeps a step list, a
large step makes opencode compact, and the checks cover the checklist ask in the summarizer's prompt, the request and
step list after the summary, "Continue with the task.", the one step follow-up, a continue text that starts no task and
a second message that becomes task 2; `v4-multi` files the three problems and compacts inside tasks 1 and 2 (each
checklist scoped to its task, task 1's step list never shown in task 2); `v4.1` (0.4.1's defaults) is `v4-multi` with
notes filed on task 2 only, and checks that they reach the model in every task-2 request (after its compaction too) and
in no other, with `notes` optional in the schema opencode sends. `v4.2` (0.4.2's defaults) is `v4`'s single problem
with no todo list: one line in the system prompt, the one-line tool descriptions in every request, the request and
"Continue with the task." after the summary with nothing added, no follow-up; `v4.2-multi` starts the list with
`start_task_list` (one-line block and tool texts before it, full ones after, across `opencode run` processes), files it
from the planning instructions, notes on task 3 what task 1 found (shown labelled in task 3's context only) and writes a
"Task 1 done" note that, after a compaction, shows under "Status: open.". The `focus` modes run with the 0.4.x options
off, `v4` and `v4-multi` with `plannerNotes` and 0.4.2's options off, `v4.1` with 0.4.2's options off. Every focus and v4 mode runs the mock strict: a second system message is rejected, as Qwen3.8's template does.

## The improvements line and the continue line (0.4.4c)

**The improvements line.** After the edge check (or where it would go, with `edgeCheck: false`), a request that changed a
file gets one more follow-up, the same line every time:

> Did you see any obvious candidates for easy improvements to the code you had your hands in? If so, propose them to the
> user as optional follow-up tasks.

The agent is asked to propose, not to change anything: the proposals are the user's to take up ("Yes, please do so.").
Nothing follows it for that request. The same rules as the edge check: only after a change, once per request, never in
plan first or interactive sessions or for sub-agents. `improveCheck: false` turns it off.

**The continue line.** When opencode summarizes a long session in the middle of a turn, it adds its own user turn: "Continue
if you have next steps, or stop and ask for clarification if you are unsure how to proceed." In a test, a summary in the
middle of the proposals turn plus that line made the model implement its own proposals. With 0.4.4c that turn never reaches
the model. It reads instead:

> Continue with the last request: "<the last request, quoted>" If it is already done, give a short status summary instead.

The last request is the last thing the model was asked: the user's words, or a follow-up the driver sent (the closing
lines included). A long request is quoted clipped (the request itself is repeated in full where 0.4.0's compaction anchor
puts it). With a task list whose current task is still open, it names that task instead: "Continue with: task 2: <title>.
If it is already done, give a short status summary instead." A text of the same wording typed as a user message (an
outside driver's retry) is replaced too. Each such turn keeps the line it was first shown with, so a later request never
rewrites what the model already read. `continueLast: false` keeps 0.4.4b's "Continue with the task."

**Off:** with `improveCheck: false` and `continueLast: false`, `focus` records exactly what 0.4.4b records
(`test/v44c-closing.test.js`; the end-to-end scenario `v44cProposalsCompact` in `test/e2e/c1.mjs` runs a summary inside the
proposals turn on opencode 1.18.34).

## Versions

- **0.4.4c**: a second closing turn after the edge check, asking for easy improvements as optional follow-up tasks
  (`improveCheck`), and opencode's post-summary turn replaced by the last request (`continueLast`); both on by default,
  both off = 0.4.4b exactly. See [The improvements line and the continue line (0.4.4c)](#the-improvements-line-and-the-continue-line-044c).
- **0.4.4b**: one closing edge-check turn after everything 0.4.4 does, when the request changed a file (`edgeCheck`, on
  by default; off = 0.4.4 exactly). See [The edge check (0.4.4b)](#the-edge-check-044b).
- **0.4.4**: investigate first, then a step list before the first change (`investigateFirst`, `todoBeforeWrite`,
  `bashWriteGate`); the task tools hidden until a list starts (`hideTools`, `singleInert`); a short `bash` description
  (`shortBash`); one short closing message (`shortClose`); the todo list no longer forced (`todo` off). Tested with the
  v1.3b prompt. See [Investigate first (0.4.4)](#investigate-first-044). It was built as a series of candidate builds
  (0.4.4-c1 to 0.4.4-cb4, frozen in `test/fixtures/`); 0.4.4 is 0.4.4-cb4 with only its version changed
  (`test/v44-release.test.js`).
- **0.4.3-2**: the start choice's line adds the one-task sentence (`choiceOneTask`, on by default; off = 0.4.3-1 exactly).
- **0.4.3-1**: the start choice (`choiceGate`), and on the one-task path a todo list first (`singleTodoFirst`) and a
  follow-up for open todo items (`singleTodoEndCheck`), each on by default. See [The start choice (0.4.3)](#the-start-choice-043).
- **0.4.2-3**: final reports for the user (`finalReport`, on by default; off = 0.4.2-2 exactly).
- **0.4.2-2**: filing first and task wording (`fileFirst`, `taskWording`, on by default; both off = 0.4.2 exactly). Each
  refusal says how to file; parallel calls count once; the 3rd failed filing drops the list too; `add_task` before a
  filed list files its first task; a single filed task shows the request once. See
  [Filing first and final reports](#filing-first-and-final-reports-042-2-042-3).
- **0.4.2**: six focus options, on by default (all off: 0.4.1 exactly, `test/v42-compat.test.js`): `doneNotes`,
  `notesAnyTask`, `startGate` (the `start_task_list` tool), `leanTools` (the `tool.definition` hook), `interactiveAnswers`,
  `typedFirstMessage`. See [A single problem stays plain; notes and answers (0.4.2)](#a-single-problem-stays-plain-notes-and-answers-042).
- **0.4.1**: `file_tasks` takes optional notes per task on what the model saw in the code (`plannerNotes`, on by
  default), shown in that task's context only under "Notes from a first look at the code (not verified; check before
  relying on them):". Nothing else changes: with the option off, `focus` records exactly what the frozen 0.4.0 build
  records, and on, with no notes filed, it differs only in the `file_tasks` definition and the feature lists
  (`test/v41-compat.test.js`).
- **0.4.0**: every `focus` session is a task list (the request is task 1 when nothing is filed; a new user message is a
  new task; `continueTexts`), a step list per task in opencode's todo list (one follow-up for an unsplit request's open
  steps), the compaction handling always on and scoped to the current task (checklist for the summarizer; after the
  summary the request's words, the step list and the todo-list line; "Continue with the task."), and the filing tool
  texts ask for the request's own words (the planning block stays 0.3.2's, plus the step-list line). Each behind an option, on by default; with the four off, `focus` records exactly
  what the frozen 0.3.2 build records (`test/v4-compat.test.js`). The handoff keeps 0.3.2's facts-only wording.

- **0.3.2**: the handoff's description (`finish_task`, `give_up_task`) no longer ends with `Write "none" if nothing.`,
  in both its wordings (with and without the file map). Nothing else changes: `test/focus32-plugin.test.js` checks
  that `focus` records exactly what the frozen 0.3.1 build records once that sentence is taken out, and with the three
  features off `focus` is 0.3.0's minus that sentence (`test/compat.test.js`).
- **0.3.1**: `focus` gains the file map, the test-discipline line and the requirements check in the closing request
  (all on by default; with `fileMap: false, testRule: false, requirementsCheck: false` it is 0.3.0's `focus` exactly,
  which `test/compat.test.js` checks against the frozen 0.3.0 build).
- **0.3.0**: adds `focus` (the clean slate per task, the task context, handoffs instead of summaries) and makes it the
  default. `tasks` and
  `enforce` behave exactly as in 0.2.0: `test/compat.test.js` compares every string the model can see, and the
  conversation it is shown, against the frozen 0.2.0 build.
- **0.2.0**: `tasks`.
- **0.1.0** (the first commit): the same task list, but the agent also wrote, for every task, how to tell it was done,
  and had to say how it verified each task before closing it. In our use those per-task checks cost a lot of time and
  output and rarely changed what got fixed. 0.2.0 replaces it.

## License

MIT: see `LICENSE`.
