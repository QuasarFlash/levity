import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AcpConnection } from "../src/agy/acpConnection";
import { checkLayout } from "../src/agents/brainCompat";
import { applyTranscriptLine, BrainReader, emptyTranscript, isErrorResultText } from "../src/agents/brain";
import { AgentDefinitions } from "../src/agents/definitions";
import { AgentWatcher } from "../src/agents/watcher";
import { QuotaQueue, waitDelay } from "../src/features/quotaQueue";
import { TurnMeter } from "../src/features/turnMeter";
import { searchSessionsAsync } from "../src/sessions/search";
import { buildReplay } from "../src/agents/replay";
import type { AgentSupport, UsageGroup } from "../src/shared/protocol";

const tmpDirs: string[] = [];
const mkTmp = (p: string) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); tmpDirs.push(d); return d; };
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

test("AcpConnection: spawn error rejects start() immediately without waiting 60s", async () => {
  const conn = new AcpConnection(
    path.join(os.tmpdir(), "definitely-nonexistent-agy-binary-" + Date.now()),
    undefined,
    async () => null,
    () => {},
  );
  const t0 = Date.now();
  await assert.rejects(() => conn.start("0.5.2"), /process error|exited|ENOENT/i);
  assert.ok(Date.now() - t0 < 5_000, "spawn error should fail fast instead of hitting 60s timeout");
  conn.dispose();
});

test("AcpConnection: dispose() immediately rejects pending requests", async () => {
  // Echtes Hilfsskript `acp` im Temp-Ordner, damit `node acp` offen bleibt und auf stdin wartet
  const dir = mkTmp("lv-acp-hold-");
  fs.writeFileSync(path.join(dir, "acp"), "setTimeout(() => {}, 30000);\n");
  const conn = new AcpConnection(process.execPath, dir, async () => null, () => {});
  const startP = conn.start("0.5.2");
  // Ablehnung sofort abfangen, damit es unter keinem OS zu einer UnhandledRejection kommt
  const rejection = assert.rejects(() => startP, /disposed/i);
  await new Promise((r) => setTimeout(r, 80));
  conn.dispose();
  await rejection;
});

test("brainCompat: firstJsonLine handles transcript lines larger than 64 KB", () => {
  const root = mkTmp("lv-bigline-");
  const tf = path.join(root, "s1", ".system_generated", "logs", "transcript.jsonl");
  fs.mkdirSync(path.dirname(tf), { recursive: true });
  const big = JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "x".repeat(90_000) });
  fs.writeFileSync(tf, big + "\n");
  assert.deepEqual(checkLayout(root, "s1"), { layout: "ok" });

  // Falsches Schema über 64 KB wird ebenfalls sicher erkannt (nicht fälschlich "ok")
  const bad = JSON.stringify({ wrong_field: "y".repeat(90_000) });
  fs.writeFileSync(tf, bad + "\n");
  assert.equal(checkLayout(root, "s1").layout, "unknown");
});

test("AgentWatcher: hysteresis avoids flickering on single unknown check & evicts cache on dispose", () => {
  const root = mkTmp("lv-watch-");
  const sys = path.join(root, "s1", ".system_generated");
  fs.mkdirSync(path.join(sys, "logs"), { recursive: true });
  fs.writeFileSync(path.join(sys, "logs", "transcript.jsonl"), JSON.stringify({ step_index: 0, type: "PLANNER_RESPONSE", content: "hi", status: "DONE", created_at: new Date().toISOString() }) + "\n");

  const reader = new BrainReader(root);
  const defs = new AgentDefinitions(() => undefined);
  const supports: AgentSupport[] = [];
  const watcher = new AgentWatcher(
    "s1",
    reader,
    defs,
    () => ({ busy: false, title: "Main" }),
    () => {},
    () => {},
    () => {},
    () => "1.5.27",
    (s) => supports.push(s),
  );
  assert.equal(watcher.current.length, 1);

  // Ungültiges Schema schreiben: erst beim 3. aufeinanderfolgenden Fehl-Tick wird unavailable gemeldet
  fs.writeFileSync(path.join(sys, "logs", "transcript.jsonl"), JSON.stringify({ unexpected: true }) + "\n");
  watcher.poke(); // streak 1
  assert.notEqual(watcher.currentSupport?.status, "unavailable");
  watcher.poke(); // streak 2
  assert.notEqual(watcher.currentSupport?.status, "unavailable");
  watcher.poke(); // streak 3 -> unavailable
  assert.equal(watcher.currentSupport?.status, "unavailable");

  watcher.dispose();
  assert.ok(supports.some((s) => s.status === "unavailable"));
});

