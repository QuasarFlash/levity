// Installiert oder aktualisiert agy im Hintergrund (ohne Terminal) und meldet den Fortschritt.
import { spawn, type ChildProcess } from "node:child_process";

export type SetupJobKind = "install" | "update";

export interface SetupJobUpdate {
  /** Letzte aussagekräftige Ausgabezeile, für die Statuszeile. */
  status?: string;
  /** Grober Fortschritt 0–1, wenn die Ausgabe einen verrät. */
  progress?: number;
  /** Alle bisherigen Zeilen (gekürzt). */
  log: string[];
}

const MAX_LOG = 200;

/** Entfernt ANSI-Farb- und Cursorcodes und Wagenrückläufe. */
export function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007]*\u0007|\u001b[()][A-Za-z0-9]/g, "");
}

/** Zerlegt einen Ausgabeblock in Zeilen; bei `\r` (Fortschrittsbalken) zählt nur der letzte Stand. */
export function outputLines(chunk: string): string[] {
  return stripAnsi(chunk)
    .split(/\r?\n/)
    .map((l) => { const parts = l.split("\r"); return parts[parts.length - 1].trim(); })
    .filter(Boolean);
}

/** Liest einen Prozentwert aus einer Zeile wie "Downloading… 42%" (0–1) – sonst undefined. */
export function percentOf(line: string): number | undefined {
  const m = /(\d{1,3}(?:\.\d+)?)\s?%/.exec(line);
  if (!m) return undefined;
  const v = parseFloat(m[1]);
  return v >= 0 && v <= 100 ? v / 100 : undefined;
}

/** Shell-Aufruf für das offizielle Installationsskript bzw. `agy update`. */
export function setupCommand(kind: SetupJobKind, agyPath: string | undefined, platform: NodeJS.Platform = process.platform): { file: string; args: string[] } {
  if (kind === "update" && agyPath) return { file: agyPath, args: ["update"] };
  if (platform === "win32") {
    return {
      file: "powershell.exe",
      args: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command",
        "[Console]::OutputEncoding=[Text.Encoding]::UTF8; $ProgressPreference='SilentlyContinue'; irm https://antigravity.google/cli/install.ps1 | iex"],
    };
  }
  // pipefail: sonst gilt ein gescheiterter Download als Erfolg (bash mit leerer Eingabe endet mit 0)
  return { file: "/bin/bash", args: ["-c", "set -o pipefail; curl -fsSL https://antigravity.google/cli/install.sh | bash"] };
}

export class SetupJob {
  private child?: ChildProcess;
  private lines: string[] = [];
  private progress?: number;
  private cancelled = false;

  constructor(
    readonly kind: SetupJobKind,
    private readonly agyPath: string | undefined,
    private readonly onUpdate: (u: SetupJobUpdate) => void,
  ) {}

  /** Läuft bis zum Ende; wirft mit der letzten Ausgabezeile, wenn der Schritt scheitert. */
  run(timeoutMs = 10 * 60 * 1000): Promise<void> {
    const { file, args } = setupCommand(this.kind, this.agyPath);
    return new Promise((resolve, reject) => {
      const child = spawn(file, args, {
        windowsHide: true,
        detached: process.platform !== "win32", // eigene Prozessgruppe, damit Abbrechen auch curl und bash beendet
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: "true", NO_COLOR: "1", TERM: "dumb", CI: "1" },
      });
      this.child = child;
      const timer = setTimeout(() => { this.kill(); reject(new Error("Timed out")); }, timeoutMs);
      const onData = (d: Buffer) => this.push(d.toString("utf8"));
      child.stdout?.on("data", onData);
      child.stderr?.on("data", onData);
      child.on("error", (e) => { clearTimeout(timer); reject(e); });
      child.on("exit", (code) => {
        clearTimeout(timer);
        this.child = undefined;
        if (this.cancelled) return reject(new Error("Cancelled"));
        if (code === 0) return resolve();
        reject(new Error(this.lines[this.lines.length - 1] ?? `Exit code ${code}`));
      });
    });
  }

  cancel(): void {
    this.cancelled = true;
    this.kill();
  }

  private kill(): void {
    const child = this.child;
    if (!child) return;
    try {
      if (process.platform !== "win32" && child.pid) process.kill(-child.pid, "SIGTERM");
      else child.kill();
    } catch { /* schon beendet */ }
  }

  private push(chunk: string): void {
    const lines = outputLines(chunk);
    if (!lines.length) return;
    for (const l of lines) {
      const p = percentOf(l);
      if (p !== undefined) this.progress = p;
      // Fortschrittszeilen überschreiben sich gegenseitig statt das Protokoll zu füllen
      if (p !== undefined && this.lines.length && percentOf(this.lines[this.lines.length - 1]) !== undefined) this.lines[this.lines.length - 1] = l;
      else this.lines.push(l);
    }
    if (this.lines.length > MAX_LOG) this.lines = this.lines.slice(-MAX_LOG);
    this.onUpdate({ status: this.lines[this.lines.length - 1], progress: this.progress, log: [...this.lines] });
  }
}
