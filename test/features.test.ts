import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { forecastExhaustion, windowElapsedFraction } from "../src/shared/forecast";
import { buildQuotaBucketView, prepareQuotaGroups, selectCompactBuckets, summarizeQuotaHealth, visibleQuotaGroups } from "../src/shared/sidebarQuota";
import { AnalyticsStore } from "../src/features/analyticsStore";
import { agentShares, maxUsed, newInputTokens, quotaDelta, tokenSnapshot } from "../src/shared/receipt";
import { Watchdog, detectLoop, isStalled } from "../src/agents/watchdog";
import { eligibilityIssue } from "../src/shared/eligibility";
import { changedLines } from "../src/editor/lineChanges";
import { searchTranscript, snippetAround, searchSessions } from "../src/sessions/search";
import { agentFileContent, agentFromMarkdown, agentToMarkdown, listAgentResources, listStudioAgents, teamPrompt, validateAgent } from "../src/agents/studio";
import { replayHtml, scrubber, stepLabel } from "../src/agents/replay";
import type { AgentNode, StudioAgent, UsageGroup } from "../src/shared/protocol";

const H = 3600_000;
const tmpDirs: string[] = [];
const mkTmp = (prefix: string) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); tmpDirs.push(d); return d; };
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });
const node = (p: Partial<AgentNode>): AgentNode => ({
  id: "a", parentId: "root", typeName: "self", role: "worker", state: "running",
  tokens: { input: 0, output: 0, cache: 0 }, stepCount: 0, steps: [], messages: [], ...p,
});

test("forecast: projects exhaustion before the reset at the current pace", () => {
  const now = Date.parse("2026-12-10T12:00:00Z");
  // Wochenfenster zur Hälfte vorbei, 80 % verbraucht → leer nach weiteren ~0,44 Tagen
  const reset = new Date(now + 3.5 * 24 * H).toISOString();
  const at = forecastExhaustion({ id: "w", name: "w", window: "weekly", remainingFraction: 0.2, resetTime: reset }, now)!;
  assert.ok(at > now && at < Date.parse(reset));
  assert.ok(Math.abs(at - (now + 0.875 * 24 * H)) < H);
  // Langsames Tempo: reicht bis zur Rücksetzung
  assert.equal(forecastExhaustion({ id: "w", name: "w", window: "weekly", remainingFraction: 0.8, resetTime: reset }, now), undefined);
  // Leer oder ohne Fenster: keine Prognose
  assert.equal(forecastExhaustion({ id: "w", name: "w", window: "weekly", remainingFraction: 0, resetTime: reset }, now), undefined);
  assert.equal(forecastExhaustion({ id: "x", name: "x", window: "daily", remainingFraction: 0.5, resetTime: reset }, now), undefined);
});

