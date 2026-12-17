// Gemini-Reserve (Stufe 2): Ist das ganze Abo leer, läuft der Chat in einem zweiten agy-Prozess mit eigenem
// HOME und dem API-Schlüssel des Nutzers weiter. Reine Helfer direkt; die Abläufe gegen zwei echte Prozesse
// des simulierten agy (test/fixtures/fake-agy.mjs). Die Verdrahtung im Test bildet manager.ts nach
// (enterReserve/leaveReserve/sessionConn), damit Umzug, Modus, Übergabe und Fehlerfälle echt laufen.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AcpConnection } from "../src/agy/acpConnection";
import { checkGeminiKey, GEMINI_MODELS_URL } from "../src/agy/keyCheck";
import {
  conversationMtimeMs, copySessionFiles, GeminiReserve, isReserveSessionNewer, RESERVE_CREDIT_PAUSE_MS, ReserveAbort,
  SettingsGuard, syncNewerReserveSessions,
} from "../src/features/geminiReserve";
import { QuotaFallback, type Attempt, type FallbackHint, type FallbackTarget } from "../src/features/quotaFallback";
import { CONTINUE_PROMPT, TurnActivity, type FallbackSetting } from "../src/shared/fallback";
import {
  addSpend, addTokens, budgetReached, closestLevel, DEFAULT_STOP_RATIO, isCreditExhausted, isKeyRejected, keyVerdict,
  mergeReserveConfig, monthKey, normalizeBudget, parseUsd, pickReserveModel, redactSecret, ReserveJournal, setBalance,
  setStop, tokensThisMonth, type MonthlyTokens,
} from "../src/shared/reserve";
import type { ConfigOption, UsageGroup } from "../src/shared/protocol";

