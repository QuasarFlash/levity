// Phase 0 der Gemini-Reserve: prüft am echten `agy acp`, ob ein zweiter Prozess mit eigenem
// Gemini-API-Schlüssel dasselbe Gespräch fortsetzen kann wie der normale Prozess (Google-Login).
// Nur Messung, kein Produktcode. Winzige Prompts ohne Werkzeuge; Testsitzungen werden danach gelöscht.
//
// Aufruf (Schlüssel nur in der eigenen Shell setzen, nie als Argument):
//   PowerShell:  $env:LEVITY_PROBE_KEY = "..."; node scripts/dual-pool-probe.mjs <pfad-zu-agy>
//   bash:        LEVITY_PROBE_KEY=... node scripts/dual-pool-probe.mjs <pfad-zu-agy>
// Optional: PROBE_MODEL=<Basis-ID> (Startmodell im Abo), PROBE_AUTH_METHOD (Google-Anmeldeweg, Standard oauth-personal),
//           PROBE_SKIP_SAME_HOME=1 (Gegenprobe 8 auslassen, z. B. um Punkt 6 unabhängig davon zu prüfen).
//
// Erster Lauf (2026-12-15) zeigte: `authenticate {methodId:"gemini-api-key"}` gilt für ALLE agy-Prozesse
// desselben HOME (auch laufende) – danach „Authentication required“ bis zu einem erneuten
// `authenticate` mit dem Google-Anmeldeweg. Deshalb prüft diese Fassung beide Varianten:
//   - gleiches HOME: nur als Gegenprobe mit falschem Schlüssel (Punkt 8), Login wird sofort wiederhergestellt
//   - isoliertes HOME: Reserve-Prozess mit eigenem, leerem HOME (ohne Google-Anmeldedaten); das Gespräch
//     wird über agy's Sitzungsdateien hinein- und wieder zurückkopiert (Punkte 2–5, 7)
//
// Sicherheit:
//  - Der Schlüssel landet nur in der Umgebung des Reserve-Prozesses. Abo-Prozess, Neustart-Prozess
//    und `agy conversations clean` bekommen ihn nie (auch LEVITY_PROBE_KEY wird entfernt).
//  - Alles, was ausgegeben oder protokolliert wird, läuft durch redact().
//  - settings.json im echten HOME wird laufend verglichen und bei Abweichung zurückgesetzt.
//  - Google-Anmeldedateien werden nie gelesen oder kopiert; kopiert werden nur conversations/<id>.db*,
//    implicit/<id>.pb und brain/<id>/ der Testsitzung.
import { spawn, execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const agyPath = process.argv[2];
const KEY = (process.env.LEVITY_PROBE_KEY ?? "").trim();
if (!agyPath || !KEY) {
  console.error("Aufruf: LEVITY_PROBE_KEY=<schlüssel> node scripts/dual-pool-probe.mjs <pfad-zu-agy>");
  process.exit(2);
}
// Ein .mjs/.js-Pfad (Test-Attrappe) wird über Node gestartet
const [agyCmd, agyPre] = /\.m?js$/i.test(agyPath) ? [process.execPath, [agyPath]] : [agyPath, []];
// Zufällig und damit ungültig, aber im üblichen Format
const FAKE_KEY = "AIzaSy" + randomBytes(32).toString("base64url").slice(0, 33);
const GOOGLE_METHOD = process.env.PROBE_AUTH_METHOD || "oauth-personal";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outDir = path.join(repoRoot, "probe-output");
fs.mkdirSync(outDir, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const logFile = path.join(outDir, `dual-pool-${stamp}.jsonl`);
const log = fs.createWriteStream(logFile, { flags: "w" });
const t0 = Date.now();

// ---------- Schwärzen ----------
let keyLeaks = 0; // wie oft agy selbst den Schlüssel ausgegeben hat
function redact(text, fromAgy = false) {
  let s = String(text ?? "");
  for (const [k, label] of [[KEY, "«API-KEY»"], [FAKE_KEY, "«FAKE-KEY»"]]) {
    if (!k || !s.includes(k)) continue;
    if (fromAgy && k === KEY) keyLeaks += s.split(k).length - 1;
    s = s.split(k).join(label);
  }
  return s;
}
const rec = (who, dir, msg) => log.write(redact(JSON.stringify({ t: Date.now() - t0, who, dir, msg })) + "\n");
const say = (line) => { const s = redact(line); console.log(s); rec("probe", "say", s); };

// ---------- Umgebung ----------
const SECRET_VARS = new Set(["LEVITY_PROBE_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_GENAI_API_KEY"]);
function baseEnv() {
  const env = { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: "true" };
  for (const k of Object.keys(env)) if (SECRET_VARS.has(k.toUpperCase())) delete env[k]; // Windows: Groß/Klein egal
  return env;
}
const homeEnv = (home) => ({ HOME: home, USERPROFILE: home });
const REAL_HOME = os.homedir();
const agyDir = (home) => path.join(home, ".gemini", "antigravity-cli");

// ---------- settings.json (echtes HOME) ----------
const SETTINGS = path.join(agyDir(REAL_HOME), "settings.json");
function readSettings() {
  if (!fs.existsSync(SETTINGS)) return { exists: false };
  const raw = fs.readFileSync(SETTINGS, "utf8");
  try {
    const json = JSON.parse(raw);
    return { exists: true, raw, json, provider: json?.modelProvider };
  } catch {
    return { exists: true, raw, parseError: true };
  }
}
const settingsBefore = readSettings();
const settingsLog = [];
function describeSettings(s) {
  if (!s.exists) return "fehlt";
  if (s.parseError) return "nicht lesbar";
  return `modelProvider=${s.provider === undefined ? "(nicht gesetzt)" : JSON.stringify(s.provider)}`;
}
function restoreSettings(now) {
  if (now.parseError) return "nicht lesbar – nicht angefasst";
  if (settingsBefore.parseError) return "war vorher nicht lesbar – nicht angefasst";
  if (!settingsBefore.exists) { fs.rmSync(SETTINGS, { force: true }); return "Datei entfernt (gab es vorher nicht)"; }
  fs.writeFileSync(SETTINGS, settingsBefore.raw, "utf8");
  return "Originalinhalt zurückgeschrieben";
}
function checkSettings(label) {
  const now = readSettings();
  const keyInFile = !!now.raw?.includes(KEY);
  const changed = now.exists !== settingsBefore.exists || now.provider !== settingsBefore.provider
    || (!!now.parseError !== !!settingsBefore.parseError) || keyInFile;
  const entry = { label, state: describeSettings(now), keyInFile, changed };
  if (changed) {
    entry.restored = restoreSettings(now);
    entry.after = describeSettings(readSettings());
  }
  settingsLog.push(entry);
  rec("probe", "settings", entry);
  return entry;
}

// ---------- Minimaler ACP-Client ----------
const isQuota = (m) => !!m && /RESOURCE_EXHAUSTED|quota|\b429\b|rate limit|weekly limit/i.test(m);
// agy meldet Modellfehler teils als Chattext statt als JSON-RPC-Fehler
const ERROR_TEXT = /agent executor error|^\s*⚠|Error \d{3}\b/i;
const modelOpt = (opts) => (opts ?? []).find((o) => o.id === "model" || o.category === "model");
const optById = (opts, id) => (opts ?? []).find((o) => o.id === id || o.category === id);

let ws; // Arbeitsordner der Testsitzungen

class Agy {
  constructor(name, env) {
    this.name = name;
    this.nextId = 1;
    this.pending = new Map();
    this.buf = "";
    this.text = new Map();      // sessionId → Antworttext seit dem letzten reset
    this.userText = new Map();  // sessionId → Text aus user_message_chunk (Verlauf beim Laden)
    this.updates = new Map();   // sessionId → Anzahl session/update
    this.tools = new Map();     // sessionId → Anzahl tool_call
    this.config = new Map();    // sessionId → letzte configOptions
    this.stderr = "";
    this.exited = false;
    rec(name, "spawn", { keyInEnv: env.GEMINI_API_KEY === KEY ? "echt" : env.GEMINI_API_KEY ? "falsch" : "nein", isolatedHome: env.USERPROFILE !== process.env.USERPROFILE });
    this.child = spawn(agyCmd, [...agyPre, "acp"], { cwd: ws, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    this.child.stdout.setEncoding("utf8");
    this.child.stderr.setEncoding("utf8");
    this.child.stdout.on("data", (d) => this.onData(d));
    this.child.stderr.on("data", (d) => { const s = redact(d, true); this.stderr += s; rec(name, "stderr", s); });
    this.child.stdin.on("error", () => { /* Prozess beendet */ });
    this.exitPromise = new Promise((resolve) => {
      const done = (code) => {
        if (this.exited) return;
        this.exited = true;
        rec(name, "exit", { code });
        for (const cb of this.pending.values()) cb({ error: { message: `agy (${name}) beendet (code ${code})` } });
        this.pending.clear();
        resolve(code);
      };
      this.child.on("exit", done);
      this.child.on("error", (e) => done(`spawn error: ${e.message}`));
    });
  }

  send(msg) {
    rec(this.name, "out", msg);
    if (!this.exited) this.child.stdin.write(JSON.stringify(msg) + "\n");
  }

  request(method, params, timeoutMs = 60_000) {
    if (this.exited) return Promise.resolve({ error: { message: `agy (${this.name}) läuft nicht` } });
    const id = this.nextId++;
    this.send({ jsonrpc: "2.0", id, method, params });
    return new Promise((resolve) => {
      const timer = setTimeout(() => { this.pending.delete(id); resolve({ timeout: true, error: { message: `${method}: Zeitüberschreitung nach ${timeoutMs} ms` } }); }, timeoutMs);
      this.pending.set(id, (m) => { clearTimeout(timer); resolve(m); });
    });
  }

  onData(chunk) {
    this.buf += redact(chunk, true);
    let i;
    while ((i = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, i).trim();
      this.buf = this.buf.slice(i + 1);
      if (!line) continue;
      let m;
      try { m = JSON.parse(line); } catch { rec(this.name, "in-raw", line); continue; }
      rec(this.name, "in", m);
      if (m.id !== undefined && m.method) this.onClientRequest(m);
      else if (m.id !== undefined) { const cb = this.pending.get(m.id); if (cb) { this.pending.delete(m.id); cb(m); } }
      else if (m.method === "session/update") this.onUpdate(m.params);
    }
  }

  // Werkzeuge immer ablehnen: die Probe soll nichts ausführen oder schreiben
  onClientRequest(m) {
    if (m.method === "session/request_permission") {
      const opts = m.params?.options ?? [];
      const deny = opts.find((o) => String(o.kind).startsWith("reject"));
      this.send({ jsonrpc: "2.0", id: m.id, result: deny ? { outcome: { outcome: "selected", optionId: deny.optionId } } : { outcome: { outcome: "cancelled" } } });
    } else {
      this.send({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "not supported by probe" } });
    }
  }

  onUpdate(p) {
    const sid = p?.sessionId;
    const u = p?.update ?? {};
    if (!sid) return;
    this.updates.set(sid, (this.updates.get(sid) ?? 0) + 1);
    const txt = u.content?.type === "text" ? u.content.text ?? "" : "";
    if (u.sessionUpdate === "agent_message_chunk") this.text.set(sid, (this.text.get(sid) ?? "") + txt);
    else if (u.sessionUpdate === "user_message_chunk") this.userText.set(sid, (this.userText.get(sid) ?? "") + txt);
    else if (u.sessionUpdate === "tool_call") this.tools.set(sid, (this.tools.get(sid) ?? 0) + 1);
    else if (u.sessionUpdate === "config_option_update" && Array.isArray(u.configOptions)) this.config.set(sid, u.configOptions);
    else if (u.sessionUpdate === "current_mode_update") {
      const mode = optById(this.config.get(sid), "mode");
      if (mode) mode.currentValue = u.currentModeId ?? u.modeId ?? mode.currentValue;
    }
  }

  reset(sid) { this.text.set(sid, ""); this.userText.set(sid, ""); this.updates.set(sid, 0); this.tools.set(sid, 0); }

  async init() {
    const r = await this.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: "levity-dual-pool-probe", title: "Levity dual-pool probe", version: "0.0.0" },
    });
    return r.result ?? { error: r.error };
  }

  async newSession() {
    const r = await this.request("session/new", { cwd: ws, mcpServers: [] }, 60_000);
    if (r.result?.sessionId) this.config.set(r.result.sessionId, r.result.configOptions ?? []);
    return r;
  }

  async setConfig(sid, configId, value) {
    const r = await this.request("session/set_config_option", { sessionId: sid, configId, value }, 30_000);
    if (Array.isArray(r.result?.configOptions)) this.config.set(sid, r.result.configOptions);
    return r;
  }

  async prompt(sid, text) {
    this.reset(sid);
    const r = await this.request("session/prompt", { sessionId: sid, prompt: [{ type: "text", text }] }, 180_000);
    const answer = (this.text.get(sid) ?? "").trim();
    const textError = !r.error && ERROR_TEXT.test(answer) ? answer : undefined;
    return {
      ok: !r.error && !textError,
      stopReason: r.result?.stopReason,
      usage: r.result?.usage,
      error: r.error?.message ? redact(r.error.message) + (r.error.data ? ` ${redact(JSON.stringify(r.error.data)).slice(0, 300)}` : "") : textError,
      text: answer,
      tools: this.tools.get(sid) ?? 0,
      model: modelOpt(this.config.get(sid))?.currentValue,
    };
  }

  async stop() {
    if (this.exited) return;
    try { this.child.stdin.end(); } catch { /* egal */ }
    try { this.child.kill(); } catch { /* egal */ }
    await Promise.race([this.exitPromise, new Promise((r) => setTimeout(r, 5_000))]);
  }
}