test("windowElapsedFraction and sidebarQuota: used %, disabled filtering, pace marker, and dual reset/forecast", () => {
  const now = Date.parse("2026-12-10T12:00:00Z");
  const reset = new Date(now + 3.5 * 24 * H).toISOString();
  assert.equal(windowElapsedFraction({ id: "w", name: "w", window: "weekly", remainingFraction: 0.2, resetTime: reset }, now), 0.5);
  assert.equal(windowElapsedFraction({ id: "w", name: "w", window: "weekly", remainingFraction: 0.2, resetTime: new Date(now - H).toISOString() }, now), 1);
  assert.equal(windowElapsedFraction({ id: "w", name: "w", window: "weekly", disabled: true, remainingFraction: 1, resetTime: reset }, now), undefined);
  assert.equal(windowElapsedFraction({ id: "x", name: "x", window: "daily", remainingFraction: 0.5, resetTime: reset }, now), undefined);

  const groups: UsageGroup[] = [
    {
      name: "Gemini Models",
      buckets: [
        { id: "g-w", name: "Weekly", window: "weekly", remainingFraction: 0.2, resetTime: reset },
        { id: "g-5h", name: "5h", window: "5h", disabled: true, remainingFraction: 1 },
      ],
    },
    {
      name: "Claude and GPT",
      buckets: [
        { id: "c-w", name: "Weekly", window: "weekly", remainingFraction: 0.85, resetTime: reset },
      ],
    },
    {
      name: "Legacy",
      buckets: [
        { id: "l-5h", name: "5h", window: "5h", disabled: true, remainingFraction: 1 },
      ],
    },
  ];
  const prepared = prepareQuotaGroups(groups, now);
  assert.equal(prepared.length, 3);
  // Inaktive Buckets werden ausgeblendet, solange aktive vorhanden sind
  assert.deepEqual(prepared[0].buckets.map((b) => b.bucket.id), ["g-w"]);
  const gRow = prepared[0].buckets[0];
  assert.equal(gRow.usedPct, 80);
  assert.equal(gRow.windowElapsedPct, 50);
  assert.equal(gRow.level, "warn");
  // Sowohl Reset als auch Prognose bleiben gleichzeitig erhalten
  assert.equal(gRow.bucket.resetTime, reset);
  assert.ok(gRow.forecastAt && gRow.forecastAt < Date.parse(reset));

  const cRow = prepared[1].buckets[0];
  assert.equal(cRow.usedPct, 15);
  assert.equal(cRow.level, "ok");
  assert.equal(cRow.forecastAt, undefined);

  // Fallback: Gruppe mit ausschließlich deaktivierten Buckets bleibt erhalten
  assert.equal(prepared[2].buckets[0].level, "disabled");

  // Sehr kleiner positiver Rest wird als 99 % verbraucht statt 100 % („Limit erreicht“) dargestellt
  const tiny = buildQuotaBucketView({ id: "t", name: "t", window: "weekly", remainingFraction: 0.004, resetTime: reset }, now);
  assert.equal(tiny.usedPct, 99);
  assert.equal(tiny.level, "warn");
  const zero = buildQuotaBucketView({ id: "z", name: "z", window: "weekly", remainingFraction: 0, resetTime: reset }, now);
  assert.equal(zero.usedPct, 100);
  assert.equal(zero.level, "empty");

  // Kompaktauswahl wählt am stärksten ausgelastete aktive Buckets zuerst
  const top = selectCompactBuckets(prepared, 2);
  assert.deepEqual(top.map((e) => e.item.bucket.id), ["g-w", "c-w"]);

  // Einheitliche Sortierung: 5h immer vor weekly, egal in welcher Reihenfolge die API liefert
  const unsorted = prepareQuotaGroups([
    {
      name: "Gemini",
      buckets: [
        { id: "w", name: "Weekly", window: "weekly", remainingFraction: 0.88, resetTime: reset },
        { id: "h", name: "5h", window: "5h", remainingFraction: 1, resetTime: reset },
      ],
    },
  ], now);
  assert.deepEqual(unsorted[0].buckets.map((b) => b.bucket.id), ["h", "w"]);
  assert.equal(summarizeQuotaHealth(unsorted).level, "ok");

  // Ein einzelner erschöpfter Bucket → empty (nie fälschlich ok)
  const exhausted = prepareQuotaGroups([
    {
      name: "Claude",
      buckets: [
        { id: "h", name: "5h", window: "5h", remainingFraction: 1, resetTime: reset },
        { id: "w", name: "Weekly", window: "weekly", remainingFraction: 0, resetTime: reset },
      ],
    },
  ], now);
  const exHealth = summarizeQuotaHealth(exhausted);
  assert.equal(exHealth.level, "empty");
  assert.equal(exHealth.worst?.bucket.id, "w");
  assert.equal(summarizeQuotaHealth([]).level, "unknown");
});

test("receipt: quota delta per window and token shares per agent", () => {
  const g = (w: number, f: number): UsageGroup[] => [{ name: "Gemini", buckets: [{ id: "w", name: "W", window: "weekly", remainingFraction: w }, { id: "f", name: "F", window: "5h", remainingFraction: f }] }];
  const d = quotaDelta(g(0.6, 0.9), g(0.55, 0.9));
  assert.equal(d.length, 1);
  assert.equal(d[0].window, "weekly");
  assert.ok(Math.abs(d[0].used - 0.05) < 1e-9);
  assert.equal(maxUsed(d, "weekly").toFixed(2), "0.05");
  assert.deepEqual(quotaDelta(g(0.1, 0.1), g(0.9, 0.9)), []); // Rücksetzung dazwischen
  const before = tokenSnapshot([node({ id: "m", parentId: null, tokens: { input: 100, output: 0, cache: 0 } })]);
  const { agents, totalTokens } = agentShares(before, [
    node({ id: "m", parentId: null, tokens: { input: 300, output: 100, cache: 0 } }),
    node({ id: "r", role: "researcher", tokens: { input: 500, output: 100, cache: 0 } }),
  ]);
  assert.equal(totalTokens, 900);
  assert.deepEqual(agents.map((a) => [a.role, a.tokens]), [["researcher", 600], ["Main agent", 300]]);
  assert.ok(Math.abs(agents[0].share - 2 / 3) < 1e-9);
});

