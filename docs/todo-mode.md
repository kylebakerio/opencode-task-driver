# Todo mode (design note; not built)

0.4.4-c1 ships with the todo list off: `options.todo` is false, no text mentions a list, `todowrite` is not in the model's tool
list on either path. This note is for a later toggle "done right": a list the agent keeps up to date, without the costs the forced list
had in 0.4.3-1 and 0.4.3-2 (a first call spent on a list written before any reading, items that name activities, a list that is
written once and goes stale, a reminder that asks for a list update in the same message as other work).

## The seam

- `src/core.js` `todoOn(state)`: every todo text and hook asks it first (`stepsOn`, `todoFirstOn`, `todoEndOn`, the single reply, the
  summarizer's list, the ask after a summary). `src/plugin.js` `todo`: the option, the features that depend on it, and whether
  `todowrite` is marked off.
- On today means 0.4.3-2's behaviour, unchanged. A new mode replaces what is behind the seam; nothing in front of it changes.

## What to weigh

| piece | for | against |
|---|---|---|
| Ask for the list only before the first file change, never before reading | items come from what the code shows; nothing is spent on a task that turns out small | the refusal lands on an `edit` / `write` the model has already composed, and it must send it again; a change made through `bash` is seen only afterwards |
| Items are outcomes from the request ("the saved setting survives a restart"), not activities ("look at the code") | the end check then asks about the request; works after a summary | has to be asked in one plain line; weak models copy the line |
| One stale-list line appended to a tool result, only when the list has not changed for several calls after an edit or a test run | arrives where the model is looking; costs nothing while the list is current | one more sentence the model may answer in prose; needs a hard limit (once per N calls, M per session) |
| A separate last turn: "update the list", nothing else | one clear step; the list is right in the sidebar and for the next message | one extra model request per session; must not run when the list is already complete |

## Rules for whatever is built

1. One step per turn: no text asks for a list update and for other work at once.
2. Never a refusal before the first file change; at most one refusal, then the work goes on.
3. A reminder names the items, is one line, and stops at a fixed number per session.
4. Off means off: no text, no hook, the tool not shown.
5. Measure on paired problems with the todo list off as the other arm: passes first, then requests and tokens per run.

## Open questions

- Does showing `todowrite` without any text already bring the list back for the models that like it? (A cheaper first arm.)
- On the multi path the task list is the plan: should a per-task list exist at all, or only the last-turn update?
- A change of the tool list re-reads the prompt, so the toggle belongs to a session's start, never mid-session.