const family = (v) => String(v ?? "").split("-")[0];

/** Prompt im Abo-Prozess; ist das Kontingent leer, einmal je Modellfamilie ausweichen. */
async function aboPrompt(agy, sid, text) {
  const triedFamilies = new Set();
  const attempts = [];
  let r;
  for (let i = 0; i < 4; i++) {
    r = await agy.prompt(sid, text);
    attempts.push({ model: r.model, ok: r.ok, error: r.error?.slice(0, 200) });
    if (r.ok || !isQuota(r.error)) return { ...r, attempts };
    triedFamilies.add(family(r.model));
    const opt = modelOpt(agy.config.get(sid));
    const next = opt?.options?.find((o) => !triedFamilies.has(family(o.value)));
    if (!next) return { ...r, attempts };
    await agy.setConfig(sid, opt.id, next.value);
  }
  return { ...r, attempts };
}

const NO_TOOLS = "Benutze keine Werkzeuge und lies oder schreibe keine Dateien.";
const codeword = () => randomBytes(3).toString("hex").toUpperCase();
const CW1 = `KIWI-${codeword()}`;
const CW2 = `MANGO-${codeword()}`;

// ---------- Sitzungsdateien kopieren ----------
/** Kopiert die Dateien EINER Sitzung (conversations/<id>.db*, implicit/<id>.pb, brain/<id>/) zwischen zwei HOME-Ordnern. */
function copySession(id, fromHome, toHome) {
  const from = agyDir(fromHome), to = agyDir(toHome);
  const copied = [];
  for (const sub of ["conversations", "implicit"]) {
    const dir = path.join(from, sub);
    if (!fs.existsSync(dir)) continue;
    for (const f of fs.readdirSync(dir)) {
      if (!f.startsWith(id)) continue;
      fs.mkdirSync(path.join(to, sub), { recursive: true });
      fs.copyFileSync(path.join(dir, f), path.join(to, sub, f));
      copied.push(`${sub}/${f.replace(id, "<id>")}`);
    }
  }
  const brain = path.join(from, "brain", id);
  if (fs.existsSync(brain)) {
    fs.cpSync(brain, path.join(to, "brain", id), { recursive: true, force: true });
    copied.push("brain/<id>/");
  }
  return copied;
}

