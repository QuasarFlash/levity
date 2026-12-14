// Mitgelieferte Mini-Schwarm-Demo für den „First-60-Seconds“-Einstieg vor der agy-Installation/Anmeldung.
import type { ReplayData } from "../shared/protocol";
import { tr } from "../l10n";

export function demoReplayData(locale: string, version: string): ReplayData {
  const base = Date.UTC(2026, 11, 14, 10, 0, 0);
  const at = (sec: number) => new Date(base + sec * 1000).toISOString();
  return {
    title: tr("Demo: Review squad inspecting a payment refactor"),
    sessionId: "levity-demo-replay",
    start: at(0),
    end: at(74),
    locale,
    version,
    createdAt: at(74),
    agents: [
      {
        id: "demo-main",
        parentId: null,
        role: tr("Main agent"),
        typeName: "main",
        model: "gemini-pro",
        tokens: 28_400,
        start: at(0),
        end: at(74),
        steps: [
          { at: at(1), kind: "text", label: "Splitting payment refactor review into 3 specialist subagents (context, bugs, tests)." },
          { at: at(4), kind: "tool", tool: "invoke_subagent", label: "invoke_subagent Context Researcher (flash_lite)" },
          { at: at(5), kind: "tool", tool: "invoke_subagent", label: "invoke_subagent Bug Reviewer (pro)" },
          { at: at(6), kind: "tool", tool: "invoke_subagent", label: "invoke_subagent Test Auditor (flash)" },
          { at: at(58), kind: "message", label: "Received findings from all 3 subagents; consolidating actionable checklist." },
          { at: at(72), kind: "text", label: "Summary ready: 1 race condition in refund(), 2 missing edge-case tests, 0 regressions." },
        ],
      },
      {
        id: "demo-research",
        parentId: "demo-main",
        role: "Context Researcher",
        typeName: "research",
        model: "gemini-flash-lite",
        tokens: 9_200,
        start: at(4),
        end: at(28),
        steps: [
          { at: at(6), kind: "tool", tool: "grep_search", label: "grep_search refund src/payments/" },
          { at: at(12), kind: "tool", tool: "read_file", label: "read_file src/payments/ledger.ts" },
          { at: at(19), kind: "tool", tool: "read_file", label: "read_file src/payments/webhook.ts" },
          { at: at(27), kind: "text", label: "Mapped 4 files and idempotency key invariants." },
        ],
      },
      {
        id: "demo-reviewer",
        parentId: "demo-main",
        role: "Bug Reviewer",
        typeName: "self",
        model: "gemini-pro",
        tokens: 41_800,
        start: at(5),
        end: at(54),
        steps: [
          { at: at(9), kind: "tool", tool: "read_file", label: "read_file src/payments/refund.ts" },
          { at: at(22), kind: "tool", tool: "read_file", label: "read_file src/payments/lock.ts" },
          { at: at(39), kind: "text", label: "Found TOCTOU window: concurrent refund retries can double-credit without DB unique index." },
          { at: at(53), kind: "text", label: "Proposed atomic upsert fix + idempotency guard." },
        ],
      },
      {
        id: "demo-tests",
        parentId: "demo-main",
        role: "Test Auditor",
        typeName: "self",
        model: "gemini-flash",
        tokens: 18_600,
        start: at(6),
        end: at(57),
        steps: [
          { at: at(10), kind: "tool", tool: "run_command", label: "run_command npm test" },
          { at: at(31), kind: "result", label: "42/42 existing tests passed (1.8s)." },
          { at: at(46), kind: "tool", tool: "read_file", label: "read_file test/refund.test.ts" },
          { at: at(56), kind: "text", label: "Missing tests for parallel duplicate refund webhook & partial currency rounding." },
        ],
      },
    ],
    messages: [
      { from: "demo-main", to: "demo-research", at: at(4), title: "Brief", text: "Collect context files and idempotency rules for src/payments." },
      { from: "demo-main", to: "demo-reviewer", at: at(5), title: "Brief", text: "Audit refund.ts for concurrency bugs and edge cases." },
      { from: "demo-main", to: "demo-tests", at: at(6), title: "Brief", text: "Run test suite and identify missing coverage." },
      { from: "demo-research", to: "demo-main", at: at(28), title: "Context ready", text: "4 files mapped; idempotency keys are checked in memory before DB write." },
      { from: "demo-reviewer", to: "demo-main", at: at(54), title: "High-risk bug", text: "Duplicate concurrent webhooks can trigger double refund. Fix: unique DB constraint." },
      { from: "demo-tests", to: "demo-main", at: at(57), title: "Coverage report", text: "42/42 pass, but duplicate webhook retries have 0 tests." },
    ],
  };
}
