// Lokaler Claude-ACP-Provider über `@agentclientprotocol/claude-agent-acp`.
// Startet den Adapter direkt per Node (ohne npx-Wrapper), erkennt die native `claude`-Binary
// automatisch (verhindert Windows `spawn EFTYPE`) und speist Live-Auth & -Quota in Levity ein.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFile, type ChildProcess } from "node:child_process";
import { AcpConnection, type ClientRequestHandler } from "../agy/acpConnection";
import { isUncPath } from "../util/security";
import { redactClaudeKey } from "./claudeKey";
import { parseClaudeAuth, parseClaudeQuota, type ClaudeProviderStatus } from "../shared/provider";
import type { UsageGroup } from "../shared/protocol";

const ADAPTER_PKG = "@agentclientprotocol/claude-agent-acp";
const ADAPTER_REL = path.join("node_modules", "@agentclientprotocol", "claude-agent-acp", "dist", "index.js");

export interface ClaudeLocateOptions {
  globalStoragePath: string;
  configuredAcpPath?: string;
  configuredExePath?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  arch?: string;
  /** Gefundener Adapter; seine mitgelieferte Binary hat Vorrang vor fremden Installationen. */
  adapterEntry?: string;
}

export interface ClaudePaths {
  adapterEntry?: string;
  executablePath?: string;
}

export interface ClaudeSessionRecord {
  sessionId: string;
  title?: string;
  cwd?: string;
  updatedAt?: string;
}

function isRegularFile(filePath: string | undefined): filePath is string {
  if (!filePath || isUncPath(filePath)) return false;
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/** Vergleicht zwei Semver-ähnliche Versionsstrings (absteigend sortierbar). */
export function compareVersionDesc(a: string, b: string): number {
  const pa = a.split(/[^0-9]+/).filter(Boolean).map(Number);
  const pb = b.split(/[^0-9]+/).filter(Boolean).map(Number);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const d = (pb[i] ?? 0) - (pa[i] ?? 0);
    if (d !== 0) return d;
  }
  return b.localeCompare(a);
}

/** Sucht `@agentclientprotocol/claude-agent-acp/dist/index.js` lokal auf dem Rechner. */
export function findClaudeAcpEntry(opts: ClaudeLocateOptions): string | undefined {
  const platform = opts.platform ?? process.platform;
  const home = opts.homeDir ?? os.homedir();
  const env = opts.env ?? process.env;

  const direct: string[] = [];
  if (opts.configuredAcpPath?.trim()) {
    const p = opts.configuredAcpPath.trim();
    direct.push(p, path.join(p, "dist", "index.js"), path.join(p, ADAPTER_REL));
  }
  // 1. Levitys eigener globalStorage-Installationsordner
  direct.push(path.join(opts.globalStoragePath, "acp", ADAPTER_REL));

  // 2. Globales npm-Verzeichnis
  if (platform === "win32") {
    const appData = env.APPDATA || path.join(home, "AppData", "Roaming");
    direct.push(path.join(appData, "npm", ADAPTER_REL));
  } else {
    direct.push(
      path.join("/usr/local/lib", ADAPTER_REL),
      path.join("/opt/homebrew/lib", ADAPTER_REL),
      path.join(home, ".npm-global", "lib", ADAPTER_REL),
      path.join(home, ".local", "lib", ADAPTER_REL),
    );
  }
  for (const candidate of direct) {
    if (isRegularFile(candidate)) return candidate;
  }

  // 3. Fallback: vorhandener npm _npx-Cache (wählt den zuletzt geänderten Eintrag)
  const npxDirs = platform === "win32"
    ? [path.join(env.LOCALAPPDATA || path.join(home, "AppData", "Local"), "npm-cache", "_npx")]
    : [path.join(home, ".npm", "_npx")];
  const cached: { file: string; mtimeMs: number }[] = [];
  for (const dir of npxDirs) {
    try {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const f = path.join(dir, entry.name, ADAPTER_REL);
        if (!isRegularFile(f)) continue;
        cached.push({ file: f, mtimeMs: fs.statSync(f).mtimeMs });
      }
    } catch {
      // Cache-Ordner existiert nicht
    }
  }
  cached.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return cached[0]?.file;
}

function isMusl(): boolean {
  const report = process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined;
  return !report?.header?.glibcVersionRuntime;
}

