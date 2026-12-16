// 0.4.4-cb3.1 (candidate B3 build 2; ai-5b 12-03): bash writes are writes. Inkling changes files through bash (83 of 96 runs wrote only that
// way), so cb3's gate -- edit / write / multiedit / patch / apply_patch -- never fired for it. bashWriteGate (on with todoBeforeWrite):
// a bash command that changes a file (core.bashWrites, its rules documented over it in src/core.js) is gated as a write, with the same
// refusal and strike / escape rule; a read, a search or a test / build run never is. Off = 0.4.4-cb3 exactly (the frozen fixture).
// Failing-first: OTD_IMPL_FILE=test/fixtures/opencode-task-driver-0.4.4-cb3.js (the gate tests fail on cb3; the detector table is core's).
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
// 0.4.4-cb4: this file checks the builds before it, at their values (investigateFirst: false in make)
import * as core from "../src/core.js";
import { runScript } from "./script.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CB3 = path.join(HERE, "fixtures/opencode-task-driver-0.4.4-cb3.js");
const IMPLS = process.env.OTD_IMPL_FILE ? { [path.basename(process.env.OTD_IMPL_FILE)]: path.resolve(process.env.OTD_IMPL_FILE) }
  : { src: path.join(HERE, "../src/plugin.js"), dist: path.join(HERE, "../dist/opencode-task-driver.js") };
const REFUSED = "Not run: before your first change, write a short step list for this task with todowrite.";
const SID = "ses_cb31";
const ev = (type, properties) => ({ event: { type, properties } });
const ctx = { sessionID: SID, messageID: "m", agent: "build" };
let clock = 1000;

