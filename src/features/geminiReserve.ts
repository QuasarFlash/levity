// Gemini-Reserve (Stufe 2): Ist das ganze Abo leer, läuft ein Chat in einem zweiten, unveränderten
// `agy acp`-Prozess weiter, der sich mit dem eigenen Gemini-API-Schlüssel des Nutzers anmeldet.
//
// Gemessen (docs/acp-capabilities.md, 2026-12-15):
//  - `authenticate gemini-api-key` gilt für ALLE agy-Prozesse desselben HOME → die Reserve bekommt ein
//    eigenes HOME (globalStorage der Erweiterung). Der normale Prozess und `agy usage` sehen den Schlüssel nie.
//  - Hinweg: Abo `session/close` → Dateien der Sitzung kopieren → Reserve `session/resume` (Ersatz `session/load`)
//    → Modus (zuerst, wird geprüft) → Modell → Denkstufe.
//  - Rückweg: Der Abo-Prozess hält die Sitzungsdateien offen; zurückkopieren geht nur, wenn er die Sitzung in
//    diesem Prozess nie geöffnet hat (z. B. Verzweigung in der Reserve). Sonst lädt er seinen eigenen Stand und
//    bekommt eine Übergabe-Notiz (siehe ReserveJournal).
//  - Die Reserve hält ihre Kopie ebenfalls offen: Wird eine Sitzung erneut hineinkopiert, startet die Reserve neu.
// Ohne vscode-Abhängigkeit; manager.ts verdrahtet.
import fs from "node:fs";
import path from "node:path";
import { AcpConnection, type AcpInitResult, type ClientRequestHandler } from "../agy/acpConnection";
import { BrainReader } from "../agents/brain";
import type { ConfigOption } from "../shared/protocol";
import { closestLevel, pickReserveModel, redactSecret } from "../shared/reserve";
import { isValidSessionId } from "../util/security";

/** Nach einem Fehler der Reserve so lange pausieren. */
export const RESERVE_PAUSE_MS = 10 * 60_000;

export type ReservePause = "error" | "key" | "credit";
/** Leeres Prepaid-Guthaben: Pause, bis der Nutzer neues Guthaben einträgt (oder nach einer Woche). */
export const RESERVE_CREDIT_PAUSE_MS = 7 * 24 * 60 * 60_000;

export class ReserveAbort extends Error {
  constructor(message: string, readonly reason: "mode" | "busy" | "key" | "open" | "start") { super(message); }
}

export interface ReserveDeps {
  /** agy-Programm; bei Tests `process.execPath` mit dem Skript in prefixArgs. */
  agy(): { path: string; prefixArgs?: string[] } | undefined;
  /** Echtes HOME (dort liegen die Sitzungen des Abo-Prozesses). */
  realHome: string;
  /** Eigenes HOME der Reserve. */
  reserveHome: string;
  /** Arbeitsordner des Prozesses (wie beim Abo-Prozess der Workspace); sonst das Reserve-HOME. */
  cwd?(): string | undefined;
  key(): Promise<string | undefined>;
  clientVersion: string;
  onClientRequest: ClientRequestHandler;
  onNotification(method: string, params: unknown): void;
  /** Der Reserve-Prozess ist beendet (nur dessen Chats abschließen). */
  onExit(): void;
  log(line: string): void;
  /** Nur für Tests: weitere Umgebungsvariablen. */
  extraEnv?: Record<string, string>;
}

const agyDir = (home: string) => path.join(home, ".gemini", "antigravity-cli");
const optById = (opts: ConfigOption[] | undefined, id: string) => (opts ?? []).find((o) => o.id === id || o.category === id);
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * Kopiert die Dateien EINER Sitzung (conversations/<id>.db*, implicit/<id>.pb, brain/<id>/) zwischen zwei HOME-Ordnern.
 * Übernimmt dabei die Änderungszeit der Quelle, kopiert kein flüchtiges `.db-shm` (SQLite baut es beim Öffnen aus `.db-wal`
 * sauber neu) und entfernt im Ziel verwaiste SQLite-Begleitdateien (.db-wal/.db-shm), damit kein altes WAL angewendet wird.
 */