// ---------- Ablauf ----------
ws = fs.mkdtempSync(path.join(os.tmpdir(), "levity-dual-pool-"));
const isoHome = fs.mkdtempSync(path.join(os.tmpdir(), "levity-reserve-home-"));
fs.mkdirSync(agyDir(isoHome), { recursive: true });
fs.writeFileSync(path.join(agyDir(isoHome), "settings.json"), JSON.stringify({ modelProvider: "gemini" }, null, 2));
const reserveEnv = (key) => ({ ...baseEnv(), ...homeEnv(isoHome), GEMINI_API_KEY: key });

const results = {};
const info = {};
const createdSessions = new Set(); // im echten HOME
const procs = [];
const mark = (n, status, detail) => { results[n] = { status, detail: redact(detail) }; rec("probe", "result", { n, ...results[n] }); };

async function restoreGoogleLogin(agy, label) {
  const r = await agy.request("authenticate", { methodId: GOOGLE_METHOD }, 30_000);
  const s = await agy.newSession();
  if (s.result?.sessionId) createdSessions.add(s.result.sessionId);
  const ok = !r.error && !!s.result?.sessionId;
  info.loginRestores ??= [];
  info.loginRestores.push(`${label}: ${ok ? "ok" : `FEHLER ${redact(r.error?.message ?? s.error?.message)}`}`);
  return ok;
}