// command shapes seen in real agent sessions (paths and code made generic), and other shapes a write can take
const APPSTATE = "cd ~/projects/app && python3 - <<'EOF'\nimport re\np='src/utils/state.js'\ns=open(p).read()\nold=\"\"\"    user.lastSeen = now();\n    await save(user);\"\"\"\nnew=\"\"\"    // a targeted update: the cached user object may be stale\n    await store.update(user.id, { lastSeen: now() });\"\"\"\nassert old in s\ns=s.replace(old,new)\nopen(p,'w').write(s)\nprint(\"done\")\nEOF";   // a whole-file rewrite through a python heredoc
const WRITES = [
  APPSTATE,
  "cat > test/scratch.test.js <<'EOF'\nimport { describe, it } from 'vitest';\ndescribe('x', () => { it('y', () => {}); });\nEOF\nnpx vitest run test/scratch.test.js 2>&1 | tail -20",
  "cd ~/projects/app && sed -i 's/oldName/newName/g' src/utils/names.js",
  "sed -i.bak -e 's/a/b/' src/a.js", "sed --in-place=.orig 's/a/b/' src/a.js", "sed -Ei 's/(a)/b/' src/a.js",
  "echo 'export const x = 1;' >> src/utils/dateUtils.js",
  "printf 'x\\n' > src/new.js", "npm test > test-output.txt 2>&1", "ls &> listing.txt",
  "perl -pi -e 's/foo/bar/' src/a.js", "perl -i.bak -pe 's/a/b/' src/a.js",
  "echo x | tee -a notes.md", "tee src/a.js <<'EOF'\nx\nEOF",
  "cp /tmp/opencode/main.fixed.py backend/main.py", "mv test/a.test.js test/b.test.js", "mv test/scenarios/x.test.js /tmp/x.bak",
  "rm test/tmp-dup.test.js && npm run build 2>&1 | tail -15", "touch src/new.js", "truncate -s 0 src/a.js", "install -m 644 a.js src/a.js",
  "dd if=/dev/zero of=src/blob bs=1 count=1",
  "patch -p1 < /tmp/opencode/fix.diff", "git apply /tmp/opencode/fix.diff", "git am < 0001.patch", "git checkout -- backend/main.py", "git -C /p checkout -- a.js",
  "git restore src/a.js", "git stash", "git stash push -- src/models/sync.js && npx vitest run 2>&1 | tail -20; git stash pop", "git reset --hard HEAD",
  "node -e \"const fs=require('fs'); fs.writeFileSync('package.json', JSON.stringify({}, null, 2))\"",
  "node -e \"require('fs').promises.writeFile('a.json', '{}')\"",
  "python3 -c \"open('src/a.py','w').write('x')\"", "python3 -c \"import pathlib; pathlib.Path('a.txt').write_text('x')\"",
  "python3 - <<'EOF'\nfrom pathlib import Path\np = Path('backend/store.py')\np.write_text(p.read_text().replace('a', 'b'))\nEOF",
  "python3 << 'PY'\nimport json\nd = json.load(open('package.json'))\nwith open('package.json', 'w') as f:\n    json.dump(d, f, indent=2)\nPY",
  "python - <<'EOF'\nimport shutil\nshutil.copy('a.js', 'b.js')\nEOF", "python3 -c 'import os; os.remove(\"src/old.js\")'",
  "find . -name '*.orig' -delete", "find src -name '*.js' -exec sed -i 's/a/b/' {} +", "ls src/*.bak | xargs rm",
  "bash -c 'echo hi > out.txt'", "sh <<'EOF'\necho x > src/a.js\nEOF", "for f in src/*.js; do sed -i 's/a/b/' \"$f\"; done",
  "if true; then echo x > a.txt; fi", "sudo tee /etc/hosts < h", "env A=1 sed -i 's/a/b/' f", "timeout 60 sed -i 's/a/b/' f",
  "echo x > \"$OUT\"", "ruby -e \"File.write('a.rb', 'x')\"", "npx prettier --write src/a.js", "npx eslint --fix src",
  "x=$(echo hi > a.txt)", "deno eval \"Deno.writeTextFileSync('a.txt', 'x')\"",
];
const READS = [
  "cd ~/projects/app && grep -rn \"settings\" src --include=\"*.js\" -l | head -20",
  "cd ~/projects/app && sed -n '1,140p' src/models/db.js", "sed 's/a/b/' src/a.js", "sed -n '/-i/p' src/a.js",
  "cd ~/projects/app && cat package.json | grep -A15 '\"scripts\"'",
  "cd ~/projects/app && npx vitest run test/sync.test.js 2>&1 | tail -15",
  "cd ~/projects/app && node --check src/utils/state.js 2>&1 | head; grep -rln \"state\" test | head",
  "npm test > /dev/null 2>&1; echo $?", "npm run build 2>&1 | tail -20", "python3 -m pytest -q 2>&1 | tail -5", "timeout 300 npx vitest run 2>&1 | tail -40",
  "cd backend && python3 - <<'EOF'\nimport re\nsrc = open(\"store.py\").read()\nold = '''def connect(path: str = DB_PATH, readonly: bool = False) -> sqlite3.Connection:'''\nprint(src.count(old))\nEOF",
  "python3 - <<'EOF'\nimport json\nfor line in open('logs/a.jsonl'):\n    print(json.loads(line)['x'])\nEOF",
  "python3 -c \"import json;print(json.load(open('package.json'))['scripts'])\"", "python3 -c \"print(open('a.txt', encoding='ascii').read())\"",
  "python3 -c \"print(open('a.txt', 'r', encoding='utf-8').read())\"", "node -e \"console.log(require('fs').readFileSync('a.js','utf8').length)\"",
  "cat > /tmp/opencode/t.test.js <<'EOF'\nimport { it } from 'vitest';\nEOF", "cd /tmp/opencode && cat > x.py <<'EOF'\nopen('out.json','w')\nEOF",
  "cd /tmp/opencode && python3 - <<'EOF'\nopen('out.json','w').write('{}')\nEOF", "python3 - <<'EOF'\nopen('/tmp/opencode/out.txt','w').write('x')\nEOF",
  "sed 's/a/b/' src/a.js > /tmp/opencode/a.js", "cp src/a.js /tmp/opencode/a.bak", "rm -f /tmp/opencode/x", "cp -r src /tmp/opencode/src-copy",
  "echo \"a > b\" | grep \">\"", "grep -n \"=>\" src/a.js", "ls 2>/dev/null; ls &>/dev/null; ls >&2; ls 2>&1 | tail", "diff <(sort a) <(sort b)",
  "git diff --stat && git status --short && git stash list && git log -3 && git show HEAD:src/a.js | head", "git checkout -b fix-branch", "git stash show -p",
  "git -C /p show HEAD:a.js > /tmp/opencode/a.js", "perl -Mstrict -ne 'print if /x/' src/a.js", "ruby -e 'puts File.read(\"a.rb\")'",
  "echo hi | tee /dev/null", "echo hi | tee /tmp/opencode/log", "find . -name '*.js' -newer package.json", "wc -l src/*.js",
  "cat <<'EOF'\nsome > text\nEOF", "python3 script.py", "node scripts/check.mjs", "grep -c x a | xargs echo",
  "", "   ",
];

test("bashWrites: every write shape counted (a short reason), every read / search / test run free", () => {
  for (const c of WRITES) assert.ok(core.bashWrites(c), `a write: ${c.slice(0, 120)}`);
  for (const c of READS) assert.equal(core.bashWrites(c), null, `not a write: ${c.slice(0, 120)}`);
  assert.equal(core.bashWrites(APPSTATE), "python3 script writes");
  assert.equal(core.bashWrites("echo x > out.txt", "/tmp/opencode"), null, "the workdir: a /tmp directory");
  assert.equal(core.bashWrites("cd /tmp/opencode && echo x > out.txt"), null, "cd into /tmp");
  assert.equal(core.bashWrites("cd /tmp/opencode && cd /home/p && echo x > out.txt"), "redirect to out.txt");
});