const tmpDirs: string[] = [];
const mkTmp = (p: string) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); tmpDirs.push(d); return d; };
const cleanups: Array<() => void> = [];
after(async () => {
  for (const c of cleanups) c();
  await new Promise((r) => setTimeout(r, 400)); // Windows: Ordner erst nach Prozessende frei
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

const FAKE_AGY = path.join(import.meta.dirname, "fixtures", "fake-agy.mjs");
const GOOD_KEY = "AIzaTEST-good-0123456789abcdef";
const BAD_KEY = "AIzaTEST-bad-0123456789abcdef";

// ---------- reine Helfer ----------

const opt = (id: string, current: string, values: string[]): ConfigOption => ({
  id, name: id, category: id, type: "select", currentValue: current, options: values.map((v) => ({ value: v, name: v.toUpperCase() })),
});

test("mergeReserveConfig: plan's model list stays visible, current value and other options come from the reserve", () => {
  const abo = [opt("model", "claude-opus-5-5", ["gemini-4-neon", "claude-opus-5-5"]), opt("mode", "auto", ["default", "auto"])];
  const res = [opt("model", "gemini-4-neon", ["gemini-4-neon", "gemini-api-only"]), opt("mode", "default", ["default", "plan"])];
  const m = mergeReserveConfig(abo, res);
  assert.deepEqual(m[0].options.map((o) => o.value), ["gemini-4-neon", "claude-opus-5-5", "gemini-api-only"]);
  assert.equal(m[0].currentValue, "gemini-4-neon");
  assert.deepEqual(m[1].options.map((o) => o.value), ["default", "plan"], "modes are the reserve's real ones");
});

test("pickReserveModel / closestLevel", () => {
  const av = ["gemini-4-neon", "gemini-3.8-flash"];
  assert.equal(pickReserveModel(av, "gemini-3.8-flash"), "gemini-3.8-flash");
  assert.equal(pickReserveModel(av, "claude-opus-5-5", " gemini-3.8-flash "), "gemini-3.8-flash");
  assert.equal(pickReserveModel(av, "claude-opus-5-5", "nope", "gemini-4-neon"), "gemini-4-neon");
  assert.equal(pickReserveModel(av, "claude-opus-5-5"), "gemini-4-neon");
  assert.equal(pickReserveModel([], "x"), undefined);
  assert.equal(closestLevel(["low", "high"], "high"), "high");
  assert.equal(closestLevel(["low", "high"], "xhigh"), "high");
  assert.equal(closestLevel(["low", "high"], "medium"), "low", "tie → the cheaper one");
  assert.equal(closestLevel(["low", "high"], "weird"), undefined);
  assert.equal(closestLevel([], "low"), undefined);
});

test("isKeyRejected / keyVerdict / redactSecret", () => {
  assert.ok(isKeyRejected("⚠ agent executor error: Error 400, Message: API key not valid. Please pass a valid API key."));
  assert.ok(isKeyRejected("PERMISSION_DENIED: API key expired"));
  assert.ok(!isKeyRejected("RESOURCE_EXHAUSTED (429)"));
  assert.ok(!isKeyRejected(undefined));
  assert.equal(keyVerdict(200), "ok");
  for (const s of [400, 401, 403]) assert.equal(keyVerdict(s), "rejected");
  for (const s of [429, 500, 503, undefined]) assert.equal(keyVerdict(s), "unverified");
  assert.equal(redactSecret(`x ${GOOD_KEY} y ${GOOD_KEY}`, GOOD_KEY), "x «API key» y «API key»");
  assert.equal(redactSecret("short abc", "abc"), "short abc", "too short to be a key → untouched");
});

test("monthly token count: rough, per month, resets with a new month", () => {
  const dec = new Date(2026, 11, 15), jan = new Date(2027, 0, 2);
  let v: MonthlyTokens | undefined;
  v = addTokens(v, 10_700, dec);
  v = addTokens(v, 300.4, dec);
  v = addTokens(v, -5, dec);
  v = addTokens(v, Number.NaN, dec);
  assert.deepEqual(v, { month: monthKey(dec), tokens: 11_000 });
  assert.equal(tokensThisMonth(v, dec), 11_000);
  assert.equal(tokensThisMonth(v, jan), 0);
  assert.deepEqual(addTokens(v, 5, jan), { month: "2027-01", tokens: 5 });
});

test("ReserveBudget: prepaid balance, 90% default stop, slider adjustment, month rollover and 402 detection", () => {
  const dec = new Date(2026, 11, 17, 12, 0), jan = new Date(2027, 0, 2, 12, 0);

  // Without balance: tracks monthly spend and resets in new month
  let b = addSpend(undefined, { usd: 1.25, tokens: 100_000, cachedTokens: 70_000 }, dec);
  assert.equal(b.balanceUsd, undefined);
  assert.equal(b.spentUsd, 1.25);
  assert.equal(b.tokens, 100_000);
  assert.equal(b.cachedTokens, 70_000);
  assert.equal(budgetReached(b), false);
  const rolled = normalizeBudget(b, jan);
  assert.equal(rolled.spentUsd, 0);
  assert.equal(rolled.tokens, 0);

  // Setting balance resets spent to 0 and sets default 90% stop
  b = setBalance(b, 10, dec);
  assert.equal(b.balanceUsd, 10);
  assert.equal(b.stopUsd, 10 * DEFAULT_STOP_RATIO);
  assert.equal(b.spentUsd, 0);
  assert.equal(budgetReached(b), false);

  // Spending up to and past stop triggers budgetReached
  b = addSpend(b, { usd: 5.5, tokens: 500_000, cachedTokens: 400_000 }, dec);
  assert.equal(budgetReached(b), false);
  // With balance set, new calendar month does NOT erase prepaid balance tracking
  assert.equal(normalizeBudget(b, jan).spentUsd, 5.5);

  b = addSpend(b, { usd: 3.5, tokens: 300_000, cachedTokens: 200_000 }, dec);
  assert.equal(b.spentUsd, 9);
  assert.equal(budgetReached(b), true);

  // Dragging stop limit higher unblocks; explicit 0 stop stays 0 through normalizeBudget
  b = setStop(b, 9.8, dec);
  assert.equal(b.stopUsd, 9.8);
  assert.equal(budgetReached(b), false);
  const zeroStop = normalizeBudget(setStop(b, 0, dec), dec);
  assert.equal(zeroStop.stopUsd, 0);
  assert.equal(budgetReached(zeroStop), true);

  // New balance preserves prior stop ratio (9.8 / 10 = 98%)
  const refilled = setBalance(b, 20, jan);
  assert.equal(refilled.balanceUsd, 20);
  assert.equal(refilled.stopUsd, 19.6);
  assert.equal(refilled.spentUsd, 0);

  // Entering 0 removes balance tracking
  const cleared = setBalance(refilled, 0, jan);
  assert.equal(cleared.balanceUsd, undefined);
  assert.equal(cleared.stopUsd, undefined);

  // parseUsd handles dot, comma, $ prefix, 0, and rejects junk
  assert.equal(parseUsd("10"), 10);
  assert.equal(parseUsd("$12.50"), 12.5);
  assert.equal(parseUsd("12,50 $"), 12.5);
  assert.equal(parseUsd("0"), 0);
  assert.equal(parseUsd("-5"), undefined);
  assert.equal(parseUsd("abc"), undefined);
  assert.equal(parseUsd(""), undefined);

  // isCreditExhausted matches HTTP 402 / Payment Required / insufficient credits, not 429
  assert.ok(isCreditExhausted("Error 402: Payment Required"));
  assert.ok(isCreditExhausted("Your account has insufficient credits for this request"));
  assert.ok(isCreditExhausted("PREPAID_CREDITS_EXHAUSTED: billing balance empty"));
  assert.ok(!isCreditExhausted("RESOURCE_EXHAUSTED (429)"));
  assert.ok(!isCreditExhausted(undefined));

  // GeminiReserve credit pause lasts RESERVE_CREDIT_PAUSE_MS and clears on resume()
  const r = new GeminiReserve({
    agy: () => undefined, realHome: "", reserveHome: "", cwd: () => undefined, key: async () => undefined,
    clientVersion: "test", onClientRequest: async () => null, onNotification: () => undefined, onExit: () => undefined, log: () => undefined,
  });
  const beforePause = Date.now();
  r.pause("credit", RESERVE_CREDIT_PAUSE_MS);
  assert.equal(r.paused(), "credit");
  assert.ok(r.pausedUntilMs >= beforePause + RESERVE_CREDIT_PAUSE_MS - 1000);
  r.resume();
  assert.equal(r.paused(), undefined);
});

test("ReserveJournal: handover names turns, tools and files, is capped, and clones independently", () => {
  const j = new ReserveJournal();
  assert.equal(j.handover(), undefined);
  j.observe({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ignored – no turn yet" } });
  j.user("fix the parser");
  j.observe({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done, " } });
  j.observe({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "tests pass." } });
  j.observe({ sessionUpdate: "tool_call", title: "Edit parser.ts", kind: "edit", locations: [{ path: "src/parser.ts" }] });
  const c = j.clone();
  j.user("second");
  const note = j.handover()!;
  assert.match(note, /^\[Levity handover\]/);
  assert.match(note, /User: fix the parser/);
  assert.match(note, /Assistant: Done, tests pass\./);
  assert.match(note, /Tools used: Edit parser\.ts/);
  assert.match(note, /Files edited: src\/parser\.ts/);
  assert.match(note, /User: second/);
  assert.doesNotMatch(c.handover()!, /second/);
  const big = new ReserveJournal();
  for (let i = 0; i < 20; i++) { big.user(`turn ${i} ${"x".repeat(2000)}`); big.observe({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "y".repeat(2000) } }); }
  const n = big.handover()!;
  assert.ok(n.length < 7_200, `note is capped (${n.length})`);
  assert.doesNotMatch(n, /turn 0 /, "only the last turns");
  assert.match(n, /End of handover/);
});

test("checkGeminiKey: one GET with the key in a header (never in the URL); rejected / unverified; key redacted from errors", async () => {
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  const r = await checkGeminiKey(GOOD_KEY, async (url, init) => { calls.push({ url, headers: init.headers }); return { status: 200 }; });
  assert.equal(r.verdict, "ok");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, GEMINI_MODELS_URL);
  assert.equal(calls[0].headers["x-goog-api-key"], GOOD_KEY);
  assert.ok(!calls[0].url.includes(GOOD_KEY));
  assert.equal((await checkGeminiKey(BAD_KEY, async () => ({ status: 403 }))).verdict, "rejected");
  assert.equal((await checkGeminiKey(GOOD_KEY, async () => ({ status: 503 }))).verdict, "unverified");
  const net = await checkGeminiKey(GOOD_KEY, async () => { throw new Error(`connect failed for ${GOOD_KEY}`); });
  assert.equal(net.verdict, "unverified");
  assert.ok(!net.error!.includes(GOOD_KEY));
});

test("copySessionFiles: only this session's files; invalid ids refused", () => {
  const a = mkTmp("lv-copy-a-"), b = mkTmp("lv-copy-b-");
  const id = "0b5c7c3e-6a51-4c1e-9a7e-2f1d3c4b5a69", other = "11111111-2222-3333-4444-555555555555";
  const conv = path.join(a, ".gemini", "antigravity-cli", "conversations");
  fs.mkdirSync(conv, { recursive: true });
  for (const f of [`${id}.db`, `${id}.db-wal`, `${id}.db-shm`, `${other}.db`]) fs.writeFileSync(path.join(conv, f), f);
  fs.mkdirSync(path.join(a, ".gemini", "antigravity-cli", "brain", id), { recursive: true });
  fs.writeFileSync(path.join(a, ".gemini", "antigravity-cli", "brain", id, "task.md"), "t");
  const copied = copySessionFiles(id, a, b);
  // .db-shm wird nie mitkopiert (SQLite baut es aus .db-wal neu)
  assert.deepEqual(copied.sort(), [`brain/${id}/`, `conversations/${id}.db`, `conversations/${id}.db-wal`]);
  assert.ok(!fs.existsSync(path.join(b, ".gemini", "antigravity-cli", "conversations", `${id}.db-shm`)));
  assert.ok(!fs.existsSync(path.join(b, ".gemini", "antigravity-cli", "conversations", `${other}.db`)));
  assert.throws(() => copySessionFiles("../../etc", a, b), /invalid session id/);
  // Stale WAL/SHM im Ziel entfernen, wenn die Quelle sauber gecheckpointet (nur .db) ist
  const convA = path.join(a, ".gemini", "antigravity-cli", "conversations");
  const convB = path.join(b, ".gemini", "antigravity-cli", "conversations");
  fs.rmSync(path.join(convA, `${id}.db-wal`));
  fs.writeFileSync(path.join(convB, `${id}.db-shm`), "old-shm");
  copySessionFiles(id, a, b);
  assert.ok(!fs.existsSync(path.join(convB, `${id}.db-wal`)));
  assert.ok(!fs.existsSync(path.join(convB, `${id}.db-shm`)));
});

test("syncNewerReserveSessions: restores newer reserve DBs, preserves newer main DBs, ignores shm-only touches", () => {
  const realHome = mkTmp("lv-sync-real-"), reserveHome = mkTmp("lv-sync-res-");
  const realConv = path.join(realHome, ".gemini", "antigravity-cli", "conversations");
  const resConv = path.join(reserveHome, ".gemini", "antigravity-cli", "conversations");
  fs.mkdirSync(realConv, { recursive: true });
  fs.mkdirSync(resConv, { recursive: true });

  const setMtime = (file: string, ms: number) => { const t = new Date(ms); fs.utimesSync(file, t, t); };
  const base = Date.now() - 60_000;

  // 1) Reserve-DB ist neuer → muss zurückkopiert werden (inkl. .db-wal)
  const newerId = "aaaaaaaa-1111-4111-8111-111111111111";
  fs.writeFileSync(path.join(realConv, `${newerId}.db`), "old-main");
  setMtime(path.join(realConv, `${newerId}.db`), base);
  fs.writeFileSync(path.join(resConv, `${newerId}.db`), "new-reserve");
  fs.writeFileSync(path.join(resConv, `${newerId}.db-wal`), "new-wal");
  setMtime(path.join(resConv, `${newerId}.db`), base + 5_000);
  setMtime(path.join(resConv, `${newerId}.db-wal`), base + 10_000);

  // 2) Echtes HOME ist neuer (z. B. nach Weiterarbeit im Abo) → darf NICHT überschrieben werden
  const mainNewerId = "bbbbbbbb-2222-4222-8222-222222222222";
  fs.writeFileSync(path.join(realConv, `${mainNewerId}.db`), "newer-main");
  setMtime(path.join(realConv, `${mainNewerId}.db`), base + 20_000);
  fs.writeFileSync(path.join(resConv, `${mainNewerId}.db`), "older-reserve");
  setMtime(path.join(resConv, `${mainNewerId}.db`), base + 5_000);

  // 3) Nur .db-shm angefasst, .db unverändert → darf NICHT als neuer gelten
  const shmOnlyId = "cccccccc-3333-4333-8333-333333333333";
  fs.writeFileSync(path.join(realConv, `${shmOnlyId}.db`), "same-main");
  setMtime(path.join(realConv, `${shmOnlyId}.db`), base);
  fs.writeFileSync(path.join(resConv, `${shmOnlyId}.db`), "same-res");
  fs.writeFileSync(path.join(resConv, `${shmOnlyId}.db-shm`), "shm-touch");
  setMtime(path.join(resConv, `${shmOnlyId}.db`), base);
  setMtime(path.join(resConv, `${shmOnlyId}.db-shm`), base + 30_000);
  assert.equal(conversationMtimeMs(shmOnlyId, reserveHome), conversationMtimeMs(shmOnlyId, realHome));

  // 4) Sitzung existiert nur in der Reserve (z. B. Fork) → muss ins echte HOME kopiert werden
  const forkOnlyId = "dddddddd-4444-4444-8444-444444444444";
  fs.writeFileSync(path.join(resConv, `${forkOnlyId}.db`), "fork-only");
  setMtime(path.join(resConv, `${forkOnlyId}.db`), base + 2_000);

  const first = syncNewerReserveSessions(reserveHome, realHome);
  assert.deepEqual(first.synced.sort(), [newerId, forkOnlyId].sort());
  assert.deepEqual(first.skipped.sort(), [mainNewerId, shmOnlyId].sort());
  assert.deepEqual(first.failed, []);
  assert.equal(fs.readFileSync(path.join(realConv, `${newerId}.db`), "utf8"), "new-reserve");
  assert.equal(fs.readFileSync(path.join(realConv, `${newerId}.db-wal`), "utf8"), "new-wal");
  assert.equal(fs.readFileSync(path.join(realConv, `${mainNewerId}.db`), "utf8"), "newer-main");
  assert.equal(fs.readFileSync(path.join(realConv, `${shmOnlyId}.db`), "utf8"), "same-main");
  assert.equal(fs.readFileSync(path.join(realConv, `${forkOnlyId}.db`), "utf8"), "fork-only");

  // Zweiter Durchlauf: nichts mehr neuer → alles übersprungen (idempotent)
  const second = syncNewerReserveSessions(reserveHome, realHome);
  assert.deepEqual(second.synced, []);
  assert.equal(second.skipped.length, 4);
  assert.deepEqual(second.failed, []);
});

test("SettingsGuard: restores only modelProvider, never touches unreadable JSON", () => {
  const home = mkTmp("lv-guard-");
  const dir = path.join(home, ".gemini", "antigravity-cli");
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, "settings.json");
  const logs: string[] = [];
  fs.writeFileSync(f, JSON.stringify({ modelProvider: "google", theme: "dark" }));
  const g = new SettingsGuard(home, (l) => logs.push(l));
  g.snapshot();
  fs.writeFileSync(f, JSON.stringify({ modelProvider: "gemini", theme: "light" }));
  assert.equal(g.check(), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(f, "utf8")), { modelProvider: "google", theme: "light" });
  // vorher ohne modelProvider → Schlüssel wieder entfernen
  fs.writeFileSync(f, JSON.stringify({ theme: "x" }));
  g.snapshot();
  fs.writeFileSync(f, JSON.stringify({ theme: "x", modelProvider: "gemini" }));
  assert.equal(g.check(), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(f, "utf8")), { theme: "x" });
  // kaputtes JSON: Finger weg
  fs.writeFileSync(f, "{ not json");
  g.snapshot();
  assert.equal(g.check(), false);
  assert.equal(fs.readFileSync(f, "utf8"), "{ not json");
  assert.equal(g.check(), false);
});

