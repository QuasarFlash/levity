// Minimaler ACP-Client: startet `agy acp` und spricht JSON-RPC 2.0 als NDJSON über stdio.
// Bewusst ohne SDK – das Verhalten von agy ist in docs/acp-capabilities.md vermessen.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";

export interface JsonRpcError { code: number; message: string; data?: unknown }

type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void };

export type ClientRequestHandler = (method: string, params: unknown) => Promise<unknown>;

export interface AcpInitResult {
  protocolVersion?: number;
  authMethods?: Array<{ id: string; name?: string; description?: string }>;
  agentCapabilities?: {
    auth?: { logout?: boolean };
    sessionCapabilities?: { fork?: boolean; close?: boolean };
  };
  [key: string]: unknown;
}

const MAX_BUFFER_CHARS = 16 * 1024 * 1024;

export interface AcpConnectionOptions {
  /** Argumente vor "acp" (z. B. ein Node-Skript, wenn agyPath = process.execPath; für Tests). */
  prefixArgs?: string[];
  /** Vollständige Argumentliste statt `[...prefixArgs, "acp"]` (für generische ACP-Server wie `claude-agent-acp`). */
  args?: string[];
  /** Kurzname für Log-Ausgaben (Standard: "acp"). */
  label?: string;
  /** Zusätzliche Umgebungsvariablen nur für diesen Prozess (Gemini-Reserve: eigenes HOME, API-Schlüssel; Claude: CLAUDE_CODE_EXECUTABLE). */
  env?: Record<string, string>;
  /** Schritt nach `initialize` (z. B. `authenticate`); erst danach gilt die Verbindung als bereit. */
  afterInit?: (conn: AcpConnection) => Promise<void>;
}

export class AcpError extends Error {
  constructor(message: string, public readonly code?: number, public readonly data?: unknown) {
    super(message);
  }
}

/**
 * Events:
 *  - "notification" (method, params)
 *  - "exit" (code)
 *  - "stderr" (text)
 */
export class AcpConnection extends EventEmitter {
  private child?: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private buffer = "";
  private initResult?: AcpInitResult;
  private starting?: Promise<AcpInitResult>;

  constructor(
    private readonly agyPath: string,
    private readonly cwd: string | undefined,
    private readonly onClientRequest: ClientRequestHandler,
    private readonly log: (line: string) => void,
    private readonly options: AcpConnectionOptions = {},
  ) {
    super();
  }

  get initialized(): AcpInitResult | undefined { return this.initResult; }
  get running(): boolean { return !!this.child && this.child.exitCode === null; }

  /** Startet den Prozess (einmalig) und führt `initialize` aus. */
  start(clientVersion: string): Promise<AcpInitResult> {
    if (this.starting) return this.starting;
    this.starting = this.doStart(clientVersion).catch((e) => { this.starting = undefined; throw e; });
    return this.starting;
  }

  private rejectAllPending(error: AcpError): void {
    for (const p of this.pending.values()) p.reject(error);
    this.pending.clear();
  }

  private async doStart(clientVersion: string): Promise<AcpInitResult> {
    const tag = this.options.label ? `acp:${this.options.label}` : "acp";
    const spawnArgs = this.options.args ?? [...(this.options.prefixArgs ?? []), "acp"];
    this.log(`[${tag}] spawn ${this.agyPath} ${spawnArgs.join(" ")} (cwd=${this.cwd ?? "-"})`);
    const child = spawn(this.agyPath, spawnArgs, {
      cwd: this.cwd,
      env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: process.env.AGY_CLI_DISABLE_AUTO_UPDATE ?? "true", ...this.options.env },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.child = child;
    this.buffer = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdin.on("error", (e) => {
      this.log(`[${tag}:stdin] error: ${e.message}`);
    });
    child.stdout.on("data", (d: string) => this.onData(d));
    child.stderr.on("data", (d: string) => { this.log(`[${tag}:stderr] ${d.trimEnd()}`); this.emit("stderr", d); });
    child.on("error", (e) => {
      this.log(`[${tag}] process error: ${e.message}`);
      if (this.child === child) {
        this.child = undefined;
        this.initResult = undefined;
        this.starting = undefined;
        this.rejectAllPending(new AcpError(`${tag} process error: ${e.message}`));
      }
    });
    child.on("exit", (code) => {
      this.log(`[${tag}] exited with code ${code}`);
      if (this.child === child) {
        this.child = undefined;
        this.initResult = undefined;
        this.starting = undefined;
        this.rejectAllPending(new AcpError(`${tag} exited (code ${code})`));
        this.emit("exit", code);
      }
    });

    let init: AcpInitResult;
    try {
      init = await this.request<AcpInitResult>("initialize", {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: "levity", title: "Levity", version: clientVersion },
      }, 60_000);
    } catch (e) {
      if (this.child === child) this.dispose();
      throw e;
    }
    if (this.options.afterInit) {
      try {
        await this.options.afterInit(this);
      } catch (e) {
        if (this.child === child) this.dispose();
        throw e;
      }
    }
    if (this.child !== child) throw new AcpError("agy exited during start");
    this.initResult = init;
    return init;
  }