async function cleanup() {
  for (const p of procs) await p.stop();
  checkSettings("Ende (alle Prozesse beendet)");
  for (const id of createdSessions) {
    const res = await new Promise((resolve) => execFile(agyCmd, [...agyPre, "conversations", "clean", "--yes", id], {
      timeout: 30_000, windowsHide: true, env: baseEnv(),
    }, (err, _o, stderr) => resolve(err && !/not found/i.test(String(stderr)) ? redact(String(stderr || err.message)).trim() : "ok")));
    rec("probe", "clean", { id, res });
    info.cleanup ??= [];
    info.cleanup.push(`${id.slice(0, 8)}…: ${res}`);
  }
  for (const dir of [ws, isoHome]) {
    for (let i = 0; i < 5; i++) {
      try { fs.rmSync(dir, { recursive: true, force: true }); break; } catch { await new Promise((r) => setTimeout(r, 1_000)); }
    }
  }
}

/** Sucht den Schlüssel in Dateien unter <root>, die während der Probe geändert wurden. */
function scanForKey(root) {
  const hits = [];
  let scanned = 0;
  const walk = (dir, depth) => {
    if (depth > 7 || scanned > 5000) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { walk(p, depth + 1); continue; }
      let st;
      try { st = fs.statSync(p); } catch { continue; }
      if (st.mtimeMs < t0 - 2_000 || st.size > 8 * 1024 * 1024) continue;
      scanned++;
      try { if (fs.readFileSync(p).includes(KEY)) hits.push(path.relative(root, p)); } catch { /* gesperrt */ }
    }
  };
  walk(root, 0);
  return { scanned, hits };
}

let aborted = false;
async function abort(reason) {
  if (aborted) return;
  aborted = true;
  say(`\nAbbruch: ${reason}`);
  await cleanup().catch(() => undefined);
  process.exit(1);
}
process.on("SIGINT", () => void abort("Strg+C"));
const watchdog = setTimeout(() => void abort("Gesamtzeit von 20 Minuten überschritten"), 20 * 60_000);

const hasApiKeyAuth = (init) => (init.authMethods ?? []).some((m) => m.id === "gemini-api-key");

