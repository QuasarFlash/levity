// Sicherheits- und Validierungshilfen (ohne vscode-Abhängigkeit, direkt testbar).
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";

const SESSION_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

/** Prüft, ob eine Session-/Agent-ID sicher als Ordnername unter brainRoot verwendet werden darf. */
export function isValidSessionId(id: unknown): id is string {
  return typeof id === "string" && SESSION_ID_RE.test(id);
}

/** Normalisiert für Pfadvergleiche (Windows-Laufwerksbuchstabe & Groß-/Kleinschreibung unter win32). */
function normForCompare(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/** Versucht realpathSync für vorhandene Pfade (oder den nächsten vorhandenen Elternordner). */
function resolveReal(p: string): string {
  const abs = path.resolve(p);
  try {
    return fs.realpathSync(abs);
  } catch {
    // Ziel existiert evtl. noch nicht → vorhandenen Elternordner auflösen
    const parent = path.dirname(abs);
    if (parent === abs) return abs;
    try {
      return path.join(fs.realpathSync(parent), path.basename(abs));
    } catch {
      return abs;
    }
  }
}

/**
 * Prüft strikt, ob `target` innerhalb von `root` liegt (mit realpath- und Windows-Case-Schutz).
 * Verhindert Prefix-Bypasses wie `/agents-old` vs. `/agents` sowie `..`-Traversal und Symlink-Ausbrüche.
 */
export function insideRoot(root: string, target: string, opts: { allowEqual?: boolean } = {}): boolean {
  if (!root || !target) return false;
  const r = normForCompare(resolveReal(root));
  const t = normForCompare(resolveReal(target));
  const rel = path.relative(r, t);
  if (rel === "") return !!opts.allowEqual;
  return !rel.startsWith("..") && !path.isAbsolute(rel);
}

/** Erlaubt nur verschlüsselte https://-URLs für externe Browser-Aufrufe. */
export function isSafeExternalUrl(href: unknown): href is string {
  if (typeof href !== "string") return false;
  const trimmed = href.trim();
  if (!/^https:\/\//i.test(trimmed)) return false;
  try {
    const u = new URL(trimmed);
    return u.protocol === "https:";
  } catch {
    return false;
  }
}

/** Erkennt Windows-UNC- und SMB-Netzwerkpfade (`\\host\share`, `//host/share`, `file://///host/...`). */
export function isUncPath(raw: string): boolean {
  const s = raw.trim();
  if (/^(?:\\\\|\/\/)/.test(s)) return true;
  if (/^file:\/\//i.test(s)) {
    const rest = s.slice("file://".length);
    // file:///C:/... (lokal) oder file:///home/... (lokal POSIX) sind ok;
    // file://host/share (nicht-leerer Host != localhost) oder file://///host/share (UNC) sind Netzwerkpfade.
    if (/^\/\/\//.test(rest)) return true; // file://///... → UNC
    if (!rest.startsWith("/")) {
      const host = rest.split("/")[0].toLowerCase();
      if (host && host !== "localhost") return true;
    }
  }
  return false;
}

/** Lehnt CLI-Werte mit führendem `-` ab (verhindert Argument-Injection in Flags). */
export function hasLeadingDash(value: string): boolean {
  return value.trim().startsWith("-");
}

const SECRET_FLAGS = new Set(["--header", "-H", "--env", "-e", "--token", "--api-key"]);

/** Maskiert Werte hinter sensitiven CLI-Flags (`--header`, `--env`, ...) vor dem Schreiben ins Log. */
export function redactCliArgs(args: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (SECRET_FLAGS.has(a)) {
      out.push(a);
      if (i + 1 < args.length) {
        out.push(redactKeyValue(args[++i]));
      }
      continue;
    }
    const eq = a.indexOf("=");
    if (eq > 0 && SECRET_FLAGS.has(a.slice(0, eq))) {
      out.push(`${a.slice(0, eq)}=${redactKeyValue(a.slice(eq + 1))}`);
      continue;
    }
    out.push(a);
  }
  return out;
}

function redactKeyValue(v: string): string {
  const colon = v.indexOf(":");
  const eq = v.indexOf("=");
  const sep = colon > 0 && (eq < 0 || colon < eq) ? colon : eq;
  if (sep > 0) return `${v.slice(0, sep + 1)}[REDACTED]`;
  return "[REDACTED]";
}

/** Prüft OS-seitig, ob eine PID tatsächlich zu einem `agy`-/Antigravity-Prozess gehört (PID-Reuse-Schutz). */
export function isAgyProcess(pid: number): Promise<boolean> {
  if (!Number.isInteger(pid) || pid <= 0) return Promise.resolve(false);
  return new Promise((resolve) => {
    if (process.platform === "win32") {
      execFile(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" | Select-Object -ExpandProperty Name,CommandLine) -join ' '`],
        { timeout: 5_000, windowsHide: true },
        (err, stdout) => {
          if (err) {
            // Fallback über tasklist, falls CIM gesperrt ist
            execFile("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], { timeout: 5_000, windowsHide: true }, (e2, out2) => {
              if (e2) return resolve(false);
              resolve(/\b(agy|antigravity)/i.test(String(out2)));
            });
            return;
          }
          resolve(/\b(agy|antigravity)/i.test(String(stdout)));
        },
      );
      return;
    }
    execFile("ps", ["-p", String(pid), "-o", "comm=,args="], { timeout: 5_000 }, (err, stdout) => {
      if (err) return resolve(false);
      resolve(/\b(agy|antigravity)/i.test(String(stdout)));
    });
  });
}