  request<T = unknown>(method: string, params: unknown, timeoutMs?: number): Promise<T> {
    if (!this.child) return Promise.reject(new AcpError("agy is not running"));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      if (timeoutMs) {
        timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new AcpError(`${method} timed out after ${timeoutMs} ms`));
        }, timeoutMs);
      }
      this.pending.set(id, {
        resolve: (v) => { if (timer) clearTimeout(timer); resolve(v as T); },
        reject: (e) => { if (timer) clearTimeout(timer); reject(e); },
      });
      if (!this.write({ jsonrpc: "2.0", id, method, params })) {
        const p = this.pending.get(id);
        this.pending.delete(id);
        p?.reject(new AcpError("Failed to write to agy stdin"));
      }
    });
  }

  notify(method: string, params: unknown): void {
    if (this.child) this.write({ jsonrpc: "2.0", method, params });
  }

  dispose(): void {
    const child = this.child;
    this.child = undefined;
    this.initResult = undefined;
    this.starting = undefined;
    this.buffer = "";
    this.rejectAllPending(new AcpError("ACP connection disposed"));
    try { child?.kill(); } catch { /* ignore */ }
  }

  /** Wie dispose(), wartet aber auf das echte Prozessende (dispose() löst kein "exit" aus). false = Zeit abgelaufen. */
  disposeAndWait(timeoutMs: number): Promise<boolean> {
    const child = this.child;
    if (!child || child.exitCode !== null || child.signalCode !== null) { this.dispose(); return Promise.resolve(true); }
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), timeoutMs);
      child.once("exit", () => { clearTimeout(timer); resolve(true); });
      this.dispose();
    });
  }

  private write(msg: unknown): boolean {
    const stdin = this.child?.stdin;
    if (!stdin || stdin.destroyed || !stdin.writable) return false;
    try {
      stdin.write(JSON.stringify(msg) + "\n");
      return true;
    } catch (e) {
      this.log(`[acp:stdin] write failed: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    if (this.buffer.length > MAX_BUFFER_CHARS && !this.buffer.includes("\n")) {
      this.log(`[acp] stdout buffer exceeded ${MAX_BUFFER_CHARS} chars without newline; dropping chunk`);
      this.buffer = "";
      return;
    }
    let i: number;
    while ((i = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, i).trim();
      this.buffer = this.buffer.slice(i + 1);
      if (!line) continue;
      let msg: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(line);
        if (!parsed || typeof parsed !== "object") continue;
        msg = parsed as Record<string, unknown>;
      } catch {
        this.log(`[acp] non-JSON line: ${line.slice(0, 200)}`);
        continue;
      }
      this.dispatch(msg);
    }
  }

  private dispatch(msg: Record<string, unknown>): void {
    if (msg.id !== undefined && typeof msg.method === "string") {
      // Anfrage des Agenten an uns
      this.onClientRequest(msg.method, msg.params).then(
        (result) => this.write({ jsonrpc: "2.0", id: msg.id, result: result ?? null }),
        (err: unknown) => {
          const e = err as { code?: number; message?: string } | undefined;
          this.write({
            jsonrpc: "2.0", id: msg.id,
            error: { code: typeof e?.code === "number" ? e.code : -32603, message: String(e?.message ?? err) },
          });
        },
      );
    } else if (typeof msg.id === "number") {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error && typeof msg.error === "object") {
        const err = msg.error as { message?: string; code?: number; data?: unknown };
        p.reject(new AcpError(err.message ?? "ACP error", err.code, err.data));
      } else {
        p.resolve(msg.result);
      }
    } else if (typeof msg.method === "string") {
      this.emit("notification", msg.method, msg.params);
    }
  }
}