export function copySessionFiles(id: string, fromHome: string, toHome: string): string[] {
  if (!isValidSessionId(id)) throw new Error(`invalid session id`);
  const from = agyDir(fromHome), to = agyDir(toHome);
  const copied: string[] = [];
  for (const sub of ["conversations", "implicit"]) {
    const dir = path.join(from, sub);
    if (!fs.existsSync(dir)) continue;
    const files = fs.readdirSync(dir).filter((f) => {
      if (f !== id && !f.startsWith(`${id}.`)) return false;
      // .db-shm ist ein flüchtiger mmap-Index (unter Windows oft gesperrt); SQLite erzeugt ihn beim Öffnen neu
      if (sub === "conversations" && f === `${id}.db-shm`) return false;
      return true;
    });
    if (!files.length) continue;
    const targetDir = path.join(to, sub);
    fs.mkdirSync(targetDir, { recursive: true });
    for (const f of files) {
      const src = path.join(dir, f);
      const dst = path.join(targetDir, f);
      fs.copyFileSync(src, dst);
      try {
        const st = fs.statSync(src);
        fs.utimesSync(dst, st.atime, st.mtime);
      } catch { /* egal */ }
      copied.push(`${sub}/${f}`);
    }
    if (sub === "conversations") {
      const keep = new Set(files);
      for (const stale of [`${id}.db-wal`, `${id}.db-shm`]) {
        if (keep.has(stale)) continue;
        const p = path.join(targetDir, stale);
        if (fs.existsSync(p)) fs.rmSync(p, { force: true });
      }
    }
  }
  const brain = path.join(from, "brain", id);
  if (fs.existsSync(brain)) {
    fs.cpSync(brain, path.join(to, "brain", id), { recursive: true, force: true });
    copied.push(`brain/${id}/`);
  }
  return copied;
}

/** Neueste Schreibzeit (ms) der Sitzungs-DB (.db / .db-wal, ohne .db-shm, das SQLite schon beim Lesen anfasst). */
export function conversationMtimeMs(id: string, home: string): number {
  if (!isValidSessionId(id)) return 0;
  const dir = path.join(agyDir(home), "conversations");
  let max = 0;
  for (const name of [`${id}.db`, `${id}.db-wal`]) {
    try {
      const st = fs.statSync(path.join(dir, name));
      if (st.mtimeMs > max) max = st.mtimeMs;
    } catch { /* nicht vorhanden */ }
  }
  return max;
}

/** true, wenn die Reserve eine neuere Sitzungs-DB besitzt als das echte HOME (oder sie im echten HOME fehlt). */
export function isReserveSessionNewer(id: string, reserveHome: string, realHome: string): boolean {
  const resMtime = conversationMtimeMs(id, reserveHome);
  if (!resMtime) return false;
  const realMtime = conversationMtimeMs(id, realHome);
  return realMtime === 0 || resMtime > realMtime + 50;
}