// ---------- Abläufe gegen zwei simulierte agy-Prozesse ----------

const group = (name: string, models: string, remaining: number): UsageGroup => ({
  name, description: `Models within this group: ${models}`,
  buckets: [{ id: `${name}-w`, name: "weekly", window: "weekly", remainingFraction: remaining }],
});
const usage = (gemini: number, claude: number): UsageGroup[] => [
  group("Gemini Models", "Gemini 4 Neon, Gemini 3.8 Flash", gemini),
  group("Claude and GPT models", "Claude Sonnet 5.5, Claude Opus 5.5", claude),
];
const optOf = (opts: ConfigOption[], id: string) => opts.find((o) => o.id === id || o.category === id);

interface Harness {
  main: AcpConnection;
  reserve: GeminiReserve;
  fallback: QuotaFallback;
  target: FallbackTarget;
  sessionId: string;
  realHome: string;
  reserveHome: string;
  hints: Array<FallbackHint | { kind: "mode-abort"; mode: string }>;
  logs: string[];
  exits: number;
  inReserve: boolean;
  tokens: MonthlyTokens | undefined;
  limit: number;
  keySet: boolean;
  setUsage(g: UsageGroup[] | undefined): void;
  setControl(c: Record<string, unknown>): void;
  events(): Array<Record<string, any>>;
  prompts(): Array<Record<string, any>>;
  send(text: string, cancelled?: () => boolean): Promise<Attempt<any>>;
  choose(configId: string, value: string): Promise<void>;
}

