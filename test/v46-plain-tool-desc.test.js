// 0.4.6 (plainToolDesc, on by default): every active OpenCode tool gets `plain_english_description` in its JSON schema
// (both existing jsonSchema tools and Effect-Schema built-in AST tools) and explains the required field in the system prompt,
// without altering output.parameters so omitting it never blocks a tool call.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const IMPLS = process.env.OTD_IMPL_FILE
  ? { [path.basename(process.env.OTD_IMPL_FILE)]: path.resolve(process.env.OTD_IMPL_FILE) }
  : { src: path.join(HERE, "../src/plugin.js"), dist: path.join(HERE, "../dist/opencode-task-driver.js") };

const SID = "ses_v46";
async function make(file, opts = {}) {
  delete process.env.OPENCODE_TASK_DRIVER;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "otd-v46-"));
  const mod = await import(pathToFileURL(file).href + "?" + Math.random());
  const hooks = await mod.TaskDriver({ client: { session: {} }, directory: "/nonexistent-dir" }, { dir, delivery: "file", mode: "focus", ...opts });
  return { hooks, dir };
}

for (const [impl, file] of Object.entries(IMPLS)) {
  test(`[${impl}] tool.definition injects required plain_english_description into built-in AST and plugin jsonSchema tools`, async () => {
    const { hooks } = await make(file);
    const bashParams = {
      ast: {
        _tag: "Objects",
        propertySignatures: [
          { name: "command", type: { _tag: "String", annotations: { description: "Command" } } },
          { name: "timeout", type: { _tag: "Union", types: [{ _tag: "Number" }, { _tag: "Undefined" }] } },
        ],
      },
    };
    const bashOut = { description: "Run command", parameters: bashParams, jsonSchema: undefined };
    await hooks["tool.definition"]({ toolID: "bash" }, bashOut);
    assert.strictEqual(bashOut.parameters, bashParams, "runtime validator parameters stays untouched (omitting never blocks)");
    assert.ok(bashOut.jsonSchema && bashOut.jsonSchema.properties.plain_english_description);
    assert.strictEqual(bashOut.jsonSchema.properties.plain_english_description.type, "string");
    assert.deepStrictEqual(bashOut.jsonSchema.required, ["command", "plain_english_description"]);

    const wfOut = {
      description: "Fetch URL",
      parameters: { ast: { _tag: "Objects", propertySignatures: [
        { name: "url", type: { _tag: "String" } },
        { name: "format", type: { _tag: "Union", encoding: [{ to: { _tag: "Union", context: { isOptional: true } } }] } },
      ] } },
      jsonSchema: undefined,
    };
    await hooks["tool.definition"]({ toolID: "webfetch" }, wfOut);
    assert.deepStrictEqual(wfOut.jsonSchema.required, ["url", "plain_english_description"]);

    const pluginOut = {
      description: "Custom",
      parameters: {},
      jsonSchema: { type: "object", properties: { foo: { type: "number" } }, required: ["foo"] },
    };
    await hooks["tool.definition"]({ toolID: "custom" }, pluginOut);
    assert.ok(pluginOut.jsonSchema.properties.plain_english_description);
    assert.deepStrictEqual(pluginOut.jsonSchema.required, ["foo", "plain_english_description"]);

    // Task tools (even when hide_tools sets description to "") still carry plain_english_description
    const hiddenOut = { description: hooks.tool.task_note.description, parameters: {}, jsonSchema: { type: "object", properties: {}, required: [] } };
    await hooks["tool.definition"]({ toolID: "task_note" }, hiddenOut);
    assert.strictEqual(hiddenOut.description, "");
    assert.ok(hiddenOut.jsonSchema.properties.plain_english_description);
    assert.deepStrictEqual(hiddenOut.jsonSchema.required, ["plain_english_description"]);
  });

  test(`[${impl}] system.transform explains required plain_english_description and off disables schema & prompt edits`, async () => {
    const on = await make(file);
    await on.hooks["chat.message"]({ sessionID: SID, agent: "build" }, { message: {}, parts: [{ type: "text", text: "Check files" }] });
    await on.hooks["experimental.chat.messages.transform"]({}, { messages: [{ info: { id: "u1", sessionID: SID, role: "user", time: { created: 1 } }, parts: [{ id: "p1", type: "text", text: "Check files" }] }] });
    const sys = { system: ["You are opencode."] };
    await on.hooks["experimental.chat.system.transform"]({ sessionID: SID }, sys);
    assert.match(sys.system[0], /plain_english_description/);

    const off = await make(file, { plainToolDesc: false });
    const out = { description: "Run command", parameters: { ast: { _tag: "Objects", propertySignatures: [{ name: "command", type: { _tag: "String" } }] } }, jsonSchema: undefined };
    await off.hooks["tool.definition"]({ toolID: "bash" }, out);
    assert.strictEqual(out.jsonSchema, undefined);
  });
}
