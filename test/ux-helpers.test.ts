import { test } from "node:test";
import assert from "node:assert/strict";
import { buildPrSummaryFromChat, buildPrSummaryFromReplay, extractChatWorkflowDraft, extractStepFileTarget } from "../src/shared/prSummary";
import { buildSlashItems, filterSlash, slashAt } from "../webview/chat/slash";
import { CLAUDE_EXTRA_COMMANDS, collapseClaudeCommand, expandClaudeCommand } from "../src/shared/claudeCommands";
import { initialState, reducer } from "../webview/chat/state";
import type { AgentNode, ReplayData } from "../src/shared/protocol";
import { initialSidebarUi, SIDEBAR_UI_VERSION } from "../src/shared/sidebarUi";

test("buildPrSummaryFromChat: builds deduplicated PR markdown with changes, verification and agents", () => {
  const agents: AgentNode[] = [
    { id: "root", parentId: null, typeName: "main", role: "Main", state: "done", tokens: { input: 0, output: 0, cache: 0 }, stepCount: 5, steps: [], messages: [] },
    { id: "sub1", parentId: "root", typeName: "research", role: "Auditor", model: "gemini-2.5-flash", state: "done", tokens: { input: 0, output: 0, cache: 0 }, stepCount: 8, steps: [], messages: [] },
  ];
  const md = buildPrSummaryFromChat({
    title: "Add UX upgrades",
    prompts: ["Add guided diff review and checkpoints", "/usage"],
    changes: [
      { path: "/repo/a.ts", rel: "a.ts", status: "modified", added: 10, removed: 2, undoable: true },
      { path: "/repo/a.ts", rel: "a.ts", status: "modified", added: 5, removed: 1, undoable: true },
      { path: "/repo/b.ts", rel: "b.ts", status: "added", added: 20, removed: 0, undoable: true },
    ],
    commands: [
      { command: "npm test", exitCode: 0 },
      { command: "npm run lint", exitCode: 1, failed: true },
    ],
    agents,
  });
  assert.match(md, /## Summary/);
  assert.match(md, /\*\*Add UX upgrades\*\*/);
  assert.match(md, /## Changes \(2 files, \+35 \/ -3\)/);
  assert.match(md, /`\[M\]` `a\.ts` \(\+15 \/ -3\)/);
  assert.match(md, /`\[A\]` `b\.ts` \(\+20 \/ -0\)/);
  assert.match(md, /✓ `npm test`/);
  assert.match(md, /✗ \(exit 1\) `npm run lint`/);
  assert.match(md, /\*\*Auditor\*\*/);
  assert.ok(!md.includes("/usage"), "slash commands should be skipped in PR summary");
});

test("buildPrSummaryFromReplay: extracts touched files, commands and agents", () => {
  const data: ReplayData = {
    title: "Swarm Audit",
    sessionId: "s1",
    agents: [
      {
        id: "a1", parentId: null, role: "Lead", typeName: "main", model: "gemini-2.5-pro", tokens: 1000,
        steps: [
          { at: "2026-12-14T10:00:00Z", kind: "tool", tool: "edit_file", label: "edit_file · src/app.ts" },
          { at: "2026-12-14T10:00:05Z", kind: "tool", tool: "run_command", label: "run_command · npm test" },
        ],
      },
    ],
    messages: [],
    locale: "en",
    version: "0.7.0",
    createdAt: "2026-12-14T10:00:10Z",
  };
  const md = buildPrSummaryFromReplay(data);
  assert.match(md, /## Touched files \(1\)/);
  assert.match(md, /`src\/app\.ts`/);
  assert.match(md, /## Commands run/);
  assert.match(md, /`npm test`/);
});

test("extractStepFileTarget: extracts path and line, ignores URLs and non-paths", () => {
  assert.deepEqual(
    extractStepFileTarget({ index: 1, kind: "tool", tool: "read_file", args: { Path: "file:///C:/repo/src/index.ts", StartLine: 42 } }),
    { path: "C:/repo/src/index.ts", line: 42 },
  );
  assert.deepEqual(
    extractStepFileTarget({ index: 2, kind: "tool", tool: "edit_file", args: { TargetFile: "/home/dev/a.ts", line: "17" } }),
    { path: "/home/dev/a.ts", line: 17 },
  );
  assert.equal(
    extractStepFileTarget({ index: 3, kind: "tool", tool: "fetch", args: { Path: "https://example.com/doc" } }),
    undefined,
  );
  assert.equal(
    extractStepFileTarget({ index: 4, kind: "text", text: "hello" }),
    undefined,
  );
});

test("extractChatWorkflowDraft: creates team draft when subagents ran, agent draft otherwise", () => {
  const agentDraft = extractChatWorkflowDraft({
    title: "Refactor Auth Middleware",
    prompts: ["Audit auth middleware and add regression tests"],
    agents: [{ id: "root", parentId: null, typeName: "main", role: "Main", state: "done", tokens: { input: 0, output: 0, cache: 0 }, stepCount: 1, steps: [], messages: [] }],
  });
  assert.equal(agentDraft.tab, "agents");
  assert.equal(agentDraft.draftAgent.name, "refactor-auth-middleware");

  const teamDraft = extractChatWorkflowDraft({
    title: "Release Audit",
    prompts: ["Audit release"],
    agents: [
      { id: "root", parentId: null, typeName: "main", role: "Main", state: "done", tokens: { input: 0, output: 0, cache: 0 }, stepCount: 1, steps: [], messages: [] },
      { id: "s1", parentId: "root", typeName: "research", role: "Security", requestedModel: "pro", prompt: "Check security", state: "done", tokens: { input: 0, output: 0, cache: 0 }, stepCount: 2, steps: [], messages: [] },
    ],
  });
  assert.equal(teamDraft.tab, "teams");
  assert.equal(teamDraft.draftTeam.members.length, 1);
  assert.equal(teamDraft.draftTeam.members[0].model, "pro");
  assert.equal(teamDraft.draftTeam.members[0].brief, "Check security");
});

test("chat reducer: prioritizeQueue moves item to front, sets dispatching on localPrompt, and tracks lastActivityAt", () => {
  let st = reducer(initialState, { type: "localPrompt", text: "hi" });
  assert.equal(st.dispatching, true);
  st = reducer(st, { type: "host", msg: { type: "turnStart" } });
  assert.equal(st.dispatching, false);
  assert.ok(st.lastActivityAt && st.lastActivityAt > 0);
  st = reducer(st, { type: "enqueue", prompt: { id: "q1", text: "first" } });
  st = reducer(st, { type: "enqueue", prompt: { id: "q2", text: "second" } });
  st = reducer(st, { type: "prioritizeQueue", id: "q2" });
  assert.deepEqual(st.queue.map((q) => q.id), ["q2", "q1"]);
  st = reducer(st, { type: "host", msg: { type: "turnEnd", stopReason: "end_turn" } });
  assert.equal(st.lastActivityAt, undefined);
  assert.equal(st.lastStopReason, "end_turn");
});

test("slashAt: triggers at start and inline after whitespace, ignores URLs and file paths", () => {
  assert.deepEqual(slashAt("/", 1), { start: 0, query: "", inline: false });
  assert.deepEqual(slashAt("/plan", 5), { start: 0, query: "plan", inline: false });
  assert.deepEqual(slashAt("bitte schau das an /", 20), { start: 19, query: "", inline: true });
  assert.deepEqual(slashAt("bitte schau das an /team", 24), { start: 19, query: "team", inline: true });
  assert.deepEqual(slashAt("erste zeile\n/go", 15), { start: 12, query: "go", inline: true });
  assert.equal(slashAt("https://example.com/foo", 23), null);
  assert.equal(slashAt("src/views/chat.ts", 17), null);
  assert.equal(slashAt("/home/user/file", 15), null);
});

test("initialSidebarUi: defaults toolsOpen to false and migrates v4/v3 state cleanly", () => {
  assert.equal(SIDEBAR_UI_VERSION, 5);
  assert.deepEqual(initialSidebarUi(undefined), {
    accountOpen: false,
    quotasExpanded: false,
    studioOpen: true,
    sessionsOpen: true,
    toolsOpen: false,
    showAll: false,
    fallbackOpen: false,
    scope: "workspace",
    query: "",
  });

  const migratedV4 = initialSidebarUi({ v: 4, toolsOpen: true, scope: "all", query: "foo" });
  assert.equal(migratedV4.toolsOpen, false);
  assert.equal(migratedV4.scope, "all");
  assert.equal(migratedV4.query, "foo");

  const preservedV5 = initialSidebarUi({ v: 5, toolsOpen: true, sessionsOpen: false, studioOpen: false });
  assert.equal(preservedV5.toolsOpen, true);
  assert.equal(preservedV5.sessionsOpen, false);
  assert.equal(preservedV5.studioOpen, false);

  const resetV3 = initialSidebarUi({ v: 3, query: "stale", toolsOpen: true });
  assert.equal(resetV3.query, "");
  assert.equal(resetV3.toolsOpen, false);
});

test("chat reducer & slash: tracks budgetHit.autoStopped, dailyGuard state, and /analytics command", () => {
  let st = reducer(initialState, { type: "host", msg: { type: "dailyGuard", usedPct: 35.5, limitPct: 30 } });
  assert.deepEqual(st.dailyGuard, { usedPct: 35.5, limitPct: 30 });

  st = reducer(st, { type: "host", msg: { type: "budgetHit", used: 12.4, budget: 10, autoStopped: true } });
  const budgetItem = st.items.find((it) => it.kind === "budget");
  assert.deepEqual(budgetItem && { kind: budgetItem.kind, used: budgetItem.used, budget: budgetItem.budget, autoStopped: budgetItem.autoStopped }, {
    kind: "budget",
    used: 12.4,
    budget: 10,
    autoStopped: true,
  });

  const slashItems = buildSlashItems([], []);
  const analyticsIdx = slashItems.findIndex((i) => i.group === "levity" && i.name === "analytics");
  const usageIdx = slashItems.findIndex((i) => i.group === "levity" && i.name === "usage");
  assert.ok(usageIdx >= 0 && analyticsIdx === usageIdx + 1);
  assert.equal(filterSlash(slashItems, "analyt")[0]?.name, "analytics");
});

test("Claude chats: own commands first, agy-only and Relay entries hidden, native commands win", () => {
  const native = [{ name: "usage", description: "native" }, { name: "pdf", description: "skill" }, { name: "code-review", description: "", input: { hint: "[low|high]" } }, { name: "mcp", description: "" }];
  const items = buildSlashItems(native, [], "claude");
  const names = items.map((i) => i.name);
  assert.ok(!names.some((n) => /^(relay|mirror|plugins)/.test(n)));
  assert.equal(names.filter((n) => n === "usage").length, 1, "no duplicates");
  assert.equal(filterSlash(items, "")[0].name, "plan");
  assert.equal(items.find((i) => i.name === "pdf")?.group, "skill");
  assert.equal(items.find((i) => i.name === "code-review")?.needsArg, false, "optional arguments run at once");
  assert.equal(buildSlashItems([{ name: "plan", description: "mine" }], [], "claude").find((i) => i.name === "plan")?.description, "mine");
  assert.ok(buildSlashItems([], []).some((i) => i.name === "relay"), "agy keeps Relay");
});

test("Claude commands are expanded for Claude and shown as typed after reloading", () => {
  const none = new Set<string>();
  for (const c of CLAUDE_EXTRA_COMMANDS) {
    for (const typed of [`/${c.name}`, `/${c.name} build a\nlogin`]) {
      const sent = expandClaudeCommand(typed, none)!;
      assert.ok(!sent.text.startsWith("/") && sent.text.includes(c.instructions));
      assert.equal(collapseClaudeCommand(sent.text), typed);
    }
  }
  assert.equal(expandClaudeCommand("/plan x", new Set(["plan"])), undefined, "a native command wins");
  assert.equal(expandClaudeCommand("/compact", none), undefined);
  assert.equal(collapseClaudeCommand("plain"), "plain");
});