async function main() {
  say(`agy: ${agyPath}`);
  say(`Protokoll: ${logFile}`);
  say(`settings.json vorher: ${describeSettings(settingsBefore)}`);

  // --- Abo-Prozess ---
  const A = new Agy("abo", baseEnv());
  procs.push(A);
  const initA = await A.init();
  if (initA.error) throw new Error(`initialize im Abo-Prozess: ${initA.error.message}`);
  info.agyVersion = initA.agentInfo?.version;
  info.sessionCaps = Object.keys(initA.agentCapabilities?.sessionCapabilities ?? {});
  const canResume = info.sessionCaps.includes("resume");
  const canClose = info.sessionCaps.includes("close");
  {
    const s = await A.newSession();
    if (!s.result?.sessionId) {
      // Vorheriger Lauf kann die Anmeldung verstellt haben: einmal still wiederherstellen
      if (!(await restoreGoogleLogin(A, "Start"))) throw new Error(`Abo-Prozess nicht angemeldet: ${redact(s.error?.message)}`);
    } else createdSessions.add(s.result.sessionId);
  }

  // --- 8: Gegenprobe – API-Schlüssel-Anmeldung im GLEICHEN HOME ---
  if (process.env.PROBE_SKIP_SAME_HOME) mark(8, "NICHT GEPRÜFT", "ausgelassen (PROBE_SKIP_SAME_HOME)");
  else {
    const W = new Agy("gleiches-home-falsch", { ...baseEnv(), GEMINI_API_KEY: FAKE_KEY });
    procs.push(W);
    await W.init();
    const auth = await W.request("authenticate", { methodId: "gemini-api-key" }, 30_000);
    const s = await A.newSession();
    if (s.result?.sessionId) createdSessions.add(s.result.sessionId);
    await W.stop();
    const broken = !s.result?.sessionId;
    const restored = broken ? await restoreGoogleLogin(A, "nach Gegenprobe") : true;
    mark(8, broken ? "HINWEIS" : "ok",
      `authenticate(gemini-api-key) im gleichen HOME: ${auth.error ? "Fehler " + redact(auth.error.message) : "angenommen"}; `
      + `danach session/new im laufenden Abo-Prozess: ${broken ? `„${redact(s.error?.message)}“ → Anmeldung gilt global` : "ok"}`
      + `${broken ? `; still wiederhergestellt mit ${GOOGLE_METHOD}: ${restored ? "ja" : "NEIN"}` : ""}`);
    checkSettings("nach Gegenprobe gleiches HOME");
    if (!restored) throw new Error("Google-Anmeldung ließ sich nicht wiederherstellen – bitte in Levity neu anmelden");
  }

  // --- 1 + 2: falscher Schlüssel im isolierten HOME ---
  {
    const W = new Agy("iso-falsch", reserveEnv(FAKE_KEY));
    procs.push(W);
    const initW = await W.init();
    mark(1, hasApiKeyAuth(initA) && hasApiKeyAuth(initW) ? "ok" : "FEHLER",
      `authMethods: ${(initA.authMethods ?? []).map((m) => m.id).join(", ") || "(keine)"}`);
    const auth = await W.request("authenticate", { methodId: "gemini-api-key" }, 30_000);
    const authTxt = auth.error ? `Fehler „${redact(auth.error.message).slice(0, 160)}“` : "angenommen";
    const sess = await W.newSession();
    const sid = sess.result?.sessionId;
    if (!sid) {
      mark(2, "ok", `authenticate: ${authTxt}; session/new scheitert: „${redact(sess.error?.message).slice(0, 200)}“`);
    } else {
      const models = (modelOpt(sess.result?.configOptions)?.options ?? []).map((o) => o.value);
      const nonGemini = models.filter((m) => family(m) !== "gemini");
      const r = await W.prompt(sid, `Antworte nur mit dem Wort PONG. ${NO_TOOLS}`);
      const base = `authenticate: ${authTxt}; ${models.length} Modelle (${nonGemini.length ? "AUCH " + nonGemini.slice(0, 3).join(", ") : "nur Gemini"})`;
      if (r.ok && r.text) mark(2, "FEHLER", `${base}; Prompt BEANTWORTET („${r.text.slice(0, 60)}“) → nutzt eine andere Anmeldung`);
      else if (isQuota(r.error)) mark(2, "HINWEIS", `${base}; Kontingentfehler („${r.error.slice(0, 160)}“) – unklar`);
      else mark(2, nonGemini.length ? "HINWEIS" : "ok", `${base}; Prompt scheitert: „${(r.error ?? `leer, ${r.stopReason}`).slice(0, 200)}“`);
    }
    await W.stop();
    const s = await A.newSession();
    if (s.result?.sessionId) createdSessions.add(s.result.sessionId);
    info.aboAfterIsoWrong = s.result?.sessionId ? "ok" : redact(s.error?.message);
    checkSettings("nach falschem Schlüssel im isolierten HOME");
  }

  // --- Reserve (isoliertes HOME, echter Schlüssel) ---
  const R = new Agy("reserve", reserveEnv(KEY));
  procs.push(R);
  const initR = await R.init();
  if (initR.error) throw new Error(`initialize im Reserve-Prozess: ${initR.error.message}`);
  if (!hasApiKeyAuth(initR)) results[1] = { status: "FEHLER", detail: "Reserve-Prozess bietet gemini-api-key nicht an" };
  const authR = await R.request("authenticate", { methodId: "gemini-api-key" }, 30_000);
  info.reserveAuthenticate = authR.error ? `Fehler: ${redact(authR.error.message)}` : JSON.stringify(authR.result ?? {});

  // --- 3: Abo bleibt angemeldet, settings.json unverändert ---
  {
    const s = await A.newSession();
    if (s.result?.sessionId) createdSessions.add(s.result.sessionId);
    const set = checkSettings("Reserve angemeldet");
    const aboOk = !!s.result?.sessionId && info.aboAfterIsoWrong === "ok";
    mark(3, aboOk && !set.changed ? "ok" : "FEHLER",
      `Abo-Prozess nach Anmeldung im isolierten HOME: ${aboOk ? "weiter angemeldet" : `„${redact(s.error?.message ?? info.aboAfterIsoWrong)}“`}; settings.json: ${set.state}${set.changed ? ` (geändert, ${set.restored})` : " (unverändert)"}`);
  }

  // --- 7: Modelle und configOptions der Reserve ---
  {
    const s = await R.newSession();
    if (s.result?.sessionId) {
      const cfg = s.result.configOptions ?? [];
      info.reserve = {
        tier: s.result._meta?.antigravity?.tier?.name ?? null,
        models: (modelOpt(cfg)?.options ?? []).map((o) => o.value),
        modelVariants: (s.result.models?.availableModels ?? []).map((m) => m.modelId),
        currentModel: modelOpt(cfg)?.currentValue,
        thoughtLevels: (optById(cfg, "thought_level")?.options ?? []).map((o) => o.value),
        modes: (optById(cfg, "mode")?.options ?? []).map((o) => o.value),
        configIds: cfg.map((o) => o.id),
      };
      mark(7, "ok", `Modelle: ${info.reserve.models.join(", ")} | Standard: ${info.reserve.currentModel} | Denkstufen: ${info.reserve.thoughtLevels.join("/") || "-"} | Modi: ${info.reserve.modes.join("/") || "-"} | configOptions: ${info.reserve.configIds.join(", ")} | Tarif: ${info.reserve.tier ?? "-"}`);
    } else {
      mark(7, "FEHLER", `session/new in der Reserve scheitert: ${redact(s.error?.message)}`);
    }
  }

  // --- 4: gleiches Gespräch Abo → Reserve ---
  const sA = await A.newSession();
  const sid = sA.result?.sessionId;
  if (!sid) throw new Error(`session/new im Abo-Prozess: ${redact(sA.error?.message)}`);
  createdSessions.add(sid);
  info.aboModes = (optById(sA.result.configOptions, "mode")?.options ?? []).map((o) => o.value);
  info.aboThoughtLevels = (optById(sA.result.configOptions, "thought_level")?.options ?? []).map((o) => o.value);
  info.aboModels = (modelOpt(sA.result.configOptions)?.options ?? []).map((o) => o.value);
  if (process.env.PROBE_MODEL) await A.setConfig(sid, modelOpt(A.config.get(sid))?.id ?? "model", process.env.PROBE_MODEL);
  const wantMode = info.aboModes.includes("accept-edits") ? "accept-edits" : undefined;
  if (wantMode) await A.setConfig(sid, optById(A.config.get(sid), "mode").id, wantMode);

  const p1 = await aboPrompt(A, sid, `Merke dir das Codewort ${CW1}. Antworte nur mit OK. ${NO_TOOLS}`);
  info.aboFirstPrompt = { model: p1.model, attempts: p1.attempts, tools: p1.tools };
  if (!p1.ok) {
    mark(4, "NICHT GEPRÜFT", `Abo-Prozess konnte nicht antworten (${p1.error?.slice(0, 200)})`);
    mark(5, "NICHT GEPRÜFT", "hängt von Punkt 4 ab");
  } else {
    if (canClose) {
      const c = await A.request("session/close", { sessionId: sid }, 15_000);
      info.aboClose = c.error ? `Fehler: ${redact(c.error.message)}` : "ok";
    }
    await new Promise((r) => setTimeout(r, 1_500)); // agy schreibt die Sitzung evtl. verzögert
    try { info.copyIn = copySession(sid, REAL_HOME, isoHome); } catch (e) { info.copyIn = `Fehler: ${e.message}`; }

    let method = canResume ? "session/resume" : "session/load";
    R.reset(sid);
    let open = await R.request(method, { sessionId: sid, cwd: ws, mcpServers: [] }, 120_000);
    if (open.error && method === "session/resume") {
      info.resumeError = redact(open.error.message);
      method = "session/load";
      R.reset(sid);
      open = await R.request(method, { sessionId: sid, cwd: ws, mcpServers: [] }, 120_000);
    }
    info.reserveOpen = {
      method,
      error: open.error ? redact(open.error.message) : undefined,
      replayedUpdates: R.updates.get(sid) ?? 0,
      replayedHasCodeword: (R.userText.get(sid) ?? "").includes(CW1),
    };
    if (open.error) {
      mark(4, "FEHLER", `${method} im Reserve-Prozess scheitert: ${info.reserveOpen.error} (kopiert: ${JSON.stringify(info.copyIn)})`);
      mark(5, "NICHT GEPRÜFT", "hängt von Punkt 4 ab");
    } else {
      const cfg = open.result?.configOptions ?? R.config.get(sid) ?? [];
      R.config.set(sid, cfg);
      info.reserveOpen.modelAfterOpen = modelOpt(cfg)?.currentValue;
      info.reserveOpen.modeAfterOpen = optById(cfg, "mode")?.currentValue;
      info.reserveOpen.thoughtAfterOpen = optById(cfg, "thought_level")?.currentValue;
      const mo = modelOpt(cfg);
      const allowed = info.reserve?.models ?? mo?.options?.map((o) => o.value) ?? [];
      if (mo && !allowed.includes(mo.currentValue)) {
        const pick = allowed.find((v) => /flash/i.test(v)) ?? allowed[0];
        const r = await R.setConfig(sid, mo.id, pick);
        info.reserveOpen.setModel = `${mo.currentValue} → ${pick}: ${r.error ? "Fehler " + redact(r.error.message) : "ok"}`;
      } else if (mo) {
        const pick = allowed.find((v) => /flash/i.test(v));
        if (pick && pick !== mo.currentValue) await R.setConfig(sid, mo.id, pick); // günstig bleiben
      }
      const tl = optById(R.config.get(sid), "thought_level");
      if (tl && tl.currentValue !== "low" && tl.options?.some((o) => o.value === "low")) await R.setConfig(sid, tl.id, "low");
      const modeOpt = optById(R.config.get(sid), "mode");
      if (wantMode && modeOpt && modeOpt.currentValue !== wantMode) {
        const r = await R.setConfig(sid, modeOpt.id, wantMode);
        info.reserveOpen.restoreMode = r.error ? `Fehler: ${redact(r.error.message)}` : `→ ${optById(R.config.get(sid), "mode")?.currentValue}`;
      }

      const p2 = await R.prompt(sid, `Wie lautet das Codewort, das ich dir vorhin genannt habe? Merke dir außerdem das zweite Codewort ${CW2}. Antworte nur mit dem ersten Codewort. ${NO_TOOLS}`);
      info.reservePrompt = { model: p2.model, ok: p2.ok, error: p2.error, tools: p2.tools, answer: p2.text.slice(0, 80), usage: p2.usage };
      checkSettings("Reserve: nach dem Prompt");
      if (p2.ok && p2.text.includes(CW1)) mark(4, "ok", `Dateien kopiert, ${method} in der Reserve, Antwort enthält das Codewort (Modell ${p2.model}); Modus nach dem Öffnen: ${info.reserveOpen.modeAfterOpen ?? "-"} (gesetzt war ${wantMode ?? "-"})`);
      else if (p2.ok) mark(4, "FEHLER", `${method} ok, aber Codewort fehlt in der Antwort: „${p2.text.slice(0, 80)}“`);
      else mark(4, "FEHLER", `Prompt in der Reserve scheitert: ${p2.error?.slice(0, 200)}`);

      // --- 5: zurück ins Abo ---
      if (results[4].status === "ok") {
        if (canClose) await R.request("session/close", { sessionId: sid }, 15_000);
        await new Promise((r) => setTimeout(r, 1_500));
        try { info.copyBack = copySession(sid, isoHome, REAL_HOME); } catch (e) { info.copyBack = `Fehler: ${e.message}`; }
        A.reset(sid);
        const load = await A.request("session/load", { sessionId: sid, cwd: ws, mcpServers: [] }, 120_000);
        if (load.error) {
          mark(5, "FEHLER", `session/load im Abo-Prozess scheitert: ${redact(load.error.message)}`);
        } else {
          if (Array.isArray(load.result?.configOptions)) A.config.set(sid, load.result.configOptions);
          info.aboReload = {
            replayedUpdates: A.updates.get(sid) ?? 0,
            replayHasReserveQuestion: (A.userText.get(sid) ?? "").includes(CW2),
            modelAfterLoad: modelOpt(A.config.get(sid))?.currentValue,
            modeAfterLoad: optById(A.config.get(sid), "mode")?.currentValue,
          };
          if (p1.model && info.aboReload.modelAfterLoad !== p1.model) await A.setConfig(sid, modelOpt(A.config.get(sid))?.id ?? "model", p1.model);
          const p3 = await aboPrompt(A, sid, `Wie lautet das zweite Codewort? Antworte nur damit. ${NO_TOOLS}`);
          info.aboThirdPrompt = { model: p3.model, ok: p3.ok, error: p3.error, answer: p3.text.slice(0, 80) };
          const replay = info.aboReload.replayHasReserveQuestion ? "Verlauf enthält die Reserve-Nachricht" : "Verlauf enthält die Reserve-Nachricht NICHT";
          if (p3.ok && p3.text.includes(CW2)) mark(5, "ok", `zurückkopiert; ${replay}; Antwort nennt das zweite Codewort (Modell ${p3.model})`);
          else if (p3.ok) mark(5, "FEHLER", `${replay}; Antwort ohne zweites Codewort: „${p3.text.slice(0, 80)}“`);
          else mark(5, info.aboReload.replayHasReserveQuestion ? "HINWEIS" : "FEHLER", `${replay}; Prompt im Abo scheitert: ${p3.error?.slice(0, 160)}`);
        }
      } else {
        mark(5, "NICHT GEPRÜFT", "hängt von Punkt 4 ab");
      }
    }
  }

  // --- 6: Google-Login nach Neustart ---
  await A.stop();
  info.isoKeyScan = scanForKey(isoHome);
  await R.stop();
  checkSettings("Abo und Reserve beendet");
  {
    const A2 = new Agy("abo-neu", baseEnv());
    procs.push(A2);
    const init2 = await A2.init();
    if (init2.error) {
      mark(6, "FEHLER", `agy acp startet nicht mehr: ${redact(init2.error.message)} ${A2.stderr.slice(0, 200)}`);
    } else {
      const s = await A2.newSession();
      const sid2 = s.result?.sessionId;
      if (!sid2) {
        mark(6, "FEHLER", `session/new nach Neustart scheitert: ${redact(s.error?.message)}`);
        await restoreGoogleLogin(A2, "Ende");
      } else {
        createdSessions.add(sid2);
        const tier = s.result._meta?.antigravity?.tier?.name;
        const models = (modelOpt(s.result.configOptions)?.options ?? []).map((o) => o.value);
        const p = await aboPrompt(A2, sid2, `Antworte nur mit dem Wort PONG. ${NO_TOOLS}`);
        const base = `Tarif ${tier ?? "-"}, ${models.length} Modelle (${[...new Set(models.map(family))].join("/")})`;
        if (p.ok) mark(6, "ok", `${base}; Prompt beantwortet (Modell ${p.model})`);
        else if (isQuota(p.error)) mark(6, "ok", `${base}; Prompt am Kontingent gescheitert – Anmeldung selbst funktioniert`);
        else mark(6, "FEHLER", `${base}; Prompt scheitert: ${p.error?.slice(0, 200)}`);
      }
    }
    await A2.stop();
  }
}