async function harness(opts: { setting?: FallbackSetting; key?: string; usage?: UsageGroup[]; control?: Record<string, unknown>; leak?: boolean; limit?: number; preferred?: string } = {}): Promise<Harness> {
  const dir = mkTmp("lv-reserve-");
  const realHome = path.join(dir, "home");
  const reserveHome = path.join(dir, "reserve-home");
  const cwd = path.join(dir, "work");
  fs.mkdirSync(cwd, { recursive: true });
  // Einstellungen des Nutzers im echten HOME – müssen am Ende unverändert sein
  fs.mkdirSync(path.join(realHome, ".gemini", "antigravity-cli"), { recursive: true });
  fs.writeFileSync(path.join(realHome, ".gemini", "antigravity-cli", "settings.json"), JSON.stringify({ modelProvider: "google", theme: "dark" }));
  const control = path.join(dir, "control.json");
  const log = path.join(dir, "log.jsonl");
  fs.writeFileSync(control, JSON.stringify(opts.control ?? {}));
  delete process.env.FAKE_AGY_STORE;
  Object.assign(process.env, { FAKE_AGY_CONTROL: control, FAKE_AGY_LOG: log });

  const logs: string[] = [];
  const main = new AcpConnection(process.execPath, cwd, async () => null, (l) => logs.push(l), { prefixArgs: [FAKE_AGY], env: { HOME: realHome, USERPROFILE: realHome } });
  cleanups.push(() => main.dispose());
  await main.start("test");
  await main.request("authenticate", { methodId: "oauth-personal" });
  const res = await main.request<any>("session/new", { cwd, mcpServers: [] });
  const sessionId: string = res.sessionId;

  const activity = new TurnActivity();
  let journal = new ReserveJournal();
  let aboConfig: ConfigOption[] = [];
  let handover: string | undefined;
  let groups = opts.usage;

  const h = {} as Harness;
  const target: FallbackTarget = { configOptions: res.configOptions };
  const reserve = new GeminiReserve({
    agy: () => ({ path: process.execPath, prefixArgs: [FAKE_AGY] }),
    realHome, reserveHome,
    cwd: () => cwd,
    key: async () => (h.keySet ? opts.key ?? GOOD_KEY : undefined),
    clientVersion: "test",
    onClientRequest: async () => null,
    onNotification: (method, params: any) => {
      if (method === "session/update" && params?.sessionId === sessionId) { activity.observe(params.update); journal.observe(params.update); }
    },
    onExit: () => { h.exits++; },
    log: (l) => logs.push(l),
    extraEnv: opts.leak ? { FAKE_AGY_LEAK: "1" } : undefined,
  });
  cleanups.push(() => reserve.stop());
  main.on("notification", (method: string, params: any) => {
    if (method === "session/update" && params?.sessionId === sessionId) activity.observe(params.update);
  });

  const limit = () => h.limit;
  const fallback: QuotaFallback = new QuotaFallback({
    usage: () => groups,
    freshUsage: async () => groups,
    settings: () => ({ mode: opts.setting ?? "auto", preferred: opts.preferred }),
    reserve: {
      ready: () => h.keySet && !reserve.paused() && (!limit() || tokensThisMonth(h.tokens) < limit()),
      active: () => h.inReserve,
      canLeave: () => !reserve.runningSubagents(sessionId),
      enter: async (t) => {
        aboConfig = t.configOptions;
        const mode = optOf(aboConfig, "mode")?.currentValue;
        const wish = fallback.wish(t);
        try {
          const o = await reserve.enter({
            sessionId, cwd, mode, main,
            wishModel: wish?.model, wishThought: wish?.thought, preferred: opts.preferred,
          });
          h.inReserve = true;
          journal = new ReserveJournal();
          t.configOptions = mergeReserveConfig(aboConfig, o);
          return true;
        } catch (e) {
          if (e instanceof ReserveAbort && e.reason === "mode" && mode) h.hints.push({ kind: "mode-abort", mode });
          else reserve.pause("error");
          return false;
        }
      },
      leave: async (t) => {
        const r = await reserve.leave({ sessionId, cwd, mode: optOf(t.configOptions, "mode")?.currentValue, main, mainKnows: true });
        h.inReserve = false;
        t.configOptions = r.configOptions;
        handover = r.copiedBack ? undefined : journal.handover();
        return true;
      },
      failed: (_t, msg) => reserve.pause(isKeyRejected(msg) ? "key" : "error"),
    },
    setOption: async (t, configId, value) => {
      const conn = h.inReserve ? reserve.current! : main;
      const r = await conn.request<any>("session/set_config_option", { sessionId, configId, value });
      t.configOptions = h.inReserve ? mergeReserveConfig(aboConfig, r.configOptions) : r.configOptions;
      return t.configOptions;
    },
    hint: (_t, hint) => h.hints.push(hint),
    log: (l) => logs.push(l),
  });
  fallback.remember(target, target.configOptions);

  // wie ChatManager.sessionConn: Reserve-Chats nach einem Prozessende vor der nächsten Nachricht neu laden
  const sessionConn = async (): Promise<AcpConnection> => {
    if (!h.inReserve) return main;
    const conn = await reserve.connection();
    if (!reserve.hasSession(sessionId)) {
      const o = await reserve.reload({
        sessionId, cwd, mode: optOf(target.configOptions, "mode")?.currentValue,
        wishModel: optOf(target.configOptions, "model")?.currentValue,
        wishThought: optOf(target.configOptions, "thought_level")?.currentValue,
      });
      if (o.length) target.configOptions = mergeReserveConfig(aboConfig, o);
    }
    return conn;
  };

  Object.assign(h, {
    main, reserve, fallback, target, sessionId, realHome, reserveHome,
    hints: [], logs, exits: 0, inReserve: false, tokens: undefined, limit: opts.limit ?? 0, keySet: opts.key !== "",
    setUsage: (g: UsageGroup[] | undefined) => { groups = g; },
    setControl: (c: Record<string, unknown>) => fs.writeFileSync(control, JSON.stringify(c)),
    events: () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []),
    prompts: () => h.events().filter((e) => e.ev === "prompt"),
    send: (text: string, cancelled = () => false) => fallback.run(target, async (continuation) => {
      activity.reset();
      const inRes = h.inReserve;
      try {
        const c = await sessionConn();
        let prompt: unknown[] = [{ type: "text", text: continuation ? CONTINUE_PROMPT : text }];
        const note = inRes ? undefined : handover;
        if (note) prompt = [{ type: "text", text: note }, ...prompt];
        if (inRes) { journal.user(text); reserve.setBusy(sessionId, true); }
        const result = await c.request<any>("session/prompt", { sessionId, prompt });
        if (note) handover = undefined;
        if (inRes) h.tokens = addTokens(h.tokens, result?.usage?.totalTokens ?? 0);
        return { result, errorText: activity.errorText, started: activity.started };
      } catch (error) {
        return { error, started: activity.started };
      } finally {
        if (inRes) reserve.setBusy(sessionId, false);
      }
    }, cancelled),
    choose: async (configId: string, value: string) => {
      // wie ChatManager.setConfig: in der Reserve unbekanntes Modell → nur Wunsch merken, nichts senden
      if (h.inReserve && configId === "model" && !(reserve.models ?? []).includes(value)) {
        fallback.userChose(target, configId, value, target.configOptions);
        return;
      }
      const conn = h.inReserve ? reserve.current! : main;
      const r = await conn.request<any>("session/set_config_option", { sessionId, configId, value });
      target.configOptions = h.inReserve ? mergeReserveConfig(aboConfig, r.configOptions) : r.configOptions;
      fallback.userChose(target, configId, value, target.configOptions);
    },
  });
  return h;
}

