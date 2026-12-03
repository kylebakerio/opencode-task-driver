// 0.4.3-2 = 0.4.3-1 with the start choice's gate in wording B: the gate line, a space, and its ONE_TASK sentence
// (`${GATE} ${ONE_TASK}`). Why: under 0.4.3-1 a model split one bug into tasks for its phases (start_multi_task, then
// one task per phase). Everything else is 0.4.3-1's. Failing-first: these cases fail on 0.4.3-1 (wording A only).
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as core from "../src/core.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const GATE = "Before you start working, call one of these two tools: if the user's request is multiple discrete tasks that can be split up and worked on sequentially, call start_multi_task(); otherwise, if it is one task (even if it may have many sub-tasks as you work towards completion), call start_single_task().";
const ONE_TASK = "Several symptoms of one bug, the steps of one change, and investigating then fixing one problem are each one task.";
const ALL = { file_map: true, test_rule: true, requirements_check: true, implicit_tasks: true, compaction_anchor: true, step_lists: true,
  request_words: true, planner_notes: true, done_notes: true, notes_any_task: true, start_gate: true, lean_tools: true,
  interactive_answers: true, typed_first_message: true, task_wording: true, file_first: true, final_report: true, choice_gate: true,
  single_todo_first: true, single_todo_end_check: true };
const fresh = (extra) => { const s = core.newState("ses_b", "focus", { ...ALL, ...extra }); core.seeRequest(s, "Fix the login loop."); return s; };

test("0.4.3-2: with choice_one_task the gate is wording B (the gate line, a space, the ONE_TASK sentence); off, 0.4.3-1's wording A", () => {
  assert.equal(core.VERSION, "0.4.3-2");
  assert.equal(core.CHOICE_ONE_TASK, ONE_TASK);
  assert.equal(core.CHOICE_BLOCK_B, `<task_planning>\n${GATE} ${ONE_TASK}\n</task_planning>`);
  const b = fresh({ choice_one_task: true });
  assert.equal(core.systemBlock(b), core.CHOICE_BLOCK_B);
  const a = fresh({});
  assert.equal("choice_one_task" in a.features, false);
  assert.equal(core.systemBlock(a), core.CHOICE_BLOCK, "off: wording A");
  assert.equal(core.CHOICE_BLOCK, `<task_planning>\n${GATE}\n</task_planning>`);
  // everything else is 0.4.3-1's: the same refusal, re-prompt, single reply and multi reply
  core.startChoice(b, "single");
  assert.equal(core.systemBlock(b), null);
  assert.doesNotMatch(core.CHOICE_REFUSED + core.CHOICE_FIRST + core.TODO_GUIDE, /Several symptoms/);
});

