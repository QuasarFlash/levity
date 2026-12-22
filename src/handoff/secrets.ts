// Gemini-Übergabe: Schutz vor Geheimnissen. Geheimnis-Dateien kommen nie ins Paket; im übrigen Inhalt
// werden typische Muster (API-Schlüssel, Token, Passwörter, Verbindungszeichenfolgen, private Schlüssel)
// geschwärzt. Nur der Nutzer kann eine Schwärzung einzeln aufheben. Ohne vscode-Abhängigkeit.
import { createHash } from "node:crypto";

const SECRET_NAMES = new Set([
  ".netrc", "_netrc", ".npmrc", ".pypirc", ".git-credentials", ".htpasswd", ".dockercfg", "credentials",
  "credentials.json", "credentials.yml", "credentials.yaml", "secrets.json", "secrets.yml", "secrets.yaml", "secrets.toml",
  "secret.json", "client_secret.json", "kubeconfig", "terraform.tfstate", "terraform.tfstate.backup", "auth.json",
  "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519", "id_rsa.pub", "id_dsa.pub", "id_ecdsa.pub", "id_ed25519.pub",
  "known_hosts", "authorized_keys", "keychain", "local.settings.json",
]);
const SECRET_EXT = /\.(pem|key|p12|pfx|p8|pkcs12|crt|cer|der|csr|jks|keystore|kdbx|asc|gpg|pgp|ppk|ovpn|tfvars|mobileprovision)$/i;
const SECRET_DIRS = new Set([".ssh", ".aws", ".gnupg", ".azure", ".kube", ".docker"]);

/** Datei, die nie ins Paket darf (.env*, Schlüssel, Zertifikate, Zugangsdaten). rel mit "/" oder "\". */
export function isSecretPath(rel: string): boolean {
  const parts = rel.replace(/\\/g, "/").split("/").filter(Boolean);
  if (!parts.length) return false;
  if (parts.slice(0, -1).some((p) => SECRET_DIRS.has(p.toLowerCase()))) return true;
  const name = parts[parts.length - 1];
  const lower = name.toLowerCase();
  if (/^\.env(\..*)?$/i.test(name) || /\.env$/i.test(name)) return true;
  if (SECRET_NAMES.has(lower)) return true;
  if (SECRET_EXT.test(name)) return true;
  if (/service[-_]?account.*\.json$/i.test(name) || /firebase-adminsdk.*\.json$/i.test(name)) return true;
  return false;
}

export interface SecretFinding {
  /** Stabil für dieselbe Stelle (Quelle + Art + Wert): darüber hebt der Nutzer eine Schwärzung auf. */
  id: string;
  kind: string;
  /** Zeile (ab 1) im Teil. */
  line: number;
  start: number;
  end: number;
  /** Gekürzte Vorschau, z. B. "AIza…Q4" – nie der ganze Wert. */
  sample: string;
}

interface Pattern { kind: string; re: RegExp; group?: number; check?: (value: string) => boolean }

const PLACEHOLDER = /^(?:x{3,}|\*{3,}|\.{3,}|<[^>]*>|\$\{[^}]*\}|\$\([^)]*\)|\$[A-Za-z_][A-Za-z0-9_]*|%[A-Za-z_]+%|\{\{[^}]*\}\}|your[-_ ].*|.*[-_]here|change[-_ ]?me|example.*|sample.*|dummy.*|fake.*|placeholder|redacted|test(?:ing)?|password|secret|token|null|none|nil|undefined|true|false|same-origin|cross-origin|include|omit|default|anonymous|use-credentials|process\.env\..*|os\.environ.*|env\(.*\))$/i;

/** Sieht ein Wert wie ein echtes Geheimnis aus (und nicht wie ein Platzhalter oder ein Wort)? */
function plausible(v: string): boolean {
  const value = v.trim();
  if (value.length < 6 || PLACEHOLDER.test(value)) return false;
  if (/^[a-z]+$/i.test(value) && value.length < 16) return false; // einfaches Wort
  // Kurze klein geschriebene Bindestrich-/Leerzeichen-Wörter (z. B. UI-Labels, CSS/CORS-Werte) ohne Ziffern
  if (/^[a-zäöüß]+(?:[- ][a-zäöüß]+){1,4}$/i.test(value) && !/\d/.test(value) && value.length < 28) return false;
  if (/^(?:[a-z_][a-z0-9_]*\.)+[a-z_][a-z0-9_]*$/i.test(value) && !/\d/.test(value)) return false; // Bezeichner wie config.db.pass
  return /\d/.test(value) || /[^a-z0-9]/i.test(value) || (/[a-z]/.test(value) && /[A-Z]/.test(value)) || value.length >= 16;
}

const KEYWORD = "(?:password|passwd|pwd|pass|secret|api[_-]?key|apikey|access[_-]?key|secret[_-]?key|private[_-]?key|client[_-]?secret|auth[_-]?token|access[_-]?token|refresh[_-]?token|bearer|token|credentials?)";