test("the 0.4.4-cb3 fixture is B3's first build (sha256 pinned)", () => {
  assert.equal(crypto.createHash("sha256").update(fs.readFileSync(CB3)).digest("hex"), "cbeb69e4b1d8c401e2b6ea7eca96603019a7f072a30d48386f422c2ad8873d98");
});

async function make(file, opts = {}, dir = fs.mkdtempSync(path.join(os.tmpdir(), "otd-cb31-"))) {
  delete process.env.OPENCODE_TASK_DRIVER;
  const mod = await import(pathToFileURL(file).href);
  return { hooks: await mod.TaskDriver({ client: { session: {} }, directory: "/nonexistent-dir" }, { dir, delivery: "file", mode: "focus", continueTexts: ["Please continue."], investigateFirst: false, plainToolDesc: false, ...opts }), dir };
}
const say = (hooks, text) => hooks["chat.message"]({ sessionID: SID, agent: "build" }, { message: {}, parts: [{ type: "text", text }] });
const step = async (hooks) => { await hooks["experimental.chat.messages.transform"]({}, { messages: [{ info: { id: "u" + clock, sessionID: SID, role: "user", time: { created: clock++ } }, parts: [] }] }); };
const call = async (hooks, tool, args = {}) => { try { await hooks["tool.execute.before"]({ tool, sessionID: SID, callID: "c" }, { args }); return null; } catch (e) { return e.message; } };
const bash = (hooks, command, workdir) => call(hooks, "bash", { command, description: "x", ...(workdir ? { workdir } : {}) });
const todowrite = async (hooks, items) => { const todos = items.map(([content, status]) => ({ content, status, priority: "high" })); const r = await call(hooks, "todowrite", { todos }); await hooks.event(ev("todo.updated", { sessionID: SID, todos })); return r; };
const events = (dir) => fs.readFileSync(path.join(dir, ".events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
const gate = (dir) => events(dir).filter((e) => e.gate === "write").map((e) => [e.event, e.task, e.outcome || e.tool, e.bash || null]);
const state = (dir) => JSON.parse(fs.readFileSync(path.join(dir, SID + ".json"), "utf8"));
async function single(file, opts) { const x = await make(file, opts); await say(x.hooks, "Fix it."); await step(x.hooks); await x.hooks.tool.start_single_task.execute({}, ctx); await step(x.hooks); return x; }

for (const [impl, file] of Object.entries(IMPLS)) {
  test(`[${impl}] the feature: bash-write-gate with the gate; off with bashWriteGate: false or the gate off`, async () => {
    const f = async (o) => events((await make(file, o)).dir)[0].features;
    if (!process.env.OTD_IMPL_FILE) assert.equal(events((await make(file)).dir)[0].version, "0.4.6");
    assert.ok((await f()).includes("bash-write-gate"));
    for (const o of [{ bashWriteGate: false }, { todoBeforeWrite: false }, { todo: true }]) assert.equal((await f(o)).includes("bash-write-gate"), false, JSON.stringify(o));
  });

  test(`[${impl}] one task: a bash write before the list is refused (the same text), reads / tests run; after the list it runs`, async () => {
    const x = await single(file);
    for (const c of READS.slice(0, 12)) assert.equal(await bash(x.hooks, c), null, c.slice(0, 80));
    assert.equal(await bash(x.hooks, APPSTATE), REFUSED);
    await step(x.hooks); assert.equal(await bash(x.hooks, "sed -i 's/a/b/' src/a.js"), REFUSED);
    await step(x.hooks); assert.equal(await todowrite(x.hooks, [["fix the heartbeat", "in_progress"]]), null);
    await step(x.hooks); assert.equal(await bash(x.hooks, APPSTATE), null); assert.equal(await call(x.hooks, "edit", {}), null);
    assert.deepEqual(gate(x.dir), [["todo-refused", 1, "bash", "python3 script writes"], ["todo-refused", 1, "bash", "sed -i"], ["todo-first", 1, "written", "python3 script writes"]]);
    assert.deepEqual([state(x.dir).tasks[0].write_gate.refused_tools, state(x.dir).tasks[0].write_gate.strikes], [["bash", "bash"], 2]);
  });

  test(`[${impl}] bash writes and edits share the strikes: one per step; the 3rd step's write runs (skipped); a /tmp workdir is free`, async () => {
    const x = await single(file);
    assert.equal(await call(x.hooks, "edit", {}), REFUSED); assert.equal(await bash(x.hooks, "echo x >> notes.md"), REFUSED, "same step");
    assert.equal(await bash(x.hooks, "echo x > out.txt", "/tmp/opencode"), null, "a scratch file");
    await step(x.hooks); assert.equal(await bash(x.hooks, "cat > test/a.test.js <<'EOF'\nx\nEOF"), REFUSED);
    await step(x.hooks); assert.equal(await bash(x.hooks, "rm test/a.test.js"), null, "the 3rd strike runs");
    await step(x.hooks); assert.equal(await bash(x.hooks, "git checkout -- src/a.js"), null);
    const g = state(x.dir).tasks[0].write_gate; assert.deepEqual([g.outcome, g.strikes, g.refused], ["skipped", 3, 3]);
    assert.deepEqual(gate(x.dir).at(-1), ["todo-first", 1, "skipped", "rm"]);
  });

  test(`[${impl}] a composite: each task's own list -- task 1's does not open task 2's bash writes`, async () => {
    const x = await make(file); await say(x.hooks, "Fix A. Also B."); await step(x.hooks);
    await x.hooks.tool.start_multi_task.execute({}, ctx); await step(x.hooks);
    assert.match(await bash(x.hooks, "sed -i 's/a/b/' src/a.js"), /^Not run: the task list is started and its tasks are not filed yet/, "file-first's turn");
    await x.hooks.tool.file_tasks.execute({ tasks: [{ title: "A", details: "Fix A." }, { title: "B", details: "Fix B." }] }, ctx); await step(x.hooks);
    assert.equal(await bash(x.hooks, "grep -rn x src | head"), null);
    assert.equal(await bash(x.hooks, "python3 -c \"open('src/a.py','w').write('x')\""), REFUSED);
    await step(x.hooks); await todowrite(x.hooks, [["fix A", "in_progress"]]);
    await step(x.hooks); assert.equal(await bash(x.hooks, "python3 -c \"open('src/a.py','w').write('x')\""), null);
    await x.hooks.tool.finish_task.execute({ id: 1, handoff: "h", report: "r" }, ctx); await step(x.hooks);
    assert.equal(await bash(x.hooks, "echo b > src/b.js"), REFUSED, "task 2 has no list of its own");
    await step(x.hooks); await todowrite(x.hooks, [["fix B", "in_progress"]]); await step(x.hooks);
    assert.equal(await bash(x.hooks, "echo b > src/b.js"), null);
    assert.deepEqual(gate(x.dir).map((e) => e.slice(0, 3)), [["todo-refused", 1, "bash"], ["todo-first", 1, "written"], ["todo-refused", 2, "bash"], ["todo-first", 2, "written"]]);
  });

  test(`[${impl}] bashWriteGate: false is cb3: bash never gated, edits still are`, async () => {
    const x = await single(file, { bashWriteGate: false });
    assert.equal(await bash(x.hooks, APPSTATE), null); assert.equal(await call(x.hooks, "edit", {}), REFUSED);
  });
}

// off, the record is the frozen cb3 build's: every string the model sees, every state file and event (test/script.mjs)
for (const [impl, file] of Object.entries({ src: path.join(HERE, "../src/plugin.js"), dist: path.join(HERE, "../dist/opencode-task-driver.js") })) {
  test(`[${impl}] bashWriteGate off records exactly what 0.4.4-cb3 recorded (runScript, both deliveries, B3's and B2's settings)`, async () => {
    for (const delivery of ["prompt", "file"]) for (const extra of [{}, { todoBeforeWrite: false }, { singleCheck: true }, { todo: true }])
      assert.deepEqual(await runScript(file, "focus", delivery, { ...extra, bashWriteGate: false, investigateFirst: false, edgeCheck: false, improveCheck: false, continueLast: false, multiTurnReset: false, directPath: false, dividerSplit: false, resumeFrame: false, collectedClose: false, plainToolDesc: false }), await runScript(CB3, "focus", delivery, extra), JSON.stringify([delivery, extra]));
  });
  test(`[${impl}] cb3's own bash-free gate scenario is unchanged with the bash gate on (edits refused, the list opens them)`, async () => {
    const run = async (f) => {
      const x = await single(f); const r = [await call(x.hooks, "edit", {}), await bash(x.hooks, "ls")];
      await step(x.hooks); await todowrite(x.hooks, [["a", "pending"]]); await step(x.hooks); r.push(await call(x.hooks, "write", {}));
      return [r, gate(x.dir).map((e) => e.slice(0, 3)), { ...state(x.dir).tasks[0].write_gate, strike_step: "<step>" }];   // a step key names its process
    };
    assert.deepEqual(await run(file), await run(CB3));
  });
}