test("QuotaQueue and TurnMeter: queuing, cancellation, and receipt calculation", async () => {
  assert.ok(waitDelay(undefined) >= 60_000);
  const posted: unknown[] = [];
  const target = {
    configOptions: [{ id: "model", name: "Model", type: "select" as const, currentValue: "m1", options: [{ value: "m1", name: "Claude Sonnet" }] }],
    post: (m: unknown) => { posted.push(m); },
  };
  const usage: UsageGroup[] = [{ name: "Claude", description: "Models within this group: Claude Sonnet", buckets: [{ id: "w", name: "W", window: "weekly", remainingFraction: 0, resetTime: new Date(Date.now() + 3600_000).toISOString() }] }];
  const q = new QuotaQueue(() => usage, async () => usage, () => {});
  q.queue(target, "hello");
  assert.equal((posted[0] as { type: string }).type, "quotaWait");
  q.cancel(target);
  assert.equal((posted[1] as { wait: unknown }).wait, null);
  q.dispose();

  let call = 0;
  const beforeUsage: UsageGroup[] = [{ name: "Gemini", buckets: [{ id: "w", name: "W", window: "weekly", remainingFraction: 0.8 }] }];
  const afterUsage: UsageGroup[] = [{ name: "Gemini", buckets: [{ id: "w", name: "W", window: "weekly", remainingFraction: 0.7 }] }];
  const meter = new TurnMeter({
    freshUsage: async () => (++call === 1 ? beforeUsage : afterUsage),
    nodes: () => [],
    budget: () => 0,
    onBudget: () => {},
  });
  const key = {};
  meter.start(key, "s1");
  const receipt = await meter.finish(key, "s1");
  assert.ok(receipt);
  assert.equal(receipt.buckets.length, 1);
  assert.ok(Math.abs(receipt.buckets[0].used - 0.1) < 1e-6);
  assert.equal(receipt.quotaUnknown, undefined);

  // Claude: always a receipt; "no change" only when both readings worked
  for (const [reads, unknown] of [[[beforeUsage, beforeUsage], undefined], [[undefined, beforeUsage], true]] as const) {
    let n = 0;
    const claude = new TurnMeter({ freshUsage: async () => reads[n++], nodes: () => [], budget: () => 0, onBudget: () => {}, always: true });
    claude.start(key, "s2");
    const r = await claude.finish(key, "s2");
    assert.deepEqual(r?.buckets, []);
    assert.equal(r?.quotaUnknown, unknown);
  }
  meter.dispose();
});

test("searchSessionsAsync: finds matches asynchronously and honors AbortSignal", async () => {
  const root = mkTmp("lv-asearch-");
  const tf = path.join(root, "sess1", ".system_generated", "logs", "transcript.jsonl");
  fs.mkdirSync(path.dirname(tf), { recursive: true });
  fs.writeFileSync(tf, JSON.stringify({ type: "USER_INPUT", content: "<USER_REQUEST>Investigate async search performance</USER_REQUEST>" }) + "\n");

  const hits = await searchSessionsAsync(root, ["sess1", "../escape"], "async search");
  assert.equal(hits.length, 1);
  assert.equal(hits[0].sessionId, "sess1");
  assert.match(hits[0].snippet, /async search/i);

  const ctrl = new AbortController();
  ctrl.abort();
  const aborted = await searchSessionsAsync(root, ["sess1"], "async search", { signal: ctrl.signal });
  assert.deepEqual(aborted, []);
});

test("buildReplay: builds scrubbed timeline with agents and messages", () => {
  const root = mkTmp("lv-breplay-");
  const sys = path.join(root, "s1", ".system_generated");
  fs.mkdirSync(path.join(sys, "logs"), { recursive: true });
  fs.writeFileSync(path.join(sys, "logs", "transcript.jsonl"), [
    JSON.stringify({ step_index: 0, type: "PLANNER_RESPONSE", content: "Checking C:\\Users\\dev\\repo\\a.ts", status: "DONE", created_at: "2026-12-14T10:00:00Z", input_tokens: 100, output_tokens: 50 }),
  ].join("\n") + "\n");
  const data = buildReplay(root, "s1", { title: "Audit C:\\Users\\dev\\repo", workspace: "C:\\Users\\dev\\repo", home: "C:\\Users\\dev", locale: "de", version: "0.5.2" });
  assert.equal(data.title, "Audit .");
  assert.equal(data.agents.length, 1);
  assert.equal(data.agents[0].steps[0].label, "Checking .\\a.ts");
});

test("applyTranscriptLine: attaches tokens only to first emitted step of multi-tool PLANNER_RESPONSE", () => {
  const st = emptyTranscript();
  applyTranscriptLine(st, {
    step_index: 1,
    type: "PLANNER_RESPONSE",
    content: "Reading files now.",
    status: "DONE",
    created_at: "2026-12-14T10:00:01Z",
    input_tokens: 12000,
    output_tokens: 400,
    cache_read_tokens: 8000,
    tool_calls: [
      { name: "read_file", args: { Path: JSON.stringify("src/a.ts") } },
      { name: "read_file", args: { Path: JSON.stringify("src/b.ts") } },
    ],
  });
  assert.equal(st.steps.length, 3);
  assert.deepEqual(st.steps[0].tokens, { input: 12000, output: 400, cache: 8000 });
  assert.equal(st.steps[1].tokens, undefined);
  assert.equal(st.steps[2].tokens, undefined);
  const sumIn = st.steps.reduce((acc, s) => acc + (s.tokens?.input ?? 0), 0);
  const sumOut = st.steps.reduce((acc, s) => acc + (s.tokens?.output ?? 0), 0);
  const sumCache = st.steps.reduce((acc, s) => acc + (s.tokens?.cache ?? 0), 0);
  assert.equal(sumIn, st.tokens.input);
  assert.equal(sumOut, st.tokens.output);
  assert.equal(sumCache, st.tokens.cache);

  // When text is empty, tokens attach to the first tool call only
  const st2 = emptyTranscript();
  applyTranscriptLine(st2, {
    step_index: 0,
    type: "PLANNER_RESPONSE",
    content: "   ",
    status: "DONE",
    created_at: "2026-12-14T10:00:02Z",
    input_tokens: 500,
    output_tokens: 50,
    tool_calls: [
      { name: "read_file", args: { Path: JSON.stringify("src/a.ts") } },
      { name: "read_file", args: { Path: JSON.stringify("src/b.ts") } },
    ],
  });
  assert.equal(st2.steps.length, 2);
  assert.deepEqual(st2.steps[0].tokens, { input: 500, output: 50, cache: 0 });
  assert.equal(st2.steps[1].tokens, undefined);
});