test("watchdog: loops, stalls and token burn fire once per agent", () => {
  const call = { index: 0, kind: "tool" as const, tool: "read_file", args: { AbsolutePath: "a.ts" } };
  assert.equal(detectLoop([call, call, call, call]), "read_file");
  assert.equal(detectLoop([call, { ...call, args: { AbsolutePath: "b.ts" } }, call]), undefined);
  const now = Date.now();
  assert.ok(isStalled(node({ lastActivityAt: new Date(now - 11 * 60_000).toISOString() }), now));
  assert.ok(!isStalled(node({ state: "idle", lastActivityAt: new Date(now - 11 * 60_000).toISOString() }), now));
  const w = new Watchdog();
  assert.deepEqual(w.check([node({ steps: [call, call, call, call] })], now).map((a) => a.kind), ["loop"]);
  assert.deepEqual(w.check([node({ steps: [call, call, call, call] })], now), []); // nur einmal
  assert.deepEqual(w.check([node({ id: "b", tokens: { input: 1000, output: 0, cache: 0 } })], now), []);
  assert.deepEqual(w.check([node({ id: "b", tokens: { input: 2_000_000, output: 0, cache: 0 } })], now + 60_000).map((a) => a.kind), ["burn"]);
  assert.deepEqual(w.check([node({ id: "main", parentId: null, steps: [call, call, call, call] })], now), []); // Hauptagent nicht
});

test("eligibility: age vs. account verification, with link", () => {
  assert.equal(eligibilityIssue("Error: Eligibility check failed: … must be 18 years old or older …")?.kind, "age");
  const v = eligibilityIssue("Eligibility check failed: Your current account is not eligible for Antigravity. Verify your account to continue.\nhttps://accounts.google.com/v3/signin/continue?plt=abc&authuser")!;
  assert.equal(v.kind, "verify");
  assert.equal(v.url, "https://accounts.google.com/v3/signin/continue?plt=abc&authuser");
  assert.equal(eligibilityIssue("not signed in"), undefined);
});

test("changedLines marks inserted and modified lines of the new version", () => {
  assert.deepEqual(changedLines("a\nb\nc\n", "a\nB\nc\nd\n"), [1, 3]);
  assert.deepEqual(changedLines(null, "x\ny"), [0, 1]);
  assert.deepEqual(changedLines("a\r\nb\r\n", "a\nb\n"), []);
  assert.deepEqual(changedLines("a\nb\nc", "a\nc"), []); // nur gelöscht
});

test("session search finds user and agent text with a snippet", () => {
  const jsonl = [
    JSON.stringify({ type: "USER_INPUT", content: "<USER_REQUEST>Please refactor the quota card</USER_REQUEST>" }),
    JSON.stringify({ type: "GENERIC", content: "quota card internals" }),
  ].join("\n");
  assert.equal(searchTranscript(jsonl, "QUOTA card"), "Please refactor the quota card");
  assert.equal(searchTranscript(jsonl, "internals"), undefined); // Werkzeugausgaben zählen nicht
  assert.ok(snippetAround("x".repeat(200) + "needle" + "y".repeat(200), 200, 6).startsWith("…"));
  const root = mkTmp("lv-search-");
  fs.mkdirSync(path.join(root, "s1", ".system_generated", "logs"), { recursive: true });
  fs.writeFileSync(path.join(root, "s1", ".system_generated", "logs", "transcript.jsonl"), jsonl);
  assert.deepEqual(searchSessions(root, ["s1", "missing"], "refactor").map((h) => h.sessionId), ["s1"]);
  assert.deepEqual(searchSessions(root, ["s1"], "re"), []); // zu kurz
});

test("studio: definitions round-trip, validation and listing", () => {
  const a: StudioAgent = {
    name: "docs-writer", description: "Writes docs: README and guides", model: "flash", tools: ["read_file", "write_file"],
    subagent: true, mainAgent: false, commandExecutionPolicy: "sandbox", inheritCustomizations: true, mcpServers: [], plugins: [], skills: [],
    body: "# System Prompt\nWrite clear docs.", scope: "workspace",
  };
  const md = agentToMarkdown(a);
  assert.match(md, /^---\nname: docs-writer\ndescription: "Writes docs: README and guides"\nmodel: flash\ntools:\n {2}- read_file/);
  assert.doesNotMatch(md, /commandExecutionPolicy/);
  const back = agentFromMarkdown(md, "/x/docs-writer.md", "workspace");
  assert.deepEqual({ ...back, path: undefined }, { ...a, path: undefined });
  assert.ok(validateAgent({ ...a, name: "has space" }));
  assert.ok(validateAgent({ ...a, description: " " }));
  assert.equal(validateAgent(a), undefined);
  const ws = mkTmp("lv-studio-");
  const home = mkTmp("lv-home-");
  fs.mkdirSync(path.join(ws, ".agents", "agents", "nested"), { recursive: true });
  fs.writeFileSync(path.join(ws, ".agents", "agents", "docs-writer.md"), md);
  fs.writeFileSync(path.join(ws, ".agents", "agents", "nested", "agent.md"), "---\ndescription: d\n---\nbody");
  assert.deepEqual(listStudioAgents(ws, home).map((x) => x.name), ["docs-writer", "nested"]);
});