const cur = (h: Harness, id = "model") => optOf(h.target.configOptions, id)?.currentValue;
const realSettings = (h: Harness) => JSON.parse(fs.readFileSync(path.join(h.realHome, ".gemini", "antigravity-cli", "settings.json"), "utf8"));
const realAuth = (h: Harness) => JSON.parse(fs.readFileSync(path.join(h.realHome, ".gemini", "antigravity-cli", "fake-auth.json"), "utf8")).method;

test("reserve flow: all empty → reserve → back; one shared conversation, Google login and settings untouched", async () => {
  const h = await harness({ usage: usage(0, 0), control: { empty: ["gemini", "claude"] } });
  await h.choose("mode", "accept-edits");
  const a = await h.send("one");
  assert.equal(a.error, undefined);
  assert.equal(a.reserve, true);
  assert.equal(h.inReserve, true);
  assert.deepEqual(h.hints, [{ kind: "reserve", to: "Gemini 4 Neon" }]);
  let p = h.prompts();
  assert.equal(p.length, 1, "no wasted attempt on the empty plan");
  assert.deepEqual([p[0].api, p[0].model, p[0].mode, p[0].text], [true, "gemini-4-neon", "accept-edits", "one"]);
  // Modus zuerst gesetzt (vor Modell/Denkstufe), im Reserve-Prozess
  const resSets = h.events().filter((e) => e.ev === "set" && e.api);
  assert.equal(resSets[0].configId, "mode");
  // Sitzung liegt in der Reserve – und ist dort dieselbe Sitzung
  assert.ok(fs.existsSync(path.join(h.reserveHome, ".gemini", "antigravity-cli", "conversations", `${h.sessionId}.db`)));
  await h.send("two");
  p = h.prompts();
  assert.equal(p[1].api, true);
  // Nur die Reserve ist mit dem Schlüssel angemeldet
  assert.equal(realAuth(h), "oauth-personal");
  assert.deepEqual(realSettings(h), { modelProvider: "google", theme: "dark" });

  // Kontingent zurück → von selbst zurück ins Abo; agy bekommt die Übergabe-Notiz
  h.setUsage(usage(0.5, 0.5));
  h.setControl({});
  const b = await h.send("three");
  assert.equal(b.error, undefined);
  assert.equal(h.inReserve, false);
  assert.deepEqual(h.hints.at(-1), { kind: "back", to: "Gemini 4 Neon", fromReserve: true });
  p = h.prompts();
  const last = p.at(-1)!;
  assert.equal(last.api, false);
  assert.equal(last.mode, "accept-edits", "mode restored in the main process");
  assert.match(last.text, /^\[Levity handover\]/);
  assert.match(last.text, /User: one/);
  assert.match(last.text, /User: two/);
  assert.match(last.text, /three$/);
  // nächste Nachricht ohne Notiz
  await h.send("four");
  assert.equal(h.prompts().at(-1)!.text, "four");
  assert.equal(realAuth(h), "oauth-personal");
  assert.deepEqual(realSettings(h), { modelProvider: "google", theme: "dark" });
});