const PATTERNS: Pattern[] = [
  { kind: "private key", re: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----|$)/g },
  { kind: "AWS access key", re: /\b(?:AKIA|ASIA|AGPA|AIDA|AROA)[0-9A-Z]{16}\b/g },
  { kind: "Google API key", re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { kind: "Google API key", re: /\bAQ\.[A-Za-z0-9_-]{30,}/g },
  { kind: "Google OAuth token", re: /\bya29\.[0-9A-Za-z_-]{20,}/g },
  { kind: "GitHub token", re: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})\b/g },
  { kind: "GitLab token", re: /\bglpat-[A-Za-z0-9_-]{20,}\b/g },
  { kind: "Slack token", re: /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/g },
  { kind: "API key", re: /\bsk-(?:ant-|proj-|live-|svcacct-)?[A-Za-z0-9_-]{20,}\b/g },
  { kind: "Hugging Face token", re: /\bhf_[A-Za-z0-9]{20,}\b/g },
  { kind: "SendGrid API key", re: /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\b/g },
  { kind: "Supabase token", re: /\bsbp_[A-Za-z0-9]{20,}\b/g },
  { kind: "Stripe key", re: /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g },
  { kind: "npm token", re: /\bnpm_[A-Za-z0-9]{36}\b/g },
  { kind: "JSON Web Token", re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g },
  { kind: "Authorization header", re: /\bAuthorization\s*:\s*(?:Bearer|Basic)\s+([A-Za-z0-9._~+/=-]{12,})/gi, group: 1, check: plausible },
  { kind: "Azure account key", re: /\bAccountKey=([A-Za-z0-9+/=]{24,})/gi, group: 1 },
  // Verbindungszeichenfolge mit Passwort: scheme://user:PASSWORT@host
  { kind: "password in connection string", re: /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@'"`]+:([^\s@/'"`]+)@/gi, group: 1, check: plausible },
  // ADO.NET/ODBC: Password=...; Pwd=...
  { kind: "password in connection string", re: /\b(?:password|pwd)\s*=\s*([^;'"`\s]+)/gi, group: 1, check: plausible },
  // Zuweisung mit Zeichenkette: apiKey = "…", "password": "…", token: '…'
  { kind: "secret value", re: new RegExp(`${KEYWORD}["']?\\s*[:=]\\s*(["'\`])([^"'\`\\r\\n]{6,})\\1`, "gi"), group: 2, check: plausible },
  // .env-Stil ohne Anführungszeichen: API_KEY=abc123…
  { kind: "secret value", re: /^[+-]?[ \t]*(?:export[ \t]+)?[A-Z][A-Z0-9_]*(?:KEY|SECRET|TOKEN|PASSWORD|PASSWD|PWD|CREDENTIALS?)[ \t]*[=:][ \t]*([^\s#'"`]{8,})[ \t]*$/gm, group: 1, check: plausible },
  // YAML/Properties ohne Anführungszeichen (auch in einem Diff): password: hunter2abc. Nur mit Ziffer und ohne Codezeichen
  { kind: "secret value", re: new RegExp(`^[+-]?[ \\t]*(?:-[ \\t]+)?[A-Za-z0-9_.-]{0,64}?${KEYWORD}[ \\t]*[:=][ \\t]*([^\\s#'"\`,;(){}<>\\[\\]]{8,})[ \\t]*$`, "gim"), group: 1, check: (v) => /\d/.test(v) && plausible(v) },
];

const idOf = (source: string, kind: string, value: string) =>
  createHash("sha256").update(`${source}\u0000${kind}\u0000${value}`).digest("hex").slice(0, 12);

const sampleOf = (v: string) => (v.length <= 8 ? "…" : `${v.slice(0, 4)}…${v.slice(-2)}`);

/** Sucht Geheimnisse; source unterscheidet gleiche Werte in verschiedenen Teilen. Überlappungen werden zusammengefasst. */
export function scanSecrets(text: string, source = ""): SecretFinding[] {
  const found: SecretFinding[] = [];
  for (const p of PATTERNS) {
    p.re.lastIndex = 0;
    for (let m = p.re.exec(text); m; m = p.re.exec(text)) {
      if (m[0].length === 0) { p.re.lastIndex++; continue; }
      const value = p.group ? m[p.group] : m[0];
      if (value === undefined) continue;
      if (p.check && !p.check(value)) continue;
      const start = p.group ? m.index + m[0].lastIndexOf(value) : m.index;
      const end = start + value.length;
      if (found.some((f) => start < f.end && end > f.start)) continue; // schon von einem genaueren Muster erfasst
      found.push({ id: idOf(source, p.kind, value), kind: p.kind, line: text.slice(0, start).split("\n").length, start, end, sample: sampleOf(value) });
    }
  }
  return found.sort((a, b) => a.start - b.start);
}

/** Schwärzt alle Funde außer den vom Nutzer freigegebenen. */
export function redactSecrets(text: string, findings: SecretFinding[], allowed: ReadonlySet<string> = new Set()): string {
  let out = "";
  let pos = 0;
  for (const f of [...findings].sort((a, b) => a.start - b.start)) {
    if (allowed.has(f.id) || f.start < pos) continue;
    out += text.slice(pos, f.start) + `[REDACTED ${f.kind}]`;
    pos = f.end;
  }
  return out + text.slice(pos);
}