test("studio: MCP-Server, Plugins und Skills je Agent – Pfade, Zugangsdaten, erhaltene Felder", () => {
  const ws = mkTmp("lv-ws-");
  const home = mkTmp("lv-home-");
  const cfg = path.join(home, ".gemini", "config");
  fs.mkdirSync(path.join(cfg, "plugins", "web-kit", "skills", "lint"), { recursive: true });
  fs.writeFileSync(path.join(cfg, "plugins", "web-kit", "plugin.json"), JSON.stringify({ name: "web-kit", description: "Web" }));
  fs.writeFileSync(path.join(cfg, "plugins", "web-kit", "skills", "lint", "SKILL.md"), "---\nname: lint\ndescription: Lints\n---\nx");
  fs.mkdirSync(path.join(ws, ".agents", "skills", "deploy"), { recursive: true });
  fs.writeFileSync(path.join(ws, ".agents", "skills", "deploy", "SKILL.md"), "---\ndescription: Deploys\n---\nx");
  fs.writeFileSync(path.join(cfg, "mcp_config.json"), JSON.stringify({ mcpServers: {
    gh: { command: "npx", args: ["-y", "gh-mcp"], env: { TOKEN: "secret" } },
    docs: { serverUrl: "https://docs.example/mcp" },
  } }));
  const res = listAgentResources(ws, home);
  assert.deepEqual(res.mcp.map((m) => [m.name, m.secrets]), [["docs", false], ["gh", true]]);
  assert.deepEqual(res.plugins.map((p) => p.name), ["web-kit"]);
  assert.deepEqual(res.skills.map((s) => [s.name, s.origin, s.plugin]), [["deploy", "workspace", undefined], ["lint", "plugin", "web-kit"]]);
  assert.equal(JSON.stringify(res).includes("TOKEN"), false); // Zugangsdaten gehen nicht in die Oberfläche

  // Bestehende Datei mit Feldern, die das Formular nicht kennt
  const file = path.join(ws, ".agents", "agents", "rev.md");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "---\nname: rev\ndescription: Reviews\nrules: [./r.md]\nhidden: true\nmcpServers:\n  - name: own\n    command: node\n    args: [own.js]\n---\nBody\n");
  const a = agentFromMarkdown(fs.readFileSync(file, "utf8"), file, "workspace", ws, home);
  assert.deepEqual(a.mcpServers, [{ name: "own", target: "node own.js", secrets: false }]);
  const edited = { ...a, inheritCustomizations: false, mcpServers: [...a.mcpServers, res.mcp[1], res.mcp[0]],
    skills: [res.skills[0].path, res.skills[1].path], plugins: [res.plugins[0].path] };
  const md = agentFileContent(edited, file, file, ws, home);
  assert.match(md, /inheritCustomizations: false/);
  assert.match(md, /rules:\n {2}- \.\/r\.md/); // unbekannte Felder bleiben
  assert.match(md, /hidden: true/);
  assert.match(md, /- name: own\n {4}command: node/); // eigener Eintrag unverändert
  assert.match(md, /command: npx[\s\S]*TOKEN: secret/); // aus mcp_config.json übernommen
  assert.match(md, /type: http\n {4}url: https:\/\/docs\.example\/mcp/);
  assert.match(md, /skills:\n {2}- \.\.\/skills\/deploy\n {2}- /); // im Arbeitsbereich relativ zur Datei
  assert.ok(md.includes(path.join(cfg, "plugins", "web-kit").split(path.sep).join("/"))); // außerhalb: absolut
  const back = agentFromMarkdown(md, file, "workspace", ws, home);
  assert.deepEqual(back.skills, [res.skills[0].path, res.skills[1].path]);
  assert.deepEqual(back.mcpServers.map((m) => m.name), ["own", "gh", "docs"]);
  assert.equal(back.inheritCustomizations, false);
  // Global gespeichert: Plugin relativ zu ~/.gemini/config/agents
  const g = agentFileContent({ ...edited, scope: "global", skills: [], mcpServers: [] }, path.join(cfg, "agents", "rev.md"), file, ws, home);
  assert.match(g, /plugins:\n {2}- \.\.\/plugins\/web-kit/);
  assert.doesNotMatch(agentToMarkdown({ ...a, mcpServers: [] }), /inheritCustomizations|mcpServers/);
});