let fatal;
try {
  await main();
} catch (e) {
  fatal = redact(e?.message ?? String(e));
} finally {
  clearTimeout(watchdog);
  if (!aborted) await cleanup().catch((e) => { fatal ??= `Aufräumen: ${redact(e?.message)}`; });
}
const scan = scanForKey(path.join(REAL_HOME, ".gemini"));

// ---------- Bericht ----------
const LABEL = {
  1: "initialize bietet gemini-api-key an",
  2: "falscher Schlüssel scheitert (isoliertes HOME)",
  3: "Abo bleibt angemeldet, settings.json unverändert",
  4: "Gespräch wandert vom Abo- in den Reserve-Prozess",
  5: "Abo-Prozess sieht nach erneutem Öffnen die Reserve-Nachricht",
  6: "Google-Login funktioniert nach Neustart von agy acp",
  7: "Modelle und configOptions der Reserve",
  8: "Gegenprobe: API-Schlüssel-Anmeldung im gleichen HOME",
};
say("\n=== Ergebnis ===");
for (let n = 1; n <= 8; n++) {
  const r = results[n] ?? { status: "NICHT GEPRÜFT", detail: fatal ? "Abbruch vorher" : "-" };
  say(`${n}. ${r.status.padEnd(13)} ${LABEL[n]}\n   ${r.detail}`);
}
say("\n=== Zusatzbefunde ===");
say(`agy ${info.agyVersion ?? "?"}, sessionCapabilities: ${(info.sessionCaps ?? []).join(", ")}`);
say(`Reserve authenticate: ${info.reserveAuthenticate ?? "-"}`);
if (info.copyIn) say(`ins isolierte HOME kopiert: ${JSON.stringify(info.copyIn)}`);
if (info.reserveOpen) say(`Reserve öffnet Sitzung: ${JSON.stringify(info.reserveOpen)}`);
if (info.resumeError) say(`session/resume-Fehler (dann session/load): ${info.resumeError}`);
if (info.reservePrompt) say(`Reserve-Prompt: ${JSON.stringify(info.reservePrompt)}`);
if (info.copyBack) say(`zurückkopiert: ${JSON.stringify(info.copyBack)}`);
if (info.aboReload) say(`Abo öffnet erneut: ${JSON.stringify(info.aboReload)}`);
if (info.loginRestores) say(`Google-Login wiederhergestellt: ${info.loginRestores.join(" | ")}`);
say(`Modi Abo: ${(info.aboModes ?? []).join("/")} | Reserve: ${(info.reserve?.modes ?? []).join("/")}`);
say(`Denkstufen Abo: ${(info.aboThoughtLevels ?? []).join("/")} | Reserve: ${(info.reserve?.thoughtLevels ?? []).join("/")}`);
say(`settings.json: ${settingsLog.map((s) => `${s.label}: ${s.state}${s.changed ? ` [${s.restored}]` : ""}`).join(" | ")}`);
say(`Schlüssel in agy-Ausgaben (geschwärzt): ${keyLeaks}× | in Dateien unter ~/.gemini: ${scan.hits.length ? scan.hits.join(", ") : "nirgends"} (${scan.scanned} geprüft) | im isolierten HOME: ${info.isoKeyScan?.hits.length ? info.isoKeyScan.hits.join(", ") : "nirgends"} (${info.isoKeyScan?.scanned ?? 0} geprüft)`);
say(`Testsitzungen gelöscht: ${(info.cleanup ?? []).join(", ") || "-"}`);
if (fatal) say(`\nABBRUCH: ${fatal}`);
const critical = [2, 3, 4, 5, 6].filter((n) => results[n]?.status !== "ok");
say(critical.length
  ? `\nReserve mit isoliertem HOME NICHT bestätigt (Punkte ${critical.join(", ")}).`
  : "\nReserve mit isoliertem HOME baubar (Punkte 2–6 ok).");
say(`Protokoll (geschwärzt): ${logFile}`);
rec("probe", "summary", { results, info });
log.end();
