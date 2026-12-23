// Regressionstests zur Fehlersuche vom Dezember 2026 (Datenverlust, Geheimnisse, Kontingent, Kosten).
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { AcpConnection } from "../src/agy/acpConnection";
import { ChangeTracker, restoreFile } from "../src/editor/changes";
import { AnalyticsStore } from "../src/features/analyticsStore";
import { claimReserveSessions, sessionsInOtherWindows, syncNewerReserveSessions } from "../src/features/geminiReserve";
import { QuotaFallback, ReserveStuckError, type FallbackReserve } from "../src/features/quotaFallback";
import { QuotaQueue } from "../src/features/quotaQueue";
import { TurnMeter } from "../src/features/turnMeter";
import { collectSources, gateFile } from "../src/handoff/context";
import { GitIgnore } from "../src/handoff/ignore";
import { buildNotebookPack, resolveNotebookOutputPath, writeNotebookPackFile } from "../src/handoff/notebook";
import { redactSecrets, scanSecrets } from "../src/handoff/secrets";
import { mapState } from "../src/agents/brain";
import { estimateReserveUsd } from "../src/shared/analytics";
import { decodeFileHref } from "../src/shared/paths";
import { realRelPath } from "../src/util/security";
import type { ConfigOption, UsageGroup } from "../src/shared/protocol";

const dirs: string[] = [];
const tmp = () => { const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "levity-reg-"))); dirs.push(d); return d; };
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); });
const read = (abs: string) => { try { return fs.readFileSync(abs, "utf8"); } catch { return undefined; } };
const win = process.platform === "win32";

// ---------- Rückgängig ----------

for (const [name, bytes] of [["Windows-1252", Buffer.from("Gr\xfc\xdfe\r\n", "latin1")], ["UTF-8 mit BOM", Buffer.from("\uFEFFGrüße\n", "utf8")]] as const) {
  test(`undo restores ${name} byte for byte`, () => {
    const file = path.join(tmp(), "a.txt");
    fs.writeFileSync(file, bytes);
    const tr = new ChangeTracker();
    tr.observe({ sessionUpdate: "tool_call", kind: "edit", status: "in_progress", locations: [{ path: file }] });
    fs.writeFileSync(file, "neu ü\n", "utf8");
    const rec = [...tr.finish((f) => f)!.records.values()][0];
    restoreFile(rec.file, rec.before as string, rec.encoding);
    assert.deepEqual(fs.readFileSync(file), bytes);
  });
}

// ---------- Übergabe: Geheimnisse und Pfade ----------

test("mirrored files obey the secret and .gitignore rules before git diff runs", async () => {
  const root = tmp();
  for (const f of [".env", "private.txt", "ok.ts"]) fs.writeFileSync(path.join(root, f), "x");
  fs.writeFileSync(path.join(root, ".gitignore"), "private.txt\n");
  let asked: string[] = [];
  const { skipped } = await collectSources({ root, question: "q", mirror: { rels: [".env", "private.txt", "ok.ts", "deleted.ts"] } as any },
    { readText: read, problems: () => [], symbols: async () => [], gitDiff: async (_r, rels) => { asked = rels; return undefined; } });
  assert.deepEqual(asked, ["ok.ts", "deleted.ts"]);
  assert.deepEqual(skipped.map((s) => s.label).sort(), [".env", "private.txt"]);
});

test("files requested by the answer: data streams, .git and '..' are refused", async () => {
  const root = tmp();
  fs.writeFileSync(path.join(root, ".env"), "API_KEY=abc12345");
  const { parts, skipped } = await collectSources({ root, question: "q", needFiles: [".env::$DATA", ".env", ".ENV", ".git/config", "../x"] },
    { readText: read, problems: () => [], symbols: async () => [], gitDiff: async () => undefined });
  assert.equal(parts.length, 1);
  assert.equal(skipped.length, 5);
});

test("a link inside the project cannot disguise a secret file", (t) => {
  const root = tmp();
  fs.mkdirSync(path.join(root, ".ssh"));
  fs.writeFileSync(path.join(root, ".ssh", "config"), "x");
  try { fs.symlinkSync(path.join(root, ".ssh"), path.join(root, "docs"), "junction"); } catch { t.skip("links not available"); return; }
  assert.equal(realRelPath(root, path.join(root, "docs", "config")), ".ssh/config");
  const g = gateFile(root, path.join(root, "docs", "config"), read);
  assert.equal(g.ok, false);
});