/** Kopiert Sitzungsdateien mit kurzen Wiederholungen (Windows gibt SQLite-Handles nach Prozessende leicht verzögert frei). */
export async function copySessionFilesWithRetry(
  id: string,
  fromHome: string,
  toHome: string,
  attempts = 4,
  delayMs = 150,
): Promise<string[]> {
  let lastErr: unknown;
  for (let i = 0; i < Math.max(1, attempts); i++) {
    try {
      return copySessionFiles(id, fromHome, toHome);
    } catch (e) {
      lastErr = e;
      if (i + 1 < attempts) await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  throw lastErr;
}

// ---------- Mehrere VS-Code-Fenster ----------

const WINDOWS_DIR = "levity-windows";
const WINDOW_MAX_AGE_MS = 24 * 60 * 60_000;

/** Merkt sich auf der Platte, welche Sitzungen dieses Fenster gerade in der Reserve offen hat (leer = Datei weg). */
export function claimReserveSessions(reserveHome: string, ids: Iterable<string>, pid = process.pid): void {
  const file = path.join(reserveHome, WINDOWS_DIR, `${pid}.json`);
  const list = [...ids];
  try {
    if (!list.length) { fs.rmSync(file, { force: true }); return; }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(list), "utf8");
  } catch { /* nur ein Schutz, kein Hindernis */ }
}

/** Sitzungen, die ein anderes laufendes VS-Code-Fenster in der Reserve offen hat: deren Dateien nicht anfassen. */
export function sessionsInOtherWindows(reserveHome: string, ownPid = process.pid): Set<string> {
  const out = new Set<string>();
  const dir = path.join(reserveHome, WINDOWS_DIR);
  let files: string[];
  try { files = fs.readdirSync(dir); } catch { return out; }
  for (const f of files) {
    const pid = Number(/^(\d+)\.json$/.exec(f)?.[1]);
    if (!pid || pid === ownPid) continue;
    const full = path.join(dir, f);
    try {
      let alive = Date.now() - fs.statSync(full).mtimeMs < WINDOW_MAX_AGE_MS;
      if (alive) { try { process.kill(pid, 0); } catch (e) { alive = (e as NodeJS.ErrnoException).code === "EPERM"; } }
      if (!alive) { fs.rmSync(full, { force: true }); continue; }
      const ids: unknown = JSON.parse(fs.readFileSync(full, "utf8"));
      if (Array.isArray(ids)) for (const id of ids) if (typeof id === "string") out.add(id);
    } catch { /* gerade geschrieben oder gelöscht */ }
  }
  return out;
}

export interface ReserveSyncResult {
  synced: string[];
  skipped: string[];
  failed: string[];
}

/**
 * Kopiert Reserve-Sitzungen, deren Verlauf neuer ist als im echten HOME (oder dort noch fehlt),
 * vor dem Start des Abo-Prozesses zurück ins echte HOME.
 */
export function syncNewerReserveSessions(
  reserveHome: string,
  realHome: string,
  opts?: { pendingIds?: Iterable<string>; log?: (line: string) => void },
): ReserveSyncResult {
  const result: ReserveSyncResult = { synced: [], skipped: [], failed: [] };
  const ids = new Set<string>();
  for (const id of opts?.pendingIds ?? []) {
    if (isValidSessionId(id)) ids.add(id);
  }
  const convDir = path.join(agyDir(reserveHome), "conversations");
  if (fs.existsSync(convDir)) {
    try {
      for (const f of fs.readdirSync(convDir)) {
        if (!f.endsWith(".db")) continue;
        const id = f.slice(0, -3);
        if (isValidSessionId(id)) ids.add(id);
      }
    } catch (e) {
      opts?.log?.(`[reserve] could not scan reserve conversations: ${errMsg(e)}`);
    }
  }
  const elsewhere = sessionsInOtherWindows(reserveHome);
  for (const id of ids) {
    if (elsewhere.has(id)) {
      opts?.log?.(`[reserve] ${id} is open in another window – not synced now`);
      result.skipped.push(id);
      continue;
    }
    if (!isReserveSessionNewer(id, reserveHome, realHome)) {
      result.skipped.push(id);
      continue;
    }
    try {
      copySessionFiles(id, reserveHome, realHome);
      result.synced.push(id);
    } catch (e) {
      opts?.log?.(`[reserve] startup sync failed for ${id}: ${errMsg(e)}`);
      result.failed.push(id);
    }
  }
  return result;
}

/**
 * Schützt `modelProvider` in der echten settings.json: vor der Anmeldung merken, danach und nach Prozessende
 * bei Abweichung zurücksetzen. Nicht lesbares JSON wird nie angefasst.
 */
export class SettingsGuard {
  private readonly file: string;
  private before?: { exists: boolean; provider?: unknown; parseable: boolean };

  constructor(home: string, private readonly log: (line: string) => void) {
    this.file = path.join(agyDir(home), "settings.json");
  }

  private read(): { exists: boolean; json?: Record<string, unknown>; parseable: boolean } {
    if (!fs.existsSync(this.file)) return { exists: false, parseable: true };
    try {
      const json = JSON.parse(fs.readFileSync(this.file, "utf8"));
      return { exists: true, json: json && typeof json === "object" ? json : {}, parseable: true };
    } catch {
      return { exists: true, parseable: false };
    }
  }

  snapshot(): void {
    const r = this.read();
    this.before = { exists: r.exists, provider: r.json?.modelProvider, parseable: r.parseable };
  }

  /** true = es musste etwas zurückgesetzt werden. */
  check(): boolean {
    const b = this.before;
    if (!b || !b.parseable) return false;
    const now = this.read();
    if (!now.parseable || !now.exists) return false;
    if (now.json!.modelProvider === b.provider) return false;
    const json = { ...now.json! };
    if (b.provider === undefined) delete json.modelProvider; else json.modelProvider = b.provider;
    try {
      if (!b.exists && Object.keys(json).length === 0) fs.rmSync(this.file, { force: true });
      else fs.writeFileSync(this.file, JSON.stringify(json, null, 2) + "\n", "utf8");
      this.log("[reserve] restored modelProvider in settings.json");
      return true;
    } catch (e) {
      this.log(`[reserve] could not restore settings.json: ${errMsg(e)}`);
      return false;
    }
  }
}

export interface EnterRequest {
  sessionId: string;
  cwd: string;
  /** Modus des Chats im Abo; muss in der Reserve gesetzt und bestätigt werden, sonst Abbruch. */
  mode?: string;
  wishModel?: string;
  wishThought?: string;
  preferred?: string;
  /** Abo-Prozess (dort wird die Sitzung geschlossen bzw. bei Abbruch wieder geöffnet). */
  main: AcpConnection;
}

export interface LeaveRequest {
  sessionId: string;
  cwd: string;
  mode?: string;
  main: AcpConnection;
  /** Hat der Abo-Prozess diese Sitzung seit seinem Start geöffnet? Dann darf nichts zurückkopiert werden. */
  mainKnows: boolean;
}

export class GeminiReserve {
  private conn?: AcpConnection;
  private starting?: Promise<AcpConnection>;
  private key?: string;
  /** Im aktuellen Reserve-Prozess geöffnete Sitzungen. */
  private open = new Set<string>();
  /** Im aktuellen Reserve-Prozess schon einmal geöffnet (Dateien gesperrt → für erneutes Hineinkopieren neu starten). */
  private touched = new Set<string>();
  private busy = new Set<string>();
  private pausedUntil = 0;
  private pauseReason?: ReservePause;
  private guard: SettingsGuard;
  /** Fähigkeiten der Reserve (aus der letzten Sitzung gelernt). */
  modes?: string[];
  models?: string[];
  thoughtLevels?: string[];
  defaultModel?: string;

  constructor(private readonly deps: ReserveDeps) {
    this.guard = new SettingsGuard(deps.realHome, (l) => this.log(l));
  }

  get current(): AcpConnection | undefined { return this.conn?.initialized ? this.conn : undefined; }
  get running(): boolean { return !!this.current; }
  get brainRoot(): string { return path.join(agyDir(this.deps.reserveHome), "brain"); }

  redact(text: string): string { return redactSecret(text, this.key); }
  private log(line: string): void { this.deps.log(this.redact(line)); }

  pause(reason: ReservePause, ms = RESERVE_PAUSE_MS, now = Date.now()): void {
    this.pausedUntil = now + ms;
    this.pauseReason = reason;
  }
  resume(): void { this.pausedUntil = 0; this.pauseReason = undefined; }
  paused(now = Date.now()): ReservePause | undefined { return now < this.pausedUntil ? this.pauseReason : undefined; }
  get pausedUntilMs(): number { return this.pausedUntil; }

  hasSession(id: string): boolean { return this.open.has(id); }
  hasTouched(id: string): boolean { return this.touched.has(id); }
  get hasBusy(): boolean { return this.busy.size > 0; }
  setBusy(id: string, busy: boolean): void { if (busy) this.busy.add(id); else this.busy.delete(id); }

  /** Laufen in der Reserve noch Unteragenten dieser Sitzung? Dann nicht freiwillig zurückwechseln. */
  runningSubagents(sessionId: string): boolean {
    try {
      const reader = new BrainReader(this.brainRoot);
      if (!reader.exists(sessionId)) return false;
      return reader.readTree(sessionId).some((n) => n.parentId !== null && n.state === "running");
    } catch {
      return false;
    }
  }

  /** Reserve-Prozess starten (einmalig) und mit dem API-Schlüssel anmelden. */
  connection(): Promise<AcpConnection> {
    if (this.conn?.initialized) return Promise.resolve(this.conn);
    this.starting ??= this.start().finally(() => { this.starting = undefined; });
    return this.starting;
  }

  private prepareHome(): void {
    const dir = agyDir(this.deps.reserveHome);
    fs.mkdirSync(dir, { recursive: true });
    const settings = path.join(dir, "settings.json");
    let json: Record<string, unknown> = {};
    try { json = JSON.parse(fs.readFileSync(settings, "utf8")); } catch { /* neu */ }
    if (json.modelProvider !== "gemini") fs.writeFileSync(settings, JSON.stringify({ ...json, modelProvider: "gemini" }, null, 2) + "\n");
  }

  private async start(): Promise<AcpConnection> {
    const agy = this.deps.agy();
    if (!agy) throw new ReserveAbort("agy was not found", "start");
    const key = await this.deps.key();
    if (!key) throw new ReserveAbort("no Gemini API key set up", "key");
    this.key = key;
    this.prepareHome();
    const home = this.deps.reserveHome;
    const conn = new AcpConnection(agy.path, this.deps.cwd?.() ?? home, this.deps.onClientRequest, (l) => this.log(`[reserve] ${l}`), {
      prefixArgs: agy.prefixArgs,
      env: { ...this.deps.extraEnv, HOME: home, USERPROFILE: home, GEMINI_API_KEY: key },
      afterInit: async (c) => {
        this.guard.snapshot();
        try {
          await c.request("authenticate", { methodId: "gemini-api-key" }, 30_000);
        } finally {
          this.guard.check();
        }
      },
    });
    conn.on("notification", (method: string, params: unknown) => this.deps.onNotification(method, params));
    conn.on("exit", () => {
      this.guard.check();
      if (this.conn !== conn) return;
      this.conn = undefined;
      this.open.clear();
      this.touched.clear();
      this.busy.clear();
      this.claim();
      this.deps.onExit();
    });
    this.conn = conn;
    try {
      await conn.start(this.deps.clientVersion);
    } catch (e) {
      if (this.conn === conn) this.conn = undefined;
      conn.dispose();
      throw e;
    }
    return conn;
  }

  private learn(opts: ConfigOption[] | undefined): void {
    const m = optById(opts, "model");
    if (m) { this.models = m.options.map((o) => o.value); this.defaultModel ??= m.currentValue; }
    const t = optById(opts, "thought_level");
    if (t) this.thoughtLevels = t.options.map((o) => o.value);
    const mode = optById(opts, "mode");
    if (mode) this.modes = mode.options.map((o) => o.value);
  }

  /** Option setzen und prüfen, dass agy sie übernommen hat. */
  private async setChecked(conn: AcpConnection, sessionId: string, opts: ConfigOption[], id: string, value: string): Promise<ConfigOption[]> {
    const opt = optById(opts, id);
    if (!opt) throw new Error(`${id} not available`);
    if (opt.currentValue === value) return opts;
    const r = await conn.request<{ configOptions?: ConfigOption[] }>("session/set_config_option", { sessionId, configId: opt.id, value }, 30_000);
    const next = r?.configOptions ?? opts;
    if (optById(next, id)?.currentValue !== value) throw new Error(`${id} stayed ${optById(next, id)?.currentValue}`);
    return next;
  }

  /** Sitzung im aktuellen Reserve-Prozess öffnen (resume, sonst load) und Modus → Modell → Denkstufe setzen. */
  private async openHere(conn: AcpConnection, r: Omit<EnterRequest, "main">): Promise<ConfigOption[]> {
    const params = { sessionId: r.sessionId, cwd: r.cwd, mcpServers: [] };
    let res: { configOptions?: ConfigOption[] } | undefined;
    const caps = (conn.initialized as AcpInitResult | undefined)?.agentCapabilities?.sessionCapabilities as Record<string, unknown> | undefined;
    if (caps?.resume) {
      try { res = await conn.request("session/resume", params, 120_000); } catch (e) { this.log(`[reserve] session/resume failed, trying session/load: ${errMsg(e)}`); }
    }
    res ??= await conn.request("session/load", params, 120_000);
    this.open.add(r.sessionId);
    this.touched.add(r.sessionId);
    this.claim();
    let opts = res?.configOptions ?? [];
    this.learn(opts);
    // 1. Modus zuerst – Sicherheitsrelevant, muss bestätigt sein
    if (r.mode) {
      try { opts = await this.setChecked(conn, r.sessionId, opts, "mode", r.mode); }
      catch (e) { throw new ReserveAbort(`mode ${r.mode} could not be restored: ${errMsg(e)}`, "mode"); }
    }
    // 2. Modell
    const model = pickReserveModel(this.models ?? [], r.wishModel, r.preferred, this.defaultModel);
    if (model) {
      try { opts = await this.setChecked(conn, r.sessionId, opts, "model", model); }
      catch (e) { this.log(`[reserve] could not set model ${model}: ${errMsg(e)}`); }
    }
    // 3. Denkstufe (nächstliegende vorhandene)
    const level = closestLevel(this.thoughtLevels ?? [], r.wishThought);
    if (level) {
      try { opts = await this.setChecked(conn, r.sessionId, opts, "thought_level", level); }
      catch (e) { this.log(`[reserve] could not set thinking level ${level}: ${errMsg(e)}`); }
    }
    return opts;
  }

  /** Abo → Reserve. Bei einem Fehler ist der Chat danach wieder im Abo-Prozess geöffnet. */
  async enter(r: EnterRequest): Promise<ConfigOption[]> {
    if (!isValidSessionId(r.sessionId)) throw new ReserveAbort("invalid session id", "open");
    if (r.mode && this.modes && !this.modes.includes(r.mode)) throw new ReserveAbort(`mode ${r.mode} is not available in the reserve`, "mode");
    if (sessionsInOtherWindows(this.deps.reserveHome).has(r.sessionId)) throw new ReserveAbort("this chat is open in the reserve of another window", "busy");
    let conn = await this.connection();
    // Alte Kopie im laufenden Prozess gesperrt → Reserve neu starten (nur wenn dort gerade nichts läuft)
    if (this.touched.has(r.sessionId)) {
      if (this.busy.size) throw new ReserveAbort("the reserve is busy with another chat", "busy");
      this.stop();
      conn = await this.connection();
    }
    try { await r.main.request("session/close", { sessionId: r.sessionId }, 15_000); }
    catch (e) { this.log(`[reserve] session/close in main process: ${errMsg(e)}`); }
    try {
      // Nie eine neuere Reserve-Sitzung mit einem veralteten Stand aus dem echten HOME überschreiben
      if (isReserveSessionNewer(r.sessionId, this.deps.reserveHome, this.deps.realHome)) {
        this.log(`[reserve] keeping newer reserve copy of ${r.sessionId}`);
      } else {
        copySessionFiles(r.sessionId, this.deps.realHome, this.deps.reserveHome);
      }
      return await this.openHere(conn, r);
    } catch (e) {
      // Zurück: in der Reserve schließen, im Abo wieder öffnen, Modus dort prüfen
      if (this.open.has(r.sessionId)) {
        this.open.delete(r.sessionId);
        try { await conn.request("session/close", { sessionId: r.sessionId }, 15_000); } catch { /* egal */ }
      }
      await this.reopenMain(r.main, r.sessionId, r.cwd, r.mode).catch((e2) => this.log(`[reserve] reopen in main failed: ${errMsg(e2)}`));
      throw e instanceof ReserveAbort ? e : new ReserveAbort(errMsg(e), "open");
    }
  }

  /** Nach Ende des Reserve-Prozesses: Sitzung vor der nächsten Nachricht neu laden (Dateien liegen schon im Reserve-HOME). */
  async reload(r: Omit<EnterRequest, "main">): Promise<ConfigOption[]> {
    const conn = await this.connection();
    if (this.open.has(r.sessionId)) return [];
    return this.openHere(conn, r);
  }

  /** Reserve → Abo. Liefert die configOptions des Abo-Prozesses. */
  async leave(r: LeaveRequest): Promise<{ configOptions: ConfigOption[]; copiedBack: boolean }> {
    const conn = this.current;
    if (conn && this.open.has(r.sessionId)) {
      try { await conn.request("session/close", { sessionId: r.sessionId }, 15_000); } catch (e) { this.log(`[reserve] session/close: ${errMsg(e)}`); }
    }
    this.open.delete(r.sessionId);
    let copiedBack = false;
    if (!r.mainKnows) {
      // Der Abo-Prozess hat diese Sitzung nicht offen → vollständigen Verlauf zurückkopieren
      try { await copySessionFilesWithRetry(r.sessionId, this.deps.reserveHome, this.deps.realHome); copiedBack = true; }
      catch (e) { this.log(`[reserve] copy back failed: ${errMsg(e)}`); }
    }
    const configOptions = await this.reopenMain(r.main, r.sessionId, r.cwd, r.mode);
    return { configOptions, copiedBack };
  }

  /** Sitzung im Abo-Prozess öffnen und den Modus wiederherstellen (sonst bleibt der vorsichtige Standard). */
  private async reopenMain(main: AcpConnection, sessionId: string, cwd: string, mode: string | undefined): Promise<ConfigOption[]> {
    const res = await main.request<{ configOptions?: ConfigOption[] }>("session/load", { sessionId, cwd, mcpServers: [] }, 120_000);
    let opts = res?.configOptions ?? [];
    if (mode && optById(opts, "mode")?.options.some((o) => o.value === mode)) {
      try { opts = await this.setChecked(main, sessionId, opts, "mode", mode); }
      catch (e) { this.log(`[reserve] mode ${mode} not restored in main process: ${errMsg(e)}`); }
    }
    return opts;
  }

  /** Eine in der Reserve neu entstandene Sitzung (Verzweigung) als geöffnet führen. */
  adopt(sessionId: string): void { this.open.add(sessionId); this.touched.add(sessionId); this.claim(); }

  private claim(): void { claimReserveSessions(this.deps.reserveHome, this.touched); }

  /**
   * Chat-Tab in der Reserve geschlossen: dort schließen; kennt der Abo-Prozess die Sitzung nicht
   * (z. B. Verzweigung in der Reserve), den Verlauf ins echte HOME kopieren, damit sie in der Liste bleibt.
   */
  async release(sessionId: string, copyBack: boolean): Promise<void> {
    const conn = this.current;
    if (conn && this.open.has(sessionId)) {
      try { await conn.request("session/close", { sessionId }, 15_000); } catch { /* egal */ }
    }
    this.open.delete(sessionId);
    if (copyBack) {
      try { copySessionFiles(sessionId, this.deps.reserveHome, this.deps.realHome); }
      catch (e) { this.log(`[reserve] copy back failed: ${errMsg(e)}`); }
    }
  }

  /** Reserve-Prozess beenden (agy-Update, Abmelden der Reserve, Erweiterung beendet). */
  stop(): void {
    const c = this.conn;
    this.conn = undefined;
    this.starting = undefined;
    this.open.clear();
    this.touched.clear();
    this.busy.clear();
    this.claim();
    if (c) { c.dispose(); this.guard.check(); }
  }

  private async stopProcess(timeoutMs: number): Promise<void> {
    const c = this.conn;
    const exited = c?.disposeAndWait(timeoutMs);
    this.stop();
    await exited;
    this.guard.check();
  }

  /** Reserve-Prozess geordnet schließen (session/close + Exit abwarten), damit SQLite flusht und Handles freigibt. */
  async stopAndWait(timeoutMs = 2_000): Promise<void> {
    const c = this.conn;
    if (!c) return;
    const ids = [...this.open];
    if (ids.length && c.initialized) {
      await Promise.allSettled(ids.map((sessionId) => c.request("session/close", { sessionId }, 1_000)));
    }
    await this.stopProcess(timeoutMs);
  }

  /** Reserve entfernen: Prozess beenden und das eigene HOME (Sitzungskopien) löschen. */
  async remove(): Promise<void> {
    // Windows gibt die Dateien erst frei, wenn der Prozess wirklich beendet ist
    await this.stopProcess(3_000);
    this.key = undefined;
    this.modes = this.models = this.thoughtLevels = undefined;
    this.defaultModel = undefined;
    this.resume();
    try { fs.rmSync(this.deps.reserveHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
    catch (e) { this.log(`[reserve] could not delete reserve folder: ${errMsg(e)}`); }
  }
}