test("reserve flow: Claude wish, whole plan empty (error only, usage lags) → plan pots once each, then reserve", async () => {
  const h = await harness({ usage: usage(0.6, 0.6), control: { empty: ["gemini", "claude"] } });
  await h.choose("model", "claude-opus-5-5");
  const a = await h.send("hi");
  assert.equal(a.error, undefined);
  assert.deepEqual(h.prompts().map((p) => [p.api, p.model]), [[false, "claude-opus-5-5"], [false, "gemini-4-neon"], [true, "gemini-4-neon"]]);
  assert.equal(h.hints.at(-1)!.kind, "reserve");
  assert.equal(h.fallback.wish(h.target)?.model, "claude-opus-5-5", "the wish stays Claude");
});

test("reserve flow: agy's quota notice (\"⚠ Individual quota reached\") with sameModel → straight into the reserve, same message", async () => {
  const h = await harness({ setting: "sameModel", usage: usage(0.6, 0.6), control: { empty: ["gemini"], errorStyle: "notice" } });
  const a = await h.send("hi");
  assert.equal(a.errorText, undefined);
  assert.deepEqual(h.prompts().map((p) => [p.api, p.model, p.text]), [[false, "gemini-4-neon", "hi"], [true, "gemini-4-neon", "hi"]]);
  assert.equal(h.hints.at(-1)!.kind, "reserve");
});

