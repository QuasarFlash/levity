import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { collectReplaySessions, resolveWorkspaceFile } from "../src/agents/replay";
import {
  sessionAnalyticsMeta,
  type AnalyticsEvent,
  type SavingsAnalyticsEvent,
  type TurnAnalyticsEvent,
} from "../src/shared/analytics";
import type { SidebarToHost } from "../src/shared/protocol";

const tmpDirs: string[] = [];
const mkTmp = (prefix: string) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
};

after(() => {
  for (const dir of tmpDirs) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

function makeTurn(overrides: Partial<TurnAnalyticsEvent> = {}): TurnAnalyticsEvent {
  return {
    v: 1,
    type: "turn",
    at: "2026-12-17T10:00:00.000Z",
    sessionId: "sess-1",
    workspace: "agy-vscode",
    model: "gemini-3.8-flash",
    source: "plan",
    durationMs: 1000,
    tokens: {
      input: 1000,
      output: 200,
      cacheRead: 400,
      thought: 0,
      total: 1200,
    },
    quotaDeltas: [],
    agents: [{ role: "Main agent", main: true, tokens: 1200 }],
    ...overrides,
  };
}

function makeSaving(overrides: Partial<SavingsAnalyticsEvent> = {}): SavingsAnalyticsEvent {
  return {
    v: 1,
    type: "saving",
    at: "2026-12-17T10:01:00.000Z",
    kind: "watchdog_stop",
    workspace: "agy-vscode",
    detail: "loop",
    ...overrides,
  };
}

test("resolveWorkspaceFile: allows valid relative paths inside workspace and rejects escapes, absolutes, UNC, dirs, and missing files", () => {
  const parent = mkTmp("lv-replay-open-");
  const workspace = path.join(parent, "repo");
  const siblingDir = path.join(parent, "repo-evil");
  fs.mkdirSync(path.join(workspace, "src"), { recursive: true });
  fs.mkdirSync(siblingDir, { recursive: true });

  const targetFile = path.join(workspace, "src", "a.ts");
  fs.writeFileSync(targetFile, "export const a = 1;\n", "utf8");
  fs.writeFileSync(path.join(parent, "outside.txt"), "secret\n", "utf8");
  fs.writeFileSync(path.join(siblingDir, "secret.ts"), "export const secret = true;\n", "utf8");

  // Valid relative forms
  assert.equal(resolveWorkspaceFile(workspace, "src/a.ts"), targetFile);
  assert.equal(resolveWorkspaceFile(workspace, "./src/a.ts"), targetFile);
  assert.equal(resolveWorkspaceFile(workspace, "src\\a.ts"), targetFile);
  assert.equal(resolveWorkspaceFile(workspace, "  src/a.ts  "), targetFile);

  // Traversal & sibling-prefix trap
  assert.equal(resolveWorkspaceFile(workspace, "../outside.txt"), undefined);
  assert.equal(
    resolveWorkspaceFile(workspace, `../${path.basename(siblingDir)}/secret.ts`),
    undefined,
  );
  assert.equal(resolveWorkspaceFile(workspace, "src/../../outside.txt"), undefined);

  // Absolute, drive-relative, home, and UNC paths
  assert.equal(resolveWorkspaceFile(workspace, path.join(workspace, "src", "a.ts")), undefined);
  assert.equal(resolveWorkspaceFile(workspace, "C:\\Windows\\win.ini"), undefined);
  assert.equal(resolveWorkspaceFile(workspace, "C:src/a.ts"), undefined);
  assert.equal(resolveWorkspaceFile(workspace, "/etc/passwd"), undefined);
  assert.equal(resolveWorkspaceFile(workspace, "~/secret.ts"), undefined);
  assert.equal(resolveWorkspaceFile(workspace, "\\\\server\\share\\file.ts"), undefined);
  assert.equal(resolveWorkspaceFile(workspace, "//server/share/file.ts"), undefined);
  assert.equal(resolveWorkspaceFile(workspace, "./C:/Windows/win.ini"), undefined);
  assert.equal(resolveWorkspaceFile(workspace, "././C:\\Windows\\win.ini"), undefined);
  assert.equal(resolveWorkspaceFile(workspace, ".//server/share/file.ts"), undefined);
  assert.equal(resolveWorkspaceFile(workspace, "./~/secret.ts"), undefined);

  // Directories, non-existent files, empty inputs, null bytes, and missing workspaceRoot
  assert.equal(resolveWorkspaceFile(workspace, "src"), undefined);
  assert.equal(resolveWorkspaceFile(workspace, "src/missing.ts"), undefined);
  assert.equal(resolveWorkspaceFile(workspace, ""), undefined);
  assert.equal(resolveWorkspaceFile(workspace, "   "), undefined);
  assert.equal(resolveWorkspaceFile(workspace, "."), undefined);
  assert.equal(resolveWorkspaceFile(workspace, "./"), undefined);
  assert.equal(resolveWorkspaceFile(workspace, "src/a.ts\0.txt"), undefined);
  assert.equal(resolveWorkspaceFile(undefined, "src/a.ts"), undefined);
  assert.equal(resolveWorkspaceFile("", "src/a.ts"), undefined);

  // Symlink / junction escape check (best-effort if OS allows creation without elevation)
  const linkDir = path.join(workspace, "escape-link");
  let createdLink = false;
  try {
    fs.symlinkSync(siblingDir, linkDir, process.platform === "win32" ? "junction" : "dir");
    createdLink = true;
  } catch {
    createdLink = false;
  }
  if (createdLink) {
    assert.equal(resolveWorkspaceFile(workspace, "escape-link/secret.ts"), undefined);
  }
});

test("sessionAnalyticsMeta: aggregates turns, weekly/7d quota deltas, reserveUsd, and deduplicated models for target session", () => {
  const events: AnalyticsEvent[] = [
    makeSaving({ kind: "watchdog_stop" }),
    makeTurn({
      sessionId: "other-sess",
      model: "claude-opus-5-5",
      source: "reserve",
      estimatedUsd: 9.99,
      quotaDeltas: [{ group: "Claude", window: "weekly", used: 0.5 }],
    }),
    makeTurn({
      sessionId: "target-sess",
      model: "gemini-2.5-pro",
      source: "plan",
      quotaDeltas: [
        { group: "Gemini", window: "weekly", used: 0.1 },
        { group: "Gemini", window: "5h", used: 0.4 },
      ],
    }),
    makeTurn({
      sessionId: "target-sess",
      model: "gemini-2.5-pro",
      source: "reserve",
      estimatedUsd: 0.35,
      quotaDeltas: [{ group: "Claude", window: "7d", used: 0.2 }],
    }),
    makeTurn({
      sessionId: "target-sess",
      model: "gemini-3.8-flash",
      source: "reserve",
      estimatedUsd: 0.15,
      quotaDeltas: [{ group: "Gemini", window: "Weekly", used: 0.025 }],
    }),
    makeTurn({
      sessionId: "target-sess",
      model: undefined,
      source: "plan",
      quotaDeltas: [],
    }),
  ];

  const meta = sessionAnalyticsMeta(events, "target-sess");
  assert.deepEqual(meta, {
    turns: 4,
    weeklyQuotaPct: 32.5,
    reserveUsd: 0.5,
    models: ["gemini-2.5-pro", "gemini-3.8-flash"],
  });

  assert.equal(sessionAnalyticsMeta(events, "missing-sess"), undefined);
  assert.equal(sessionAnalyticsMeta([makeSaving()], "target-sess"), undefined);
  assert.equal(sessionAnalyticsMeta([], "target-sess"), undefined);
});

test("collectReplaySessions: merges known sessions and brain transcripts, skips subagents/deleted/invalid, sorts newest-first, caps at 50", () => {
  const brainRoot = mkTmp("lv-replay-sessions-");
  const writeTranscript = (id: string, mtimeMs: number) => {
    const tf = path.join(brainRoot, id, ".system_generated", "logs", "transcript.jsonl");
    fs.mkdirSync(path.dirname(tf), { recursive: true });
    fs.writeFileSync(tf, "{\"step_index\":0,\"type\":\"USER_INPUT\",\"content\":\"hi\"}\n", "utf8");
    const t = new Date(mtimeMs);
    fs.utimesSync(tf, t, t);
  };

  // Brain-only session + subagent under it
  writeTranscript("sess-brain-only", Date.UTC(2026, 11, 17, 9, 0, 0));
  const subFile = path.join(brainRoot, "sess-brain-only", ".system_generated", "subagents", "sub-hidden.json");
  fs.mkdirSync(path.dirname(subFile), { recursive: true });
  fs.writeFileSync(subFile, JSON.stringify({ conversationId: "sub-hidden" }), "utf8");
  writeTranscript("sub-hidden", Date.UTC(2026, 11, 17, 9, 30, 0));

  // Known session with newer updatedAt
  writeTranscript("sess-known", Date.UTC(2026, 11, 17, 8, 0, 0));
  // Deleted session (should be excluded even if transcript exists)
  writeTranscript("sess-deleted", Date.UTC(2026, 11, 17, 11, 0, 0));
  // Brain dir without transcript.jsonl (should be ignored from brain scan)
  fs.mkdirSync(path.join(brainRoot, "sess-empty-dir"), { recursive: true });

  // Extra 52 sessions to test cap at 50
  for (let i = 0; i < 52; i++) {
    writeTranscript(`sess-extra-${String(i).padStart(2, "0")}`, Date.UTC(2026, 11, 16, 0, i, 0));
  }

  const list = collectReplaySessions(
    brainRoot,
    [
      { sessionId: "sess-known", title: "Original title", updatedAt: "2026-12-17T10:00:00.000Z" },
      { sessionId: "sess-known", title: "Duplicate entry", updatedAt: "2026-12-17T07:00:00.000Z" },
      { sessionId: "sess-deleted", title: "Deleted", updatedAt: "2026-12-17T12:00:00.000Z" },
      { sessionId: "../bad-id", title: "Bad", updatedAt: "2026-12-17T12:00:00.000Z" },
      { sessionId: "sess-no-brain", title: "No transcript on disk", updatedAt: "2026-12-17T12:00:00.000Z" },
    ],
    {
      deletedIds: new Set(["sess-deleted"]),
      customTitles: { "sess-known": "Custom known title", "sess-brain-only": "Recovered brain session" },
    },
  );

  assert.equal(list.length, 50);
  assert.equal(list[0].sessionId, "sess-known");
  assert.equal(list[0].title, "Custom known title");
  assert.equal(list[0].updatedAt, "2026-12-17T10:00:00.000Z");

  assert.equal(list[1].sessionId, "sess-brain-only");
  assert.equal(list[1].title, "Recovered brain session");

  assert.equal(list.some((s) => s.sessionId === "sub-hidden"), false);
  assert.equal(list.some((s) => s.sessionId === "sess-deleted"), false);
  assert.equal(list.some((s) => s.sessionId === "sess-no-brain"), false);
  assert.equal(list.some((s) => s.sessionId === "sess-empty-dir"), false);
});

test("architecture & protocol: browser purity and compareSession message shape", () => {
  const root = path.resolve(import.meta.dirname, "..");
  const analyticsSrc = fs.readFileSync(path.join(root, "src", "shared", "analytics.ts"), "utf8");
  const replaySrc = fs.readFileSync(path.join(root, "src", "agents", "replay.ts"), "utf8");

  assert.doesNotMatch(analyticsSrc, /from\s+["']vscode["']/);
  assert.doesNotMatch(analyticsSrc, /from\s+["']node:/);
  assert.doesNotMatch(replaySrc, /from\s+["']vscode["']/);

  const msg: SidebarToHost = { type: "compareSession", sessionId: "s-1", title: "Run A" };
  assert.equal(msg.type, "compareSession");
});