/**
 * Sucht die unveränderte Claude-Binary, die npm als Plattformpaket des Agent SDK mit dem Adapter installiert.
 * Verlangt auch die `package.json` des Pakets: Bei einer abgebrochenen npm-Installation fehlt sie,
 * während eine unvollständige, nicht startbare `claude.exe` schon daliegt.
 */
export function findBundledClaudeExecutable(
  adapterEntry: string | undefined,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string | undefined {
  if (!adapterEntry) return undefined;
  const base = `claude-agent-sdk-${platform}-${arch}`;
  const names = platform !== "linux" ? [base] : isMusl() ? [`${base}-musl`, base] : [base, `${base}-musl`];
  const bin = platform === "win32" ? "claude.exe" : "claude";
  // Wie die Node-Auflösung: node_modules in jedem Elternordner (npm legt Pakete flach oder verschachtelt ab)
  for (let dir = path.dirname(adapterEntry); ; dir = path.dirname(dir)) {
    const scopes = [
      path.join(dir, "node_modules", "@anthropic-ai"),
      path.join(dir, "node_modules", "@anthropic-ai", "claude-agent-sdk", "node_modules", "@anthropic-ai"),
    ];
    for (const scope of scopes) {
      for (const name of names) {
        const file = path.join(scope, name, bin);
        if (isRegularFile(file) && isRegularFile(path.join(scope, name, "package.json"))) return file;
      }
    }
    if (path.dirname(dir) === dir) return undefined;
  }
}

/**
 * Sucht eine native Claude-Code-Executable (auf Windows zwingend `.exe`, niemals `.cmd`/`.bat`).
 * Reihenfolge: ausdrücklich gesetzt → Binary des Adapters → vorhandene Claude-Code-Installationen.
 */
export function findClaudeExecutable(opts: ClaudeLocateOptions): string | undefined {
  const platform = opts.platform ?? process.platform;
  const home = opts.homeDir ?? os.homedir();
  const env = opts.env ?? process.env;
  const isWin = platform === "win32";
  const binName = isWin ? "claude.exe" : "claude";
  const acceptable = (p: string | undefined): p is string => {
    if (!isRegularFile(p)) return false;
    if (isWin && /\.(cmd|bat|ps1)$/i.test(p)) return false;
    return true;
  };

  if (acceptable(opts.configuredExePath?.trim())) return opts.configuredExePath!.trim();
  if (acceptable(env.CLAUDE_CODE_EXECUTABLE?.trim())) return env.CLAUDE_CODE_EXECUTABLE!.trim();

  const bundled = findBundledClaudeExecutable(opts.adapterEntry, platform, opts.arch);
  if (bundled) return bundled;

  // VS Code Extensions (~/.vscode/extensions/anthropic.claude-code-*/resources/native-binary/claude[.exe])
  const extRoots = [
    path.join(home, ".vscode", "extensions"),
    path.join(home, ".vscode-insiders", "extensions"),
    path.join(home, ".cursor", "extensions"),
  ];
  const extMatches: { ver: string; file: string }[] = [];
  for (const root of extRoots) {
    try {
      for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const m = /^anthropic\.claude-code-(.+)$/i.exec(entry.name);
        if (!m) continue;
        const bin = path.join(root, entry.name, "resources", "native-binary", binName);
        if (acceptable(bin)) extMatches.push({ ver: m[1], file: bin });
      }
    } catch {
      // Extensions-Ordner existiert nicht
    }
  }
  extMatches.sort((a, b) => compareVersionDesc(a.ver, b.ver));
  if (extMatches[0]) return extMatches[0].file;

  // Standard-Installationspfade der nativen Claude-CLI
  const fallbacks = isWin
    ? [
        path.join(home, ".local", "bin", "claude.exe"),
        path.join(env.LOCALAPPDATA || path.join(home, "AppData", "Local"), "Programs", "claude-code", "claude.exe"),
        path.join(env.LOCALAPPDATA || path.join(home, "AppData", "Local"), "claude", "claude.exe"),
      ]
    : [
        path.join(home, ".local", "bin", "claude"),
        "/usr/local/bin/claude",
        "/opt/homebrew/bin/claude",
      ];
  for (const p of fallbacks) {
    if (acceptable(p)) return p;
  }

  // PATH durchsuchen (auf Windows nur .exe)
  const pathEnv = env.PATH || env.Path || "";
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const p = path.join(dir, binName);
    if (acceptable(p)) return p;
  }
  return undefined;
}