test("team prompt lists members with models and briefs", () => {
  const p = teamPrompt({ id: "t", name: "Review", members: [{ agent: "research", model: "flash_lite", brief: "find docs" }, { agent: "self", model: "inherit", brief: "" }] }, "Check the API");
  assert.match(p, /team "Review"/);
  assert.match(p, /1\. Subagent type "research", Model: flash_lite – find docs/);
  assert.match(p, /2\. Subagent type "self" – work on your part/);
});

test("replay: scrubs local paths and builds a standalone page", () => {
  const scrub = scrubber("C:\\Work\\proj", "C:\\Users\\me");
  assert.equal(scrub("edit C:\\Work\\proj\\src\\a.ts and c:/work/proj/b.ts"), "edit .\\src\\a.ts and ./b.ts");
  assert.equal(scrub("C:\\Users\\me\\.gemini\\x"), "~\\.gemini\\x");
  assert.equal(scrub("C:\\Users\\meier"), "C:\\Users\\meier");
  assert.equal(stepLabel({ index: 0, kind: "tool", tool: "run_command", args: { CommandLine: "npm test" } }), "run_command npm test");
  const html = replayHtml({ title: "<b>", sessionId: "s", agents: [], messages: [{ from: "a", to: "b", at: "t", text: "</script><x>" }], locale: "en", version: "1", createdAt: "t" }, "var a='</script>'", "p{}", "--x:1");
  assert.ok(!html.includes("</script><x>"));
  assert.match(html, /<title>&lt;b&gt; – Levity replay<\/title>/);
  assert.equal(html.match(/<\/script>/g)?.length, 2);
});

test("replay: plainText entfernt Markdown für einzeilige Anzeige", async () => {
  const { plainText } = await import("../src/agents/replay");
  assert.equal(plainText("**Livetest** of [bug.ts](file:///./bug.ts) and `notes.md`"), "Livetest of bug.ts and notes.md");
  assert.equal(plainText("## Title\n- item"), "Title\n• item");
});

test("visibleQuotaGroups: hides groups by part of their name, case-insensitive; empty list shows all", () => {
  const g = (name: string): UsageGroup => ({ name, buckets: [] });
  const all = [g("Gemini Models"), g("Claude and GPT Models"), g("Other")];
  assert.equal(visibleQuotaGroups(all, []), all);
  assert.equal(visibleQuotaGroups(all, undefined), all);
  assert.equal(visibleQuotaGroups(undefined, ["claude"]), undefined);
  assert.deepEqual(visibleQuotaGroups(all, ["CLAUDE"])?.map((x) => x.name), ["Gemini Models", "Other"]);
  assert.deepEqual(visibleQuotaGroups(all, ["gpt", " ", "other"])?.map((x) => x.name), ["Gemini Models"]);
});

test("Claude usage: tokens written to the cache count as new input, also for turns stored before 0.11", () => {
  assert.equal(newInputTokens({ inputTokens: 34, cachedWriteTokens: 102_501, cachedReadTokens: 2_816_109 }), 102_535);
  assert.equal(newInputTokens(undefined), 0);

  const dir = mkTmp("levity-cw-");
  fs.mkdirSync(path.join(dir, "analytics"));
  const turn = (model: string, tokens: object, extra = {}) => JSON.stringify({ v: 1, type: "turn", at: "2026-12-23T09:33:12.204Z", sessionId: "s", model, source: "plan", durationMs: 1, tokens, quotaDeltas: [], agents: [], ...extra });
  fs.writeFileSync(path.join(dir, "analytics", "events.jsonl"), [
    turn("claude-opus", { input: 34, output: 26_825, cacheRead: 2_816_109, thought: 0, total: 2_945_469 }),
    turn("gemini-4-neon", { input: 10, output: 5, cacheRead: 100, thought: 0, total: 999 }),
    turn("claude-opus", { input: 7, output: 5, cacheRead: 100, thought: 0, total: 999 }, { provider: "claude" }),
  ].join("\n") + "\n");
  const inputs = new AnalyticsStore(dir).readAll().map((e) => (e.type === "turn" ? e.tokens.input : -1));
  assert.deepEqual(inputs, [102_535, 10, 7]);
});
