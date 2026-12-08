// prompts/: the system prompts the releases were measured with -- v1.3 (0.4.3-2) and v1.3b (0.4.4: v1.3 without its "Work out
// the cause" sentence, which 0.4.4's start_single_task reply and step-list line say instead) -- and the small plugin that puts
// one in place of opencode's own instructions. All pinned by sha256: they are the files those runs used, byte for byte.
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROMPT = path.join(HERE, "../prompts/v1-3.md");
const PROMPT_B = path.join(HERE, "../prompts/v1-3b.md");
const CAUSE = " Work out the cause before you change anything, and fix the cause rather than the symptom.";
const PLUGIN = path.join(HERE, "../prompts/system-prompt.js");
const sha = (f) => crypto.createHash("sha256").update(fs.readFileSync(f)).digest("hex");
const ENV = "You are powered by the model named m. The exact model ID is p/m\nHere is some useful information about the environment you are running in:\n<env>\n  Working directory: /w\n</env>\n";
const AGENTS = "Instructions from: /w/AGENTS.md\n# Notes\n- the project's own text\n";
const OWN = "You are opencode, an interactive CLI tool that helps users with software engineering tasks.\n\nBe concise.\n";

test("the prompt and the plugin are the tested files (sha256 pinned)", () => {
  assert.equal(sha(PROMPT), "49c05b46b95c83ba0a547c978b715ac2976a9efb76a4573c4399f118e1d5be38");
  assert.equal(sha(PLUGIN), "cade1bb37241b67de1efb8dad990c9fd507f1c9b7a8ec67a9473a4842db73790");
  assert.equal(sha(PROMPT_B), "baaa2479874ce99bc39480f5ccf92775b869c7666ec4d92d2e056f35f2db2669");
});

test("v1.3b is v1.3 without its one cause sentence, nothing else", () => {
  const a = fs.readFileSync(PROMPT, "utf8"), b = fs.readFileSync(PROMPT_B, "utf8");
  assert.equal(a.split(CAUSE).length, 2, "the sentence is in v1.3 once");
  assert.equal(a.replace(CAUSE, ""), b);
  assert.equal(b, b.trim());
  for (const h of ["# How to work", "# Questions", "# Understand before changing", "# Check your work", "# Using tools", "# Final message"]) assert.ok(b.includes(h + "\n"), h);
  assert.doesNotMatch(b, /benchmark|grading|graded|hidden test|evaluat/i);
});

test("the prompt is used exactly as it is: no surrounding whitespace, plain workflow language", () => {
  const text = fs.readFileSync(PROMPT, "utf8");
  assert.equal(text, text.trim());
  for (const h of ["# How to work", "# Questions", "# Understand before changing", "# Check your work", "# Using tools", "# Final message"]) assert.ok(text.includes(h + "\n"), h);
  assert.doesNotMatch(text, /benchmark|grading|graded|hidden test|evaluat/i);
});

test("the plugin replaces opencode's own instructions with the prompt and keeps everything after them", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "otd-sp-"));
  const dst = path.join(dir, "system-prompt.mjs");
  fs.copyFileSync(PLUGIN, dst);
  const { SystemPrompt } = await import(pathToFileURL(dst).href);
  const hooks = await SystemPrompt({ directory: dir }, { file: PROMPT, dir });
  const prompt = fs.readFileSync(PROMPT, "utf8");
  const run = async (system) => { const out = { system: [...system] }; await hooks["experimental.chat.system.transform"]({ sessionID: "s", model: {} }, out); return out.system; };
  assert.deepEqual(await run([OWN + ENV + AGENTS]), [prompt + "\n" + ENV + AGENTS]);
  const title = "You are a title generator. You output ONLY a thread title. Nothing else.";
  assert.deepEqual(await run([title]), [title]);                            // other agents' own prompts are left alone
  const events = fs.readFileSync(path.join(dir, ".events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(events[0].event, "loaded");
  assert.equal(events[0].sha256, "49c05b46b95c83ba0a547c978b715ac2976a9efb76a4573c4399f118e1d5be38");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("the plugin puts v1.3b in place the same way", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "otd-spb-"));
  const dst = path.join(dir, "system-prompt.mjs");
  fs.copyFileSync(PLUGIN, dst);
  const { SystemPrompt } = await import(pathToFileURL(dst).href);
  const hooks = await SystemPrompt({ directory: dir }, { file: PROMPT_B, dir });
  const out = { system: [OWN + ENV + AGENTS] };
  await hooks["experimental.chat.system.transform"]({ sessionID: "s", model: {} }, out);
  assert.deepEqual(out.system, [fs.readFileSync(PROMPT_B, "utf8") + "\n" + ENV + AGENTS]);
  const events = fs.readFileSync(path.join(dir, ".events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(events[0].sha256, "baaa2479874ce99bc39480f5ccf92775b869c7666ec4d92d2e056f35f2db2669");
  fs.rmSync(dir, { recursive: true, force: true });
});