/** Sucht `node` im PATH; Fallback ist `process.execPath` mit `ELECTRON_RUN_AS_NODE=1`. */
export function resolveNodeRuntime(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): {
  command: string;
  extraEnv: Record<string, string>;
} {
  const binName = platform === "win32" ? "node.exe" : "node";
  const pathEnv = env.PATH || env.Path || "";
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, binName);
    if (isRegularFile(candidate)) return { command: candidate, extraEnv: {} };
  }
  return { command: process.execPath, extraEnv: { ELECTRON_RUN_AS_NODE: "1" } };
}

export interface ClaudeServiceDeps {
  globalStoragePath: string;
  getWorkspaceCwd: () => string | undefined;
  getConfig: () => { acpPath?: string; executablePath?: string };
  /** Eigener Anthropic-API-Schlüssel aus dem SecretStorage; geht nur in die Umgebung des Adapter-Prozesses. */
  /** Läuft gerade eine Antwort? Dann den Prozess nicht wegen eines neuen Schlüssels beenden. */
  isBusy?: () => boolean;
  apiKey?: () => Promise<string | undefined>;
  clientVersion: () => string;
  onSessionUpdate: (params: unknown) => void;
  onClientRequest: ClientRequestHandler;
  onExit: () => void;
  onChange: () => void;
  log: (line: string) => void;
}

/**
 * Verwaltet die optionale lokale ACP-Verbindung zu `@agentclientprotocol/claude-agent-acp`.
 * Startet lazy (erst beim Öffnen/Erstellen einer Claude-Session oder beim Status-Refresh).
 */
export class ClaudeAcpService {
  private conn?: AcpConnection;
  /** API-Schlüssel, mit dem der laufende Prozess gestartet wurde. */
  private connKey?: string;
  private paths: ClaudePaths = {};
  private authenticated?: boolean;
  private accountLabel?: string;
  private usage?: UsageGroup[];
  private lastError?: string;
  private needsAuth = false;
  private installing = false;
  private installProc?: ChildProcess;
  private refreshInFlight?: Promise<ClaudeSessionRecord[]>;
  private remoteSessions: ClaudeSessionRecord[] = [];
  private disposed = false;

  constructor(private readonly deps: ClaudeServiceDeps) {
    this.redetect();
  }

  redetect(): ClaudePaths {
    const cfg = this.deps.getConfig();
    const opts: ClaudeLocateOptions = {
      globalStoragePath: this.deps.globalStoragePath,
      configuredAcpPath: cfg.acpPath,
      configuredExePath: cfg.executablePath,
    };
    const adapterEntry = findClaudeAcpEntry(opts);
    this.paths = { adapterEntry, executablePath: findClaudeExecutable({ ...opts, adapterEntry }) };
    return this.paths;
  }

  get sessions(): ClaudeSessionRecord[] {
    return this.remoteSessions;
  }

  get currentUsage(): UsageGroup[] | undefined {
    return this.usage;
  }

  /** Reads the plan usage now. Undefined with an own API key or without a running session. */
  async freshUsage(): Promise<UsageGroup[] | undefined> {
    const conn = this.conn;
    if (!conn?.initialized || !conn.running || this.connKey) return undefined;
    const groups = parseClaudeQuota(await conn.request("quota/status", {}, 8_000));
    if (!groups.length || this.conn !== conn) return undefined;
    this.usage = groups;
    this.deps.onChange();
    return groups;
  }

  get currentConnection(): AcpConnection | undefined {
    return this.conn;
  }

  status(): ClaudeProviderStatus {
    const adapterFound = !!this.paths.adapterEntry;
    const binaryFound = !!this.paths.executablePath;
    return {
      available: adapterFound && (binaryFound || process.platform !== "win32"),
      adapterFound,
      binaryFound,
      connected: !!this.conn?.initialized,
      installing: this.installing || undefined,
      authenticated: this.authenticated,
      accountLabel: this.accountLabel,
      needsAuth: this.needsAuth || undefined,
      usage: this.usage,
      error: this.lastError,
    };
  }