test("Windows short names cannot disguise a secret file", { skip: !win }, (t) => {
  const root = tmp();
  fs.writeFileSync(path.join(root, ".environment.env"), "x");
  const line = execFileSync("cmd.exe", ["/d", "/c", "dir", "/x", "/a", root], { encoding: "latin1" }).split("\n").find((l) => l.includes(".environment.env"));
  const short = /(\S+~\d\S*)\s+\.environment\.env/.exec(line ?? "")?.[1];
  if (!short) { t.skip("short names are off on this drive"); return; }
  assert.equal(realRelPath(root, path.join(root, short)), ".environment.env");
  assert.equal(gateFile(root, path.join(root, short), read).ok, false);
});

test(".gitignore ignores case where the file system does", { skip: process.platform === "linux" }, () => {
  const ig = new GitIgnore();
  ig.add("Private/\n");
  assert.ok(ig.ignores("private/a.txt"));
});

test("secrets in diffs and unquoted YAML are redacted, code is not", () => {
  for (const s of ["+API_KEY=abcd1234efgh", "-  password: hunter2abc", "db_password: hunter2abc"]) {
    assert.ok(redactSecrets(s, scanSecrets(s)).includes("[REDACTED"), s);
  }
  for (const s of ["  token: CancellationToken,", "password: string;", "const token = nextToken2(input);", "  token: tokens2[0],"]) {
    assert.equal(redactSecrets(s, scanSecrets(s)), s);
  }
});

test("secret scan stays fast on long lines", () => {
  const t0 = Date.now();
  scanSecrets("a".repeat(200_000));
  assert.ok(Date.now() - t0 < 2_000, `${Date.now() - t0} ms`);
});

test("notebook export never overwrites a foreign file", () => {
  const root = tmp();
  fs.writeFileSync(path.join(root, "README.md"), "# Mein Projekt\n");
  const pack = buildNotebookPack(root);
  assert.equal(writeNotebookPackFile(root, pack, "README.md").ok, false);
  assert.equal(fs.readFileSync(path.join(root, "README.md"), "utf8"), "# Mein Projekt\n");
  assert.equal(resolveNotebookOutputPath(root, "src/main.ts").ok, false);
  assert.equal(writeNotebookPackFile(root, pack, "out.md").ok, true);
  assert.equal(writeNotebookPackFile(root, pack, "out.md").ok, true, "own file may be replaced");
});

test("markdown links with umlauts and spaces reach the host decoded, URLs stay untouched", () => {
  assert.equal(decodeFileHref("docs/%C3%9Cbersicht%20neu.md"), "docs/Übersicht neu.md");
  assert.equal(decodeFileHref("https://a.b/%C3%9C"), "https://a.b/%C3%9C");
  assert.equal(decodeFileHref("100%.md"), "100%.md");
});

// ---------- Kosten, Kontingent ----------

test("reserve cost: cache is not part of input, thinking is part of output (real agy numbers)", () => {
  // Messung: 2292 + 941 + 10293 = 13526 = totalTokens; 912 Denk-Tokens stecken in den 941
  const usd = estimateReserveUsd("gemini-4-neon", { input: 2292, output: 941, cacheRead: 10293, thought: 912 });
  assert.equal(usd, Math.round((2292 * 3 + 941 * 15 + 10293 * 0.15) / 100) / 10_000);
});

const model: ConfigOption = { id: "model", name: "Model", type: "select", currentValue: "g", options: [{ value: "g", name: "Gemini 4 Neon" }] };
const usage = (rest: number): UsageGroup[] => [{ name: "Gemini", description: "Models within this group: Gemini 4 Neon", buckets: [{ id: "w", name: "w", window: "weekly", remainingFraction: rest }] }];
function fallback(o: { usage: UsageGroup[]; fresh: UsageGroup[]; ready: boolean; active: boolean; mode?: "auto" | "off" }) {
  let current = o.usage;
  const calls: string[] = [];
  let active = o.active;
  const reserve: FallbackReserve = {
    ready: () => o.ready, active: () => active, canLeave: () => false,
    enter: async () => { calls.push("enter"); active = true; return true; }, leave: async () => false, failed: () => undefined,
  };
  const f = new QuotaFallback({ usage: () => current, freshUsage: async () => { current = o.fresh; return current; }, settings: () => ({ mode: o.mode ?? "auto" }), reserve, setOption: async () => undefined, hint: () => undefined, log: () => undefined });
  return { calls, run: () => f.run({ configOptions: [model] }, async () => { calls.push("send"); return { result: 1, started: true }; }, () => false) };
}

test("the paid reserve is not used on stale quota numbers", async () => {
  const f = fallback({ usage: usage(0), fresh: usage(0.5), ready: true, active: false });
  await f.run();
  assert.deepEqual(f.calls, ["send"]);
  const g = fallback({ usage: usage(0), fresh: usage(0), ready: true, active: false });
  await g.run();
  assert.deepEqual(g.calls, ["enter", "send"]);
});