test("reserve flow: quota notices from both plan pots (auto) → Claude once, then the reserve", async () => {
  const h = await harness({ usage: usage(0.6, 0.6), control: { empty: ["gemini", "claude"], errorStyle: "notice" } });
  const a = await h.send("hi");
  assert.equal(a.errorText, undefined);
  assert.deepEqual(h.prompts().map((p) => [p.api, p.model]), [[false, "gemini-4-neon"], [false, "claude-sonnet-5-5"], [true, "gemini-4-neon"]]);
  assert.equal(h.hints.at(-1)!.kind, "reserve");
});

test("reserve flow: every pot empty incl. the reserve → each tried once, original error, chat back in the plan", async () => {
  const h = await harness({ usage: usage(0.6, 0.6), control: { empty: ["gemini", "claude", "api"] } });
  const a = await h.send("hi");
  assert.match(String((a.error as Error)?.message), /RESOURCE_EXHAUSTED/);
  assert.deepEqual(h.prompts().map((p) => p.api), [false, false, true]);
  assert.equal(h.inReserve, false, "back in the main process so the limit card applies");
  assert.equal(h.reserve.paused(), "error");
});

test("reserve flow: the mode is restored first; a mode the reserve lacks aborts the move and reopens in the plan", async () => {
  const h = await harness({ usage: usage(0, 0), control: { empty: ["gemini", "claude"] } });
  await h.choose("mode", "auto");
  const a = await h.send("hi");
  assert.match(String((a.error as Error)?.message), /RESOURCE_EXHAUSTED/, "the plan's error, no silent mode downgrade");
  assert.equal(h.inReserve, false);
  assert.deepEqual(h.hints, [{ kind: "mode-abort", mode: "auto" }]);
  assert.equal(h.prompts().filter((p) => p.api).length, 0, "nothing ran in the reserve");
  // im Abo wieder geöffnet, Modus wiederhergestellt
  const p = h.prompts().at(-1)!;
  assert.deepEqual([p.api, p.mode], [false, "auto"]);
  // anderer Modus → Reserve geht
  await h.choose("mode", "plan");
  h.reserve.resume();
  const b = await h.send("again");
  assert.equal(b.error, undefined);
  assert.deepEqual([h.prompts().at(-1)!.api, h.prompts().at(-1)!.mode], [true, "plan"]);
});

test("reserve flow: rejected key → pause 'key', chat back in the plan, the Google login is not touched", async () => {
  const h = await harness({ key: BAD_KEY, usage: usage(0, 0), control: { empty: ["gemini", "claude"] } });
  const a = await h.send("hi");
  // Der erste Fehler bleibt der gezeigte; er kam aus der Reserve → manager.ts hält das Google-Konto für angemeldet
  assert.equal(a.reserve, true);
  assert.match(String(a.errorText), /API key not valid/);
  assert.equal(h.prompts().filter((p) => p.api).length, 1, "no retry with the rejected key");
  assert.equal(h.reserve.paused(), "key");
  assert.equal(h.inReserve, false);
  assert.equal(realAuth(h), "oauth-personal");
  assert.equal(h.fallback.canFallback(h.target), false, "paused → the webview shows the limit card");
  assert.ok(!h.logs.some((l) => l.includes(BAD_KEY)));
});

test("reserve flow: the reserve process dies → error for this message only, the chat reloads before the next one", async () => {
  const h = await harness({ usage: usage(0, 0), control: { empty: ["gemini", "claude"] } });
  await h.send("one");
  assert.equal(h.inReserve, true);
  h.setControl({ empty: ["gemini", "claude"], exitOnPrompt: true });
  const a = await h.send("two");
  assert.ok(a.error, "the dying process ends this message with an error");
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(h.exits, 1);
  assert.equal(h.reserve.running, false);
  assert.equal(h.inReserve, true, "the chat stays in the reserve");
  h.setControl({ empty: ["gemini", "claude"] });
  const b = await h.send("three");
  assert.equal(b.error, undefined);
  const p = h.prompts().at(-1)!;
  assert.equal(p.api, true);
  assert.equal(p.text, "three");
  // gleiche Sitzung: agy kennt alle drei Nachrichten
  const db = JSON.parse(fs.readFileSync(path.join(h.reserveHome, ".gemini", "antigravity-cli", "conversations", `${h.sessionId}.db`), "utf8"));
  assert.deepEqual(db.history.filter((x: any) => x.role === "user").map((x: any) => x.text), ["one", "two", "three"]);
});

test("reserve flow: cancelling during the move → no prompt goes out anywhere", async () => {
  const h = await harness({ usage: usage(0, 0), control: { empty: ["gemini", "claude"] } });
  let cancelled = false;
  const realEnter = h.reserve.enter.bind(h.reserve);
  h.reserve.enter = async (r) => { const o = await realEnter(r); cancelled = true; return o; };
  const a = await h.send("hi", () => cancelled);
  assert.equal(a.skipped, true);
  assert.equal(h.prompts().length, 0);
});

test("reserve flow: model choice in the reserve – reserve models switch there, plan-only models become the wish", async () => {
  const h = await harness({ usage: usage(0, 0), control: { empty: ["gemini", "claude"] } });
  await h.send("one");
  // Modellauswahl zeigt weiter die Liste des Abos
  assert.ok(optOf(h.target.configOptions, "model")!.options.some((o) => o.value === "claude-opus-5-5"));
  await h.choose("model", "gemini-3.8-flash");
  await h.send("two");
  assert.deepEqual([h.prompts().at(-1)!.api, h.prompts().at(-1)!.model], [true, "gemini-3.8-flash"]);
  // Claude gibt es in der Reserve nicht: Wunsch merken, weiter in der Reserve
  await h.choose("model", "claude-opus-5-5");
  assert.equal(h.fallback.wish(h.target)?.model, "claude-opus-5-5");
  await h.send("three");
  assert.equal(h.prompts().at(-1)!.api, true);
  // Claude-Kontingent wieder da → zurück ins Abo, direkt auf das gewählte Modell
  h.setUsage(usage(0, 0.5));
  h.setControl({ empty: ["gemini"] });
  await h.send("four");
  const p = h.prompts().at(-1)!;
  assert.deepEqual([p.api, p.model], [false, "claude-opus-5-5"]);
  assert.equal(h.inReserve, false);
});