  /** Meldet, dass Claude keine gültige Anmeldung hat (die Karte zeigt dann die Schlüssel-Eingabe). */
  noteAuthRequired(): void {
    this.needsAuth = true;
    this.deps.onChange();
  }

  /** Eine Anfrage ist durchgelaufen: Die Anmeldung funktioniert (wieder). */
  noteAuthOk(): void {
    this.needsAuth = false;
  }

  /** Nach Eingabe oder Entfernen des Schlüssels: Kontodaten verwerfen und den Prozess neu starten lassen. */
  credentialsChanged(): void {
    this.needsAuth = false;
    this.authenticated = undefined;
    this.accountLabel = undefined;
    this.usage = undefined;
    this.lastError = undefined;
    this.reset();
  }

  async connection(): Promise<AcpConnection> {
    // Vor allen Prüfungen lesen: Danach läuft alles bis zum Prozessstart synchron, parallele Aufrufe teilen sich ihn
    const apiKey = await this.deps.apiKey?.();
    if (this.disposed) throw new Error("Claude ACP service disposed");
    if (this.installing) throw new Error("The Claude ACP adapter is being installed. Please try again in a moment.");
    // Schlüssel (auch in einem anderen VS-Code-Fenster) geändert: Der laufende Prozess hätte noch den alten
    if (this.conn?.running && this.connKey !== apiKey && !this.deps.isBusy?.()) this.reset();
    if (this.conn?.initialized && this.conn.running) return this.conn;
    this.redetect();
    if (!this.paths.adapterEntry) {
      throw new Error("Claude ACP adapter (@agentclientprotocol/claude-agent-acp) is not installed yet.");
    }
    if (process.platform === "win32" && !this.paths.executablePath) {
      throw new Error("Native claude.exe not found or incomplete. Reinstall the Claude ACP adapter or set levity.claude.executablePath.");
    }
    if (!this.conn || !this.conn.running) {
      const runtime = resolveNodeRuntime();
      const env: Record<string, string> = { ...runtime.extraEnv };
      if (this.paths.executablePath) env.CLAUDE_CODE_EXECUTABLE = this.paths.executablePath;
      if (apiKey) env.ANTHROPIC_API_KEY = apiKey;
      const conn = new AcpConnection(
        runtime.command,
        this.deps.getWorkspaceCwd(),
        (method, params) => this.deps.onClientRequest(method, params),
        (line) => this.deps.log(redactClaudeKey(line, apiKey)),
        {
          args: [this.paths.adapterEntry],
          label: "claude",
          env,
        },
      );
      conn.on("notification", (method: string, params: unknown) => {
        if (this.conn !== conn) return;
        this.onNotification(method, params);
      });
      conn.on("exit", () => {
        if (this.conn !== conn) return;
        this.conn = undefined;
        this.deps.onExit();
        this.deps.onChange();
      });
      this.conn = conn;
      this.connKey = apiKey;
    }
    const conn = this.conn;
    try {
      await conn.start(this.deps.clientVersion());
      if (this.disposed || this.conn !== conn) {
        conn.dispose();
        throw new Error("Claude ACP connection superseded or disposed.");
      }
      this.lastError = undefined;
      this.deps.onChange();
      return conn;
    } catch (e) {
      if (this.conn === conn) {
        this.conn = undefined;
        conn.dispose();
      }
      this.lastError = e instanceof Error ? e.message : String(e);
      this.deps.onChange();
      throw e;
    }
  }

  private onNotification(method: string, params: unknown): void {
    if (method === "session/update") {
      this.deps.onSessionUpdate(params);
      return;
    }
    if (method === "auth/status_update" || method === "_auth/status_update") {
      const parsed = parseClaudeAuth(params);
      if (parsed) {
        this.authenticated = parsed.authenticated;
        if (parsed.label) this.accountLabel = parsed.label;
        this.deps.onChange();
      }
      return;
    }
    if (method === "quota/status_update") {
      const groups = parseClaudeQuota(params);
      if (groups.length) {
        this.usage = groups;
        this.deps.onChange();
      }
    }
  }

  recordSessionTitle(sessionId: string, title: string): void {
    const existing = this.remoteSessions.find((s) => s.sessionId === sessionId);
    if (existing) existing.title = title;
    else this.remoteSessions.unshift({ sessionId, title, cwd: this.deps.getWorkspaceCwd(), updatedAt: new Date().toISOString() });
  }