test("a chat stuck in the reserve does not spend money once the reserve is paused or off", async () => {
  for (const o of [{ ready: false }, { ready: true, mode: "off" as const }]) {
    const f = fallback({ usage: usage(0), fresh: usage(0), active: true, ...o });
    const r = await f.run();
    assert.ok(r.error instanceof ReserveStuckError);
    assert.deepEqual(f.calls, []);
  }
});

test("a crashed subagent does not count as running forever", () => {
  const now = Date.parse("2026-12-22T12:00:00Z");
  assert.equal(mapState("ALIVE", "2026-12-22T11:55:00Z", true, now), "running");
  assert.equal(mapState("ALIVE", "2026-12-22T09:00:00Z", true, now), "idle");
  assert.equal(mapState("ALIVE", "2026-12-22T09:00:00Z", true, now, false, false, true), "running");
});

test("parallel answers do not count the same quota twice", async () => {
  let left = 1;
  const m = new TurnMeter({ freshUsage: async () => usage(left), nodes: () => [], budget: () => 0, onBudget: () => undefined });
  const a = {}, b = {};
  m.start(a, "a"); m.start(b, "b");
  await new Promise((r) => setTimeout(r, 0));
  left = 0.9;
  const ra = await m.finish(a, "a");
  left = 0.85;
  const rb = await m.finish(b, "b");
  assert.equal(Math.round(ra!.buckets[0].used * 100), 10);
  assert.equal(Math.round(rb!.buckets[0].used * 100), 5);
});

test("several messages can wait for quota in one chat", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const posted: any[] = [];
  const q = new QuotaQueue(() => usage(0), async () => usage(1), () => undefined);
  const chat = { configOptions: [model], post: (m: any) => posted.push(m) };
  const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
  q.queue(chat, "one", undefined, { images: [] });
  q.queue(chat, "two");
  assert.equal(posted.at(-1).wait.text, "one (+1)");
  return (async () => {
    t.mock.timers.tick(11 * 60_000); await flush();
    t.mock.timers.tick(6_000); await flush();
    const sent = posted.filter((m) => m.type === "sendPrompt");
    assert.deepEqual(sent.map((m) => m.text), ["one", "two"]);
    assert.deepEqual(sent[0].extras, { images: [] });
    assert.deepEqual(posted.filter((m) => m.type === "quotaWait").at(-1).wait, null);
  })();
});

test("analytics: pasted-back handoffs survive compaction, size is checked on the first write", () => {
  const dir = tmp();
  const ev = (detail: string) => ({ v: 1 as const, type: "saving" as const, at: new Date().toISOString(), kind: "gemini_handoff_answered" as const, detail });
  const big = new AnalyticsStore(dir);
  for (let i = 0; i < 30; i++) big.append(ev("x".repeat(200)));
  const s = new AnalyticsStore(dir, { maxBytes: 2_000 });
  s.append(ev("last"));
  assert.ok(fs.statSync(s.filePath).size <= 2_000);
  assert.equal((s.readAll().at(-1) as any).detail, "last");
});

// ---------- Prozesse, mehrere Fenster ----------

test("disposeAndWait returns when the process has really ended", async () => {
  const c = new AcpConnection(process.execPath, undefined, async () => null, () => undefined, { args: [path.join(import.meta.dirname, "fixtures", "fake-agy.mjs"), "acp"], env: { USERPROFILE: tmp(), HOME: tmp() } });
  await c.start("0");
  const t0 = Date.now();
  assert.equal(await c.disposeAndWait(5_000), true);
  assert.ok(Date.now() - t0 < 3_000);
});

test("a reserve session open in another window is not copied back", async () => {
  const reserve = tmp(), real = tmp();
  const conv = path.join(reserve, ".gemini", "antigravity-cli", "conversations");
  fs.mkdirSync(conv, { recursive: true });
  fs.writeFileSync(path.join(conv, "s1.db"), "x");
  const other = spawn(process.execPath, ["-e", "setTimeout(()=>{}, 20000)"], { stdio: "ignore" });
  try {
    claimReserveSessions(reserve, ["s1"], other.pid!);
    assert.deepEqual(syncNewerReserveSessions(reserve, real).synced, []);
  } finally {
    const gone = new Promise((r) => other.once("exit", r));
    other.kill();
    await gone;
  }
  assert.equal(sessionsInOtherWindows(reserve).size, 0, "a dead window no longer blocks");
  assert.deepEqual(syncNewerReserveSessions(reserve, real).synced, ["s1"]);
});