test("isErrorResultText: conservatively flags real failures and ignores benign zero-error logs", () => {
  assert.equal(isErrorResultText("Command exited with code 1"), true);
  assert.equal(isErrorResultText("exited with code: 2"), true);
  assert.equal(isErrorResultText("TypeError: undefined is not a function"), true);
  assert.equal(isErrorResultText("Edit failed: target not found"), true);
  assert.equal(isErrorResultText("0 errors, 243 passing"), false);
  assert.equal(isErrorResultText("Completed with no errors"), false);
  assert.equal(isErrorResultText("Process finished with exit code 0"), false);
});

test("buildReplay: populates token breakdown, scrubbed fileOps, conservative isError, and analytics", () => {
  const root = mkTmp("lv-breplay-rich-");
  const sys = path.join(root, "s1", ".system_generated");
  fs.mkdirSync(path.join(sys, "logs"), { recursive: true });
  const ws = "C:\\Users\\dev\\repo";
  fs.writeFileSync(path.join(sys, "logs", "transcript.jsonl"), [
    JSON.stringify({
      step_index: 0,
      type: "PLANNER_RESPONSE",
      content: "Reading and editing",
      status: "DONE",
      created_at: "2026-12-14T10:00:00Z",
      input_tokens: 1000,
      output_tokens: 200,
      cache_read_tokens: 600,
      tool_calls: [
        { name: "read_file", args: { AbsolutePath: JSON.stringify(`${ws}\\src\\a.ts`) } },
        { name: "edit_file", args: { TargetFile: JSON.stringify(`${ws}\\src\\b.ts`) } },
        { name: "write_file", args: { FilePath: JSON.stringify(`${ws}\\src\\c.ts`) } },
        { name: "replace_file_content", args: { File: JSON.stringify(`${ws}\\src\\d.ts`) } },
        { name: "view_file", args: { path: JSON.stringify(`${ws}\\src\\e.ts`) } },
        { name: "run_command", args: { CommandLine: JSON.stringify("npm test") } },
      ],
    }),
    JSON.stringify({ step_index: 1, type: "TOOL_RESULT", content: "Command exited with code 1\nFailed test", created_at: "2026-12-14T10:00:02Z" }),
    JSON.stringify({ step_index: 2, type: "TOOL_RESULT", content: "Error: ENOENT: no such file", created_at: "2026-12-14T10:00:03Z" }),
    JSON.stringify({ step_index: 3, type: "TOOL_RESULT", content: "0 errors, 243 passing", created_at: "2026-12-14T10:00:04Z" }),
  ].join("\n") + "\n");

  const analytics = { turns: 3, weeklyQuotaPct: 42, reserveUsd: 1.25, models: ["gemini-pro"] };
  const data = buildReplay(root, "s1", {
    title: "Rich replay",
    workspace: ws,
    home: "C:\\Users\\dev",
    locale: "en",
    version: "0.5.2",
    analytics,
  });

  assert.deepEqual(data.analytics, analytics);
  const agent = data.agents[0];
  assert.equal(agent.inputTokens, 1000);
  assert.equal(agent.outputTokens, 200);
  assert.equal(agent.cacheTokens, 600);

  const steps = agent.steps;
  assert.deepEqual(steps[0].tokens, { input: 1000, output: 200, cache: 600 });
  assert.equal(steps[1].fileOp, "read");
  assert.equal(steps[1].file, "src/a.ts");
  assert.equal(steps[2].fileOp, "write");
  assert.equal(steps[2].file, "src/b.ts");
  assert.equal(steps[3].fileOp, "write");
  assert.equal(steps[3].file, "src/c.ts");
  assert.equal(steps[4].fileOp, "write");
  assert.equal(steps[4].file, "src/d.ts");
  assert.equal(steps[5].fileOp, "read");
  assert.equal(steps[5].file, "src/e.ts");
  assert.equal(steps[6].fileOp, "exec");
  assert.equal(steps[6].file, undefined);

  assert.equal(steps[7].isError, true);
  assert.equal(steps[8].isError, true);
  assert.equal(steps[9].isError, undefined);
});