  async refreshSessions(): Promise<ClaudeSessionRecord[]> {
    if (this.disposed || this.installing) return this.remoteSessions;
    const cwd = this.deps.getWorkspaceCwd();
    if (!cwd) return this.remoteSessions;
    const status = this.status();
    if (!status.available) return [];
    if (this.refreshInFlight) return this.refreshInFlight;
    const run = (async () => {
      try {
        const conn = await this.connection();
        const res = await conn.request<{ sessions?: ClaudeSessionRecord[] }>("session/list", { cwd }, 20_000);
        if (this.disposed) return this.remoteSessions;
        this.remoteSessions = Array.isArray(res?.sessions) ? res.sessions : [];
        this.lastError = undefined;
        this.deps.onChange();
        return this.remoteSessions;
      } catch (e) {
        if (!this.disposed) {
          this.lastError = e instanceof Error ? e.message : String(e);
          this.deps.onChange();
        }
        return this.remoteSessions;
      }
    })();
    this.refreshInFlight = run;
    void run.finally(() => {
      if (this.refreshInFlight === run) this.refreshInFlight = undefined;
    });
    return run;
  }

  async deleteSession(sessionId: string): Promise<void> {
    const conn = await this.connection();
    await conn.request("session/delete", { sessionId }, 30_000);
    this.remoteSessions = this.remoteSessions.filter((s) => s.sessionId !== sessionId);
    this.deps.onChange();
  }

  /**
   * Installiert oder aktualisiert `@agentclientprotocol/claude-agent-acp` samt Claude-Binary in `<globalStorage>/acp`.
   * Trennt vorher die Verbindung: Windows sperrt die laufende `claude.exe`.
   */
  async installAdapter(): Promise<boolean> {
    if (this.disposed || this.installing) return false;
    this.installing = true;
    this.lastError = undefined;
    this.reset();
    this.deps.onChange();
    const targetDir = path.join(this.deps.globalStoragePath, "acp");
    try {
      fs.mkdirSync(targetDir, { recursive: true });
      const runtime = resolveNodeRuntime();
      const npmCli = path.join(path.dirname(runtime.command), "node_modules", "npm", "bin", "npm-cli.js");
      const useNodeNpm = isRegularFile(npmCli);
      const installArgs = ["install", "--prefix", targetDir, "--no-audit", "--no-fund", "--ignore-scripts", `${ADAPTER_PKG}@latest`];
      const useComSpec = !useNodeNpm && process.platform === "win32";
      const bin = useNodeNpm
        ? runtime.command
        : useComSpec
          ? (process.env.ComSpec || "cmd.exe")
          : "npm";
      const quoteWin = (a: string) => (/[\s"&|<>^]/.test(a) ? `"${a.replace(/"/g, '""')}"` : a);
      const args = useNodeNpm
        ? [npmCli, ...installArgs]
        : useComSpec
          ? ["/d", "/s", "/c", `npm.cmd ${installArgs.map(quoteWin).join(" ")}`]
          : installArgs;
      const env: NodeJS.ProcessEnv = { ...process.env };
      if (useNodeNpm) Object.assign(env, runtime.extraEnv);
      else delete env.ELECTRON_RUN_AS_NODE;
      await new Promise<void>((resolve, reject) => {
        const proc = execFile(
          bin,
          args,
          { windowsHide: true, timeout: 600_000, env },
          (err, _stdout, stderr) => {
            if (this.installProc === proc) this.installProc = undefined;
            if (err) reject(new Error(String(stderr || err.message).trim()));
            else resolve();
          },
        );
        this.installProc = proc;
      });
      if (this.disposed) return false;
      this.redetect();
      return !!this.paths.adapterEntry;
    } catch (e) {
      if (!this.disposed) this.lastError = e instanceof Error ? e.message : String(e);
      return false;
    } finally {
      this.installing = false;
      if (!this.disposed) this.deps.onChange();
    }
  }

  reset(): void {
    const old = this.conn;
    this.conn = undefined;
    old?.dispose();
    if (!this.disposed) this.deps.onChange();
  }

  dispose(): void {
    this.disposed = true;
    const old = this.conn;
    this.conn = undefined;
    old?.dispose();
    this.installProc?.kill();
    this.installProc = undefined;
  }
}
