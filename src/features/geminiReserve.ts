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

export type ReservePause = "error" | "key";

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

/** Kopiert die Dateien EINER Sitzung (conversations/<id>.db*, implicit/<id>.pb, brain/<id>/) zwischen zwei HOME-Ordnern. */
export function copySessionFiles(id: string, fromHome: string, toHome: string): string[] {
  if (!isValidSessionId(id)) throw new Error(`invalid session id`);
  const from = agyDir(fromHome), to = agyDir(toHome);
  const copied: string[] = [];
  for (const sub of ["conversations", "implicit"]) {
    const dir = path.join(from, sub);
    if (!fs.existsSync(dir)) continue;
    for (const f of fs.readdirSync(dir)) {
      if (f !== id && !f.startsWith(`${id}.`)) continue;
      fs.mkdirSync(path.join(to, sub), { recursive: true });
      fs.copyFileSync(path.join(dir, f), path.join(to, sub, f));
      copied.push(`${sub}/${f}`);
    }
  }
  const brain = path.join(from, "brain", id);
  if (fs.existsSync(brain)) {
    fs.cpSync(brain, path.join(to, "brain", id), { recursive: true, force: true });
    copied.push(`brain/${id}/`);
  }
  return copied;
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
      copySessionFiles(r.sessionId, this.deps.realHome, this.deps.reserveHome);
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
      // Der Abo-Prozess hat diese Sitzung nie geöffnet → vollständigen Verlauf zurückkopieren
      try { copySessionFiles(r.sessionId, this.deps.reserveHome, this.deps.realHome); copiedBack = true; }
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
  adopt(sessionId: string): void { this.open.add(sessionId); this.touched.add(sessionId); }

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
    if (c) { c.dispose(); this.guard.check(); }
  }

  /** Reserve entfernen: Prozess beenden und das eigene HOME (Sitzungskopien) löschen. */
  async remove(): Promise<void> {
    const c = this.conn;
    // Windows gibt die Dateien erst frei, wenn der Prozess wirklich beendet ist
    const exited = c ? new Promise<void>((r) => { c.once("exit", () => r()); setTimeout(r, 3_000); }) : Promise.resolve();
    this.stop();
    await exited;
    this.key = undefined;
    this.modes = this.models = this.thoughtLevels = undefined;
    this.defaultModel = undefined;
    this.resume();
    try { fs.rmSync(this.deps.reserveHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
    catch (e) { this.log(`[reserve] could not delete reserve folder: ${errMsg(e)}`); }
  }
}
