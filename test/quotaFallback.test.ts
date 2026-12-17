// Weiterlaufen bei leerem Kontingent (Stufe 1: Wechsel innerhalb des Abos).
// Reine Logik direkt, die Abläufe gegen ein simuliertes agy (test/fixtures/fake-agy.mjs) als echter Prozess.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AcpConnection } from "../src/agy/acpConnection";
import { QuotaFallback, type Attempt, type FallbackHint, type FallbackTarget } from "../src/features/quotaFallback";
import { CONTINUE_PROMPT, QUOTA_LOCK_MS, QuotaLocks, RESERVE_POT, TurnActivity, fallbackPreview, fallbackSetting, route, type FallbackSetting } from "../src/shared/fallback";
import { groupModelNames, isQuotaError, resetTime } from "../src/shared/quota";
import type { ConfigOption, UsageGroup } from "../src/shared/protocol";

const tmpDirs: string[] = [];
const mkTmp = (p: string) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); tmpDirs.push(d); return d; };
const conns: AcpConnection[] = [];
after(async () => {
  for (const c of conns) c.dispose();
  await new Promise((r) => setTimeout(r, 300)); // Windows: Ordner erst nach Prozessende frei
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

const FAKE_AGY = path.join(import.meta.dirname, "fixtures", "fake-agy.mjs");

// ---------- Testdaten ----------

const group = (name: string, models: string, remaining: number, resetAt?: string): UsageGroup => ({
  name, description: `Models within this group: ${models}`,
  buckets: [{ id: `${name}-w`, name: "weekly", window: "weekly", remainingFraction: remaining, resetTime: resetAt }],
});
const usage = (gemini: number, claude: number): UsageGroup[] => [
  group("Gemini Models", "Gemini 4 Neon, Gemini 3.8 Flash", gemini),
  group("Claude and GPT models", "Claude Sonnet 5.5, Claude Opus 5.5", claude),
];
const modelOpt = (current: string): ConfigOption => ({
  id: "model", name: "Model", type: "select", currentValue: current,
  options: [
    { value: "gemini-4-neon", name: "Gemini 4 Neon" },
    { value: "gemini-3.8-flash", name: "Gemini 3.8 Flash" },
    { value: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" },
    { value: "claude-opus-5-5", name: "Claude Opus 5.5" },
    { value: "mystery-model", name: "Mystery" },
  ],
});
const base = { setting: "auto" as FallbackSetting, reserveReady: false };

// ---------- Routing (reine Funktion) ----------

test("route: no switch while the wished model has quota", () => {
  assert.deepEqual(route({ ...base, model: modelOpt("gemini-4-neon"), wish: "gemini-4-neon", groups: usage(0.5, 0.5) }),
    { kind: "plan", model: "gemini-4-neon", switched: false, group: "Gemini Models" });
});

test("route: empty group → model of another group; preferred model wins", () => {
  const r = route({ ...base, model: modelOpt("gemini-4-neon"), wish: "gemini-4-neon", groups: usage(0, 0.5) });
  assert.deepEqual(r, { kind: "plan", model: "claude-sonnet-5-5", switched: true, group: "Gemini Models" });
  const p = route({ ...base, model: modelOpt("gemini-4-neon"), wish: "gemini-4-neon", groups: usage(0, 0.5), preferred: "Claude Opus 5.5" });
  assert.equal(p.kind === "plan" && p.model, "claude-opus-5-5");
  // Bevorzugtes Modell ohne Kontingent oder unbekannt: erstes freies
  const q = route({ ...base, model: modelOpt("gemini-4-neon"), wish: "gemini-4-neon", groups: usage(0, 0.5), preferred: "gemini-3.8-flash" });
  assert.equal(q.kind === "plan" && q.model, "claude-sonnet-5-5");
});

test("route: decides from the wished model, not the active one (way back)", () => {
  // aktiv ist Claude (Ausweichmodell), Gemini hat wieder Kontingent → zurück
  const r = route({ ...base, model: modelOpt("claude-sonnet-5-5"), wish: "gemini-4-neon", groups: usage(0.3, 0.5) });
  assert.deepEqual(r, { kind: "plan", model: "gemini-4-neon", switched: false, group: "Gemini Models" });
});

test("route: unknown group or missing data → never switch", () => {
  assert.deepEqual(route({ ...base, model: modelOpt("mystery-model"), wish: "mystery-model", groups: usage(0, 0) }),
    { kind: "plan", model: "mystery-model", switched: false });
  assert.deepEqual(route({ ...base, model: modelOpt("gemini-4-neon"), wish: "gemini-4-neon", groups: undefined }),
    { kind: "plan", model: "gemini-4-neon", switched: false });
  assert.deepEqual(route({ ...base, model: undefined, wish: undefined, groups: usage(0, 0) }),
    { kind: "plan", model: "", switched: false });
});

test("route: off → blocked; all empty → reserve if ready, else blocked; tried pots are skipped", () => {
  const m = modelOpt("gemini-4-neon");
  assert.equal(route({ ...base, setting: "off", model: m, wish: "gemini-4-neon", groups: usage(0, 0.5) }).kind, "blocked");
  assert.equal(route({ ...base, model: m, wish: "gemini-4-neon", groups: usage(0, 0) }).kind, "blocked");
  assert.equal(route({ ...base, reserveReady: true, model: m, wish: "gemini-4-neon", groups: usage(0, 0) }).kind, "reserve");
  assert.equal(route({ ...base, reserveReady: true, model: m, wish: "gemini-4-neon", groups: usage(0, 0), tried: new Set([RESERVE_POT]) }).kind, "blocked");
  // Claude-Wunsch, ganzes Abo leer: weiter in der Reserve (mit einem Gemini-Modell) statt anzuhalten
  assert.equal(route({ ...base, reserveReady: true, model: m, wish: "claude-sonnet-5-5", groups: usage(0, 0) }).kind, "reserve");
  // … aber nicht, solange das Abo noch eine andere Gruppe hat
  assert.equal(route({ ...base, reserveReady: true, model: m, wish: "claude-sonnet-5-5", groups: usage(0.5, 0) }).kind, "plan");
  // schon versuchte Gruppe zählt als leer, auch wenn usage sie noch als frei meldet
  const r = route({ ...base, model: m, wish: "gemini-4-neon", groups: usage(0.5, 0.5), tried: new Set(["Gemini Models"]) });
  assert.equal(r.kind === "plan" && r.model, "claude-sonnet-5-5");
});

test("route: sameModel keeps Gemini on Gemini (reserve first), otherwise behaves like auto", () => {
  const m = modelOpt("gemini-4-neon");
  assert.equal(route({ ...base, setting: "sameModel", reserveReady: true, model: m, wish: "gemini-4-neon", groups: usage(0, 0.5) }).kind, "reserve");
  const r = route({ ...base, setting: "sameModel", reserveReady: false, model: m, wish: "gemini-4-neon", groups: usage(0, 0.5) });
  assert.equal(r.kind === "plan" && r.model, "claude-sonnet-5-5");
  assert.equal(fallbackSetting("sameModel"), "sameModel");
  assert.equal(fallbackSetting("off"), "off");
  assert.equal(fallbackSetting(undefined), "auto");
  assert.equal(fallbackSetting("nonsense"), "auto");
});

test("QuotaLocks: a group counts as empty for ~5 minutes after an error, until usage itself reports it empty", () => {
  const locks = new QuotaLocks();
  const t = 1_000_000;
  locks.lock("Gemini Models", t);
  assert.deepEqual([...locks.active(usage(0.5, 0.5), t + 60_000)], ["Gemini Models"]); // usage hinkt hinterher
  assert.deepEqual([...locks.active(usage(0.5, 0.5), t + QUOTA_LOCK_MS + 1)], []); // abgelaufen
  locks.lock("Gemini Models", t);
  assert.deepEqual([...locks.active(usage(0, 0.5), t + 1_000)], []); // usage meldet selbst leer → Sperre überflüssig
  assert.deepEqual([...locks.active(usage(0.5, 0.5), t + 2_000)], []); // und kommt nicht zurück
});

test("resetTime: with several empty windows the group is free only after the LATEST reset", () => {
  const g: UsageGroup = {
    name: "Gemini Models",
    buckets: [
      { id: "5h", name: "5h", window: "5h", remainingFraction: 0, resetTime: "2026-12-15T14:00:00Z" },
      { id: "w", name: "w", window: "weekly", remainingFraction: 0, resetTime: "2026-12-19T08:00:00Z" },
      { id: "d", name: "d", window: "daily", remainingFraction: 0.4, resetTime: "2026-12-16T00:00:00Z" }, // nicht leer
      { id: "x", name: "x", window: "5h", remainingFraction: 0, resetTime: "2027-01-01T00:00:00Z", disabled: true },
    ],
  };
  assert.equal(resetTime(g), "2026-12-19T08:00:00Z");
  // gemischte Formate: zeitlich vergleichen, nicht als Text
  const h: UsageGroup = { name: "h", buckets: [
    { id: "a", name: "a", window: "5h", remainingFraction: 0, resetTime: "2026-12-15T23:00:00+00:00" },
    { id: "b", name: "b", window: "weekly", remainingFraction: 0, resetTime: "2026-12-16T01:00:00+02:00" },
  ] };
  assert.equal(resetTime(h), "2026-12-15T23:00:00+00:00");
  assert.equal(resetTime({ name: "none", buckets: [{ id: "a", name: "a", window: "5h", remainingFraction: 0.2, resetTime: "2026-12-15T23:00:00Z" }] }), undefined);
});

test("TurnActivity: error-only text vs. real work", () => {
  const a = new TurnActivity();
  a.observe({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\n⚠ agent executor error: Error 429 RESOURCE_EXHAUSTED" } });
  assert.ok(a.errorText?.includes("429"));
  assert.equal(a.started, false);
  a.reset();
  a.observe({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Working on it" } });
  assert.equal(a.errorText, undefined);
  assert.equal(a.started, true);
  a.reset();
  a.observe({ sessionUpdate: "tool_call" });
  assert.equal(a.started, true);
});

test("TurnActivity: agy's quota notice (\"⚠ Individual quota reached\") counts as quota error", () => {
  const notice = "\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 78h6m38s.\n";
  const a = new TurnActivity();
  // allein: Fehler, nichts gearbeitet → dieselbe Nachricht darf auf einem anderen Modell neu gesendet werden
  a.observe({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: notice } });
  assert.match(String(a.errorText), /^Individual quota reached/);
  assert.ok(isQuotaError(a.errorText));
  assert.equal(a.started, false);
  // nach geleisteter Arbeit angehängt: Fehler, aber schon begonnen → fortsetzen statt wiederholen
  a.reset();
  a.observe({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "I looked at cart.ts and started the fix." } });
  a.observe({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: notice } });
  assert.match(String(a.errorText), /Individual quota reached/);
  assert.equal(a.started, true);
  // Claude/GPT-Gruppe: agy nennt es „usage limit“
  a.reset();
  a.observe({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\n⚠ 5-hour third-party usage limit reached. Switch to Gemini models or wait for your limit to reset. Resets in 4h42m48s.\n" } });
  assert.match(String(a.errorText), /^5-hour third-party usage limit reached/);
  assert.ok(isQuotaError(a.errorText));
  assert.equal(a.started, false);
  // eine Antwort, die nur über Kontingente spricht, ist kein Fehler
  for (const text of ["⚠ Note: check your quota settings before deploying.", "The API returned 429 earlier.\nAll good now.", "⚠ Individual quota reached.\nBut here is the rest of my answer."]) {
    a.reset();
    a.observe({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
    assert.equal(a.errorText, undefined, text);
    assert.equal(a.started, true, text);
  }
});

test("fallbackPreview: what the sidebar shows matches route()", () => {
  // nichts leer → keine Zeile
  assert.deepEqual(fallbackPreview({ groups: usage(0.5, 0.5), ...base }), []);
  // Gemini leer, auto → erstes Modell der anderen Gruppe (Reihenfolge wie bei agy)
  assert.deepEqual(fallbackPreview({ groups: usage(0, 0.5), ...base }), [{ group: "Gemini Models", to: { kind: "model", name: "Claude Sonnet 5.5" } }]);
  // bevorzugtes Modell gewinnt
  assert.deepEqual(fallbackPreview({ groups: usage(0, 0.5), ...base, preferred: "Claude Opus 5.5" })[0].to, { kind: "model", name: "Claude Opus 5.5" });
  // sameModel + Reserve bereit → Reserve; ohne Reserve → anderes Modell
  assert.deepEqual(fallbackPreview({ groups: usage(0, 0.5), setting: "sameModel", reserveReady: true })[0].to, { kind: "reserve" });
  assert.deepEqual(fallbackPreview({ groups: usage(0, 0.5), setting: "sameModel", reserveReady: false })[0].to, { kind: "model", name: "Claude Sonnet 5.5" });
  // aus → nichts; alles leer → Reserve oder nichts
  assert.deepEqual(fallbackPreview({ groups: usage(0, 0.5), setting: "off", reserveReady: true })[0].to, { kind: "none" });
  assert.deepEqual(fallbackPreview({ groups: usage(0, 0), ...base, reserveReady: true }).map((p) => p.to.kind), ["reserve", "reserve"]);
  assert.deepEqual(fallbackPreview({ groups: usage(0, 0), ...base }).map((p) => p.to.kind), ["none", "none"]);
  assert.deepEqual(groupModelNames(usage(1, 1)[1]), ["Claude Sonnet 5.5", "Claude Opus 5.5"]);
});

// ---------- Abläufe gegen das simulierte agy ----------

interface Harness {
  conn: AcpConnection;
  target: FallbackTarget;
  sessionId: string;
  fallback: QuotaFallback;
  hints: FallbackHint[];
  setUsage(g: UsageGroup[] | undefined): void;
  setControl(c: Record<string, unknown>): void;
  events(): Array<Record<string, any>>;
  prompts(): Array<Record<string, any>>;
  send(text: string, cancelled?: () => boolean): Promise<Attempt<any>>;
  /** Wird bei jedem freshUsage() aufgerufen (z. B. um währenddessen abzubrechen). */
  onFresh?: () => void;
  freshCalls: number;
}

async function harness(opts: { setting?: FallbackSetting; preferred?: string; usage?: UsageGroup[]; control?: Record<string, unknown> } = {}): Promise<Harness> {
  const dir = mkTmp("lv-fallback-");
  const control = path.join(dir, "control.json");
  const log = path.join(dir, "log.jsonl");
  fs.writeFileSync(control, JSON.stringify(opts.control ?? {}));
  const env = { FAKE_AGY_STORE: path.join(dir, "store"), FAKE_AGY_CONTROL: control, FAKE_AGY_LOG: log };
  Object.assign(process.env, env); // der Kindprozess erbt process.env
  const conn = new AcpConnection(process.execPath, dir, async () => null, () => {}, { prefixArgs: [FAKE_AGY], env: { HOME: dir, USERPROFILE: dir } });
  conns.push(conn);
  await conn.start("test");
  const res = await conn.request<any>("session/new", { cwd: dir, mcpServers: [] });
  let groups = opts.usage;
  const h: Harness = {
    conn,
    sessionId: res.sessionId,
    target: { configOptions: res.configOptions },
    hints: [],
    freshCalls: 0,
    setUsage: (g) => { groups = g; },
    setControl: (c) => fs.writeFileSync(control, JSON.stringify(c)),
    events: () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []),
    prompts: () => h.events().filter((e) => e.ev === "prompt"),
    fallback: undefined as unknown as QuotaFallback,
    send: async (text, cancelled = () => false) => {
      const activity = new TurnActivity();
      const onNote = (method: string, params: any) => { if (method === "session/update" && params.sessionId === h.sessionId) activity.observe(params.update); };
      conn.on("notification", onNote);
      try {
        return await h.fallback.run(h.target, async (continuation) => {
          activity.reset();
          try {
            const result = await conn.request<any>("session/prompt", { sessionId: h.sessionId, prompt: [{ type: "text", text: continuation ? CONTINUE_PROMPT : text }] });
            return { result, errorText: activity.errorText, started: activity.started };
          } catch (error) {
            return { error, started: activity.started };
          }
        }, cancelled);
      } finally {
        conn.off("notification", onNote);
      }
    },
  };
  h.fallback = new QuotaFallback({
    usage: () => groups,
    freshUsage: async () => { h.freshCalls++; h.onFresh?.(); return groups; },
    settings: () => ({ mode: opts.setting ?? "auto", preferred: opts.preferred }),
    setOption: async (_t, configId, value) => {
      const r = await conn.request<any>("session/set_config_option", { sessionId: h.sessionId, configId, value });
      h.target.configOptions = r.configOptions;
      return r.configOptions;
    },
    hint: (_t, hint) => h.hints.push(hint),
    log: () => {},
  });
  h.fallback.remember(h.target, h.target.configOptions);
  return h;
}

const current = (h: Harness, id = "model") => h.target.configOptions.find((o) => o.id === id)?.currentValue;

test("flow: quota available → no switch, prompt goes out once on the wished model", async () => {
  const h = await harness({ usage: usage(0.6, 0.6) });
  const a = await h.send("hello");
  assert.equal(a.error, undefined);
  assert.equal(h.prompts().length, 1);
  assert.equal(h.prompts()[0].model, "gemini-4-neon");
  assert.equal(h.events().filter((e) => e.ev === "set").length, 0);
  assert.deepEqual(h.hints, []);
  assert.equal(h.fallback.canFallback(h.target), true);
});

test("flow: switch within the plan and back again, thinking level of the wish restored", async () => {
  const h = await harness({ usage: usage(0.6, 0.6) });
  // Wunsch: Gemini mit Denkstufe high
  await h.conn.request<any>("session/set_config_option", { sessionId: h.sessionId, configId: "thought_level", value: "high" })
    .then((r) => { h.target.configOptions = r.configOptions; });
  h.fallback.userChose(h.target, "thought_level", "high", h.target.configOptions);
  // Gemini leer (usage weiß es schon) → vor dem Senden auf Claude
  h.setUsage(usage(0, 0.6));
  h.setControl({ empty: ["gemini"] });
  const a = await h.send("first");
  assert.equal(a.error, undefined);
  assert.equal(h.prompts().length, 1, "kein vergeblicher Versuch auf Gemini");
  assert.equal(h.prompts()[0].model, "claude-sonnet-5-5");
  assert.deepEqual(h.hints, [{ kind: "switch", group: "Gemini Models", to: "Claude Sonnet 5.5" }]);
  // Nächste Nachricht, Gemini immer noch leer: bleibt auf Claude, kein neuer Hinweis
  await h.send("second");
  assert.equal(h.prompts()[1].model, "claude-sonnet-5-5");
  assert.equal(h.hints.length, 1);
  // Kontingent zurück → wieder Gemini, samt Denkstufe
  h.setUsage(usage(0.4, 0.6));
  h.setControl({});
  await h.send("third");
  const p = h.prompts()[2];
  assert.equal(p.model, "gemini-4-neon");
  assert.equal(p.thought, "high");
  assert.deepEqual(h.hints[1], { kind: "back", to: "Gemini 4 Neon" });
  assert.equal(current(h), "gemini-4-neon");
});

test("flow: quota error although usage still shows quota (lag) → reload, switch, group locked", async () => {
  const h = await harness({ usage: usage(0.6, 0.6), control: { empty: ["gemini"] } });
  const a = await h.send("task");
  assert.equal(a.error, undefined);
  assert.equal(h.freshCalls, 1, "Kontingent nach dem Fehler neu geladen");
  assert.deepEqual(h.prompts().map((p) => [p.model, p.text]), [["gemini-4-neon", "task"], ["claude-sonnet-5-5", "task"]]);
  assert.deepEqual([...h.fallback.locks.active(usage(0.6, 0.6))], ["Gemini Models"]);
  // Nächste Nachricht: Sperre greift → direkt Claude, kein Fehlversuch
  await h.send("next");
  assert.equal(h.prompts()[2].model, "claude-sonnet-5-5");
  assert.equal(h.prompts().length, 3);
});

test("flow: error in the middle of an answer → do NOT repeat the prompt, tell agy to continue", async () => {
  const h = await harness({ usage: usage(0.6, 0.6), control: { empty: ["gemini"], workBeforeError: true } });
  const a = await h.send("refactor the module");
  assert.equal(a.error, undefined);
  const texts = h.prompts().map((p) => p.text);
  assert.equal(texts.length, 2);
  assert.equal(texts[0], "refactor the module");
  assert.equal(texts[1], CONTINUE_PROMPT);
  assert.match(CONTINUE_PROMPT, /check the current state of the files/i);
  assert.match(CONTINUE_PROMPT, /do not repeat/i);
});

test("flow: quota error sent as answer text (agy executor error) is recognised as well", async () => {
  const h = await harness({ usage: usage(0.6, 0.6), control: { empty: ["gemini"], errorStyle: "text" } });
  const a = await h.send("hi");
  assert.equal(a.errorText, undefined);
  assert.deepEqual(h.prompts().map((p) => [p.model, p.text]), [["gemini-4-neon", "hi"], ["claude-sonnet-5-5", "hi"]]);
});

test("flow: agy's quota notice as answer text (agy 1.5.x over ACP) → switch and resend the same message", async () => {
  const h = await harness({ usage: usage(0.6, 0.6), control: { empty: ["gemini"], errorStyle: "notice" } });
  const a = await h.send("hi");
  assert.equal(a.errorText, undefined);
  assert.deepEqual(h.prompts().map((p) => [p.model, p.text]), [["gemini-4-neon", "hi"], ["claude-sonnet-5-5", "hi"]]);
  assert.equal(h.hints[0]?.kind, "switch");
});

test("flow: quota notice after work already done → continue on the other model instead of repeating", async () => {
  const h = await harness({ usage: usage(0.6, 0.6), control: { empty: ["gemini"], errorStyle: "notice", workBeforeError: true } });
  await h.send("refactor the module");
  assert.deepEqual(h.prompts().map((p) => [p.model, p.text]), [["gemini-4-neon", "refactor the module"], ["claude-sonnet-5-5", CONTINUE_PROMPT]]);
});

test("flow: all pots empty → each pot tried at most once, then the ORIGINAL error, no endless loop", async () => {
  const h = await harness({ usage: usage(0.6, 0.6), control: { empty: ["gemini", "claude"] } });
  const a = await h.send("hi");
  assert.match(String((a.error as Error).message), /RESOURCE_EXHAUSTED/);
  const models = h.prompts().map((p) => p.model);
  assert.deepEqual(models, ["gemini-4-neon", "claude-sonnet-5-5"]);
  assert.equal(h.hints.length, 1);
  // Jetzt meldet auch usage alles leer → die Webview muss die Limit-Karte zeigen
  h.setUsage(usage(0, 0));
  assert.equal(h.fallback.canFallback(h.target), false);
});

test("flow: cancelling while switching → no further prompt goes out", async () => {
  const h = await harness({ usage: usage(0.6, 0.6), control: { empty: ["gemini"] } });
  let cancelled = false;
  h.onFresh = () => { cancelled = true; }; // Nutzer drückt Stopp, während Levity das Kontingent neu lädt
  const a = await h.send("hi", () => cancelled);
  assert.equal(h.prompts().length, 1);
  assert.ok(a.error, "der ursprüngliche Fehler bleibt");
  // Abbruch zwischen Wechsel und erneutem Senden
  const h2 = await harness({ usage: usage(0, 0.6) });
  let c2 = false;
  const realSet = (h2.fallback as any).deps.setOption;
  (h2.fallback as any).deps.setOption = async (...args: unknown[]) => { const r = await realSet(...args); c2 = true; return r; };
  const b = await h2.send("hi", () => c2);
  assert.equal(b.skipped, true);
  assert.equal(h2.prompts().length, 0);
});

test("flow: the user's own model choice becomes the new wish (no automatic return to the old one)", async () => {
  const h = await harness({ usage: usage(0, 0.6) });
  await h.send("a"); // → Claude Sonnet (Ausweichen)
  assert.equal(current(h), "claude-sonnet-5-5");
  // Nutzer wählt selbst Opus
  const r = await h.conn.request<any>("session/set_config_option", { sessionId: h.sessionId, configId: "model", value: "claude-opus-5-5" });
  h.target.configOptions = r.configOptions;
  h.fallback.userChose(h.target, "model", "claude-opus-5-5", h.target.configOptions);
  h.setUsage(usage(0.5, 0.6)); // Gemini wieder frei – aber der Wunsch ist jetzt Opus
  await h.send("b");
  assert.equal(h.prompts().at(-1)!.model, "claude-opus-5-5");
  assert.equal(h.fallback.wish(h.target)?.model, "claude-opus-5-5");
});

test("flow: setting off → no switching, the quota error comes back unchanged", async () => {
  const h = await harness({ setting: "off", usage: usage(0, 0.6), control: { empty: ["gemini"] } });
  const a = await h.send("hi");
  assert.match(String((a.error as Error).message), /RESOURCE_EXHAUSTED/);
  assert.equal(h.prompts().length, 1);
  assert.equal(h.prompts()[0].model, "gemini-4-neon");
  assert.equal(h.fallback.canFallback(h.target), false);
  assert.deepEqual(h.hints, []);
});

test("flow: the mode is untouched by switching models", async () => {
  const h = await harness({ usage: usage(0.6, 0.6) });
  const r = await h.conn.request<any>("session/set_config_option", { sessionId: h.sessionId, configId: "mode", value: "accept-edits" });
  h.target.configOptions = r.configOptions;
  h.setUsage(usage(0, 0.6));
  await h.send("x");
  assert.equal(h.prompts()[0].mode, "accept-edits");
  assert.equal(h.events().filter((e) => e.ev === "set" && e.configId === "mode").length, 1);
});