test("reserve: off, missing key and monthly limit keep the reserve unused", async () => {
  // aus
  const off = await harness({ setting: "off", usage: usage(0, 0), control: { empty: ["gemini", "claude"] } });
  const a = await off.send("hi");
  assert.ok(a.error);
  assert.equal(off.prompts().filter((p) => p.api).length, 0);
  assert.equal(off.reserve.running, false, "the reserve process was never started");
  // kein Schlüssel
  const nokey = await harness({ key: "", usage: usage(0, 0), control: { empty: ["gemini", "claude"] } });
  const b = await nokey.send("hi");
  assert.ok(b.error);
  assert.equal(nokey.reserve.running, false);
  await assert.rejects(nokey.reserve.connection(), (e: unknown) => e instanceof ReserveAbort && e.reason === "key");
  // Monatsgrenze: nach Erreichen zurück ins Abo, dann die Limit-Karte
  const lim = await harness({ limit: 20, usage: usage(0, 0), control: { empty: ["gemini", "claude"] } });
  await lim.send("one"); // 15 Tokens
  assert.equal(lim.inReserve, true);
  await lim.send("two"); // 30 ≥ 20
  assert.equal(tokensThisMonth(lim.tokens), 30);
  const c = await lim.send("three");
  assert.match(String((c.error as Error)?.message), /RESOURCE_EXHAUSTED/);
  assert.equal(lim.inReserve, false);
  assert.equal(lim.prompts().filter((p) => p.api).length, 2);
  assert.equal(lim.fallback.canFallback(lim.target), false);
});

test("reserve: the API key appears in no log line, even when agy prints it", async () => {
  const h = await harness({ leak: true, usage: usage(0, 0), control: { empty: ["gemini", "claude"] } });
  await h.send("hi");
  assert.equal(h.inReserve, true);
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(h.logs.some((l) => l.includes("«API key»")), "the leaked line was seen and redacted");
  assert.ok(!h.logs.some((l) => l.includes(GOOD_KEY)));
  assert.equal(h.reserve.redact(`error ${GOOD_KEY}`), "error «API key»");
  // auch nicht in den Einstellungen oder Sitzungsdateien des echten HOME
  const walk = (d: string): string[] => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
  for (const f of walk(h.realHome)) assert.ok(!fs.readFileSync(f, "utf8").includes(GOOD_KEY), f);
});

test("reserve: the reserve home gets modelProvider gemini; remove() deletes it", async () => {
  const h = await harness({ usage: usage(0, 0), control: { empty: ["gemini", "claude"] } });
  await h.send("hi");
  const s = JSON.parse(fs.readFileSync(path.join(h.reserveHome, ".gemini", "antigravity-cli", "settings.json"), "utf8"));
  assert.equal(s.modelProvider, "gemini");
  assert.deepEqual(realSettings(h), { modelProvider: "google", theme: "dark" });
  await h.reserve.remove();
  assert.equal(h.reserve.running, false);
  assert.ok(!fs.existsSync(h.reserveHome) || fs.readdirSync(h.reserveHome).length === 0);
});

test("reserve: enter() never overwrites a newer reserve DB with a stale main DB", async () => {
  const h = await harness({ usage: usage(0, 0), control: { empty: ["gemini", "claude"] } });
  // 1) Nachricht in der Reserve schreiben
  await h.send("reserve-only-message");
  assert.equal(h.inReserve, true);
  // 2) Reserve-Prozess stoppen und so tun, als ob der Chat erneut in die Reserve wechselt,
  //    während realHome noch auf dem älteren Stand (ohne reserve-only-message) liegt
  await h.reserve.stopAndWait(2_000);
  const resDb = path.join(h.reserveHome, ".gemini", "antigravity-cli", "conversations", `${h.sessionId}.db`);
  const realDb = path.join(h.realHome, ".gemini", "antigravity-cli", "conversations", `${h.sessionId}.db`);
  const tOld = new Date(Date.now() - 10_000);
  const tNew = new Date(Date.now());
  fs.utimesSync(realDb, tOld, tOld);
  fs.utimesSync(resDb, tNew, tNew);
  assert.equal(isReserveSessionNewer(h.sessionId, h.reserveHome, h.realHome), true);

  await h.reserve.enter({ sessionId: h.sessionId, cwd: path.dirname(h.realHome), main: h.main });
  const afterDb = JSON.parse(fs.readFileSync(resDb, "utf8"));
  assert.ok(
    afterDb.history.some((x: any) => x.text === "reserve-only-message"),
    "newer reserve history must survive re-entering the reserve",
  );
});

test("reserve: leave() with mainKnows=false copies full reserve history back to realHome", async () => {
  const h = await harness({ usage: usage(0, 0), control: { empty: ["gemini", "claude"] } });
  await h.send("written-in-reserve");
  assert.equal(h.inReserve, true);
  await h.reserve.stopAndWait(2_000);
  const { copiedBack } = await h.reserve.leave({
    sessionId: h.sessionId,
    cwd: path.dirname(h.realHome),
    main: h.main,
    mainKnows: false,
  });
  assert.equal(copiedBack, true);
  const realDb = JSON.parse(fs.readFileSync(path.join(h.realHome, ".gemini", "antigravity-cli", "conversations", `${h.sessionId}.db`), "utf8"));
  assert.ok(
    realDb.history.some((x: any) => x.text === "written-in-reserve"),
    "realHome DB must contain the full reserve turn after copy-back",
  );
});
