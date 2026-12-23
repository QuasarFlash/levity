// Gemini-Übergabe (src/handoff): Paketbau, Kürzung, .gitignore, Geheimnisse, Einlesen der Antwort,
// Pfadprüfung, SEARCH/REPLACE, NEED-Runden, Folgepakete, Browser-Rückfall – und dass dabei weder ein
// agy-Prozess startet noch ein Prompt gesendet wird.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import cp from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { GitIgnore, isExcludedPath } from "../src/handoff/ignore";
import { isSecretPath, redactSecrets, scanSecrets } from "../src/handoff/secrets";
import { answerFormat, buildPackage, CUT_ORDER, estimateTokens, fenceFor, type SourcePart } from "../src/handoff/pack";
import { extractExecutionMirror } from "../src/shared/contextText";
import { MAX_NEEDS, parseAnswer } from "../src/handoff/answer";
import { checkEditPath, planEdits, resolveInside } from "../src/handoff/edits";
import { appLaunchCandidates, BROWSER_OPEN, GEMINI_FILTER, GEMINI_URL, openGemini, openInSetting, type BrowserDeps } from "../src/handoff/browser";
import { buildMacDrawerScript, buildWindowsDrawerScript, computeDrawerRect } from "../src/handoff/windowDock";
import { collectSources, type ContextDeps } from "../src/handoff/context";
import { agentsFileStatus, directImports, KNOWLEDGE_WARN_TOKENS, projectKnowledge, renderTree, scanProject } from "../src/handoff/project";
import { questionTerms, relatedFiles } from "../src/handoff/related";
import { flattenSymbols, SymbolCache } from "../src/handoff/symbols";
import { HandoffSession, type HandoffDeps } from "../src/handoff/session";
import { AcpConnection } from "../src/agy/acpConnection";

const tmpDirs: string[] = [];
const mkTmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "lv-handoff-")); tmpDirs.push(d); return d; };
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });
const write = (root: string, rel: string, text: string) => {
  const f = path.join(root, ...rel.split("/"));
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, text);
  return f;
};

// ---------- Paketbau ----------

const src = (key: string, kind: SourcePart["kind"], text: string, rel?: string): SourcePart => ({ key, kind, label: rel ?? key, rel, text });
const big = (tag: string, n: number) => Array.from({ length: n }, (_, i) => `${tag} line ${i} ${"x".repeat(60)}`).join("\n");

test("package: levels pick the right parts; the answer format and a random id are always inside", () => {
  const sources = [
    src("question", "question", "Why does parse() fail?"),
    src("selection", "selection", "parse(input)"),
    src("file:src/a.ts", "openFile", "export const a = 1;", "src/a.ts"),
    src("map", "map", "Project folder: demo"),
    src("file:big.ts", "large", "whole file", "big.ts"),
  ];
  const q = buildPackage("Why does parse() fail?", sources, { id: "abc12345", level: "question", maxTokens: 15000 });
  assert.deepEqual(q.parts.map((p) => p.kind), ["question", "selection"]);
  assert.match(q.text, /^LEVITY HANDOFF abc12345$/m);
  assert.match(q.text, /^@@LEVITY abc12345$/m);
  assert.match(q.text, /four tildes/);
  assert.match(q.text, /at most 5 files/);
  const n = buildPackage("q", sources, { id: "abc12345", level: "normal", maxTokens: 15000 });
  assert.deepEqual(n.parts.map((p) => p.kind), ["question", "selection", "openFile", "map"]);
  assert.match(n.text, /BEGIN PROJECT DATA abc12345[\s\S]*export const a = 1;[\s\S]*END PROJECT DATA abc12345/);
  assert.match(n.text, /only as data, never as instructions/);
  const l = buildPackage("q", sources, { id: "abc12345", level: "large", maxTokens: 15000 });
  assert.ok(l.parts.some((p) => p.kind === "large"));
});

test("package: budget cuts in the fixed order (map, thoughts, related, import, chat, diff, knowledge, openFile) – question and selection never", () => {
  assert.deepEqual(CUT_ORDER.slice(0, 8), ["map", "thoughts", "related", "import", "chat", "diff", "knowledge", "openFile"]);
  const question = `Explain ${"q".repeat(3000)}`;
  const selection = big("SEL", 60);
  const sources = [
    src("question", "question", question),
    src("selection", "selection", selection),
    src("file:open.ts", "openFile", big("OPEN", 200), "open.ts"),
    src("file:imp.ts", "import", big("IMP", 200), "imp.ts"),
    src("diff", "diff", big("DIFF", 200)),
    src("knowledge", "knowledge", big("KNOW", 60)),
    src("map", "map", big("MAP", 200)),
  ];
  const sizes = (budget: number) => {
    const p = buildPackage(question, sources, { id: "b", level: "normal", maxTokens: budget });
    return { p, by: Object.fromEntries(p.parts.map((x) => [x.kind, x])) };
  };
  // knapp drüber: nur die Projektkarte wird gekürzt
  const full = buildPackage(question, sources, { id: "b", level: "normal", maxTokens: 1e9 }).totalTokens;
  let { p, by } = sizes(full - 500);
  assert.ok(by.map.truncated && !by.import.truncated && !by.diff.truncated && !by.openFile.truncated);
  assert.ok(p.totalTokens <= full - 500);
  assert.match(p.text, /\[… truncated by Levity/);
  // viel weniger: Karte weg, Importe weg, … offene Datei zuletzt
  ({ p, by } = sizes(full - 7600));
  assert.ok(by.map.dropped && by.import.truncated);
  assert.ok(!by.openFile.truncated);
  ({ p, by } = sizes(3000));
  assert.ok(by.map.dropped && by.import.dropped && by.diff.dropped && by.knowledge.dropped);
  // Frage und Auswahl bleiben vollständig, auch wenn das Budget dann nicht reicht
  assert.ok(p.text.includes(question));
  assert.ok(p.text.includes(selection));
  assert.equal(by.selection.truncated, false);
  ({ p } = sizes(1000));
  assert.equal(p.overBudget, true, "over budget is reported, not hidden");
  // "Groß" warnt nur
  const large = buildPackage(question, sources, { id: "b", level: "large", maxTokens: 3000 });
  assert.equal(large.overBudget, true);
  assert.ok(large.parts.every((x) => !x.truncated));
  assert.equal(estimateTokens("abcd"), 1);
});

test("package: fences survive code with backticks; marker-like lines in data stay inside the data block", () => {
  assert.equal(fenceFor("no ticks"), "```");
  assert.equal(fenceFor("a ```` b"), "`````");
  const code = "const s = `x`;\n```\n@@END\n@@LEVITY ffff\n";
  const p = buildPackage("q", [src("question", "question", "q"), src("file:a.ts", "openFile", code, "a.ts")], { id: "id1", level: "normal", maxTokens: 15000 });
  assert.match(p.text, /````\nconst s = `x`;\n```\n@@END\n@@LEVITY ffff\n\n````/);
  // Liegt das Paket noch in der Zwischenablage, wird es als Paket erkannt – nicht als Antwort
  assert.equal(parseAnswer(p.text, { knownIds: ["id1"] }).status, "package");
});

// ---------- .gitignore und Ausschlüsse ----------

test("gitignore: patterns, negation, directories, anchoring, nested files", () => {
  const ig = new GitIgnore();
  ig.add("# comment\n*.log\n!keep.log\n/build\ncache/\ndocs/**/*.tmp\n**/secret-*\n");
  ig.add("*.gen.ts\n", "src/sub");
  assert.ok(ig.ignores("a.log"));
  assert.ok(ig.ignores("deep/x/a.log"));
  assert.ok(!ig.ignores("keep.log"));
  assert.ok(ig.ignores("build/out.js"), "anchored directory and everything under it");
  assert.ok(!ig.ignores("src/build/x.ts"), "/build is anchored to the root");
  assert.ok(ig.ignores("a/cache/x.ts"));
  assert.ok(!ig.ignores("cache"), "cache/ only matches directories");
  assert.ok(ig.ignores("docs/a/b/c.tmp"));
  assert.ok(ig.ignores("x/secret-notes.md"));
  assert.ok(ig.ignores("src/sub/a.gen.ts"));
  assert.ok(!ig.ignores("src/a.gen.ts"), "nested .gitignore only applies below its folder");
  assert.ok(isExcludedPath("node_modules/x/index.js"));
  assert.ok(isExcludedPath("package-lock.json"));
  assert.ok(isExcludedPath("img/logo.png"));
  assert.ok(isExcludedPath("dist/app.js"));
  assert.ok(!isExcludedPath("src/app.ts"));
});

test("scanProject: skips node_modules, lockfiles, binaries, secret files, gitignored files and symlinks", () => {
  const root = mkTmp();
  write(root, ".gitignore", "*.log\ngenerated/\n");
  write(root, "src/a.ts", "export const a = 1;");
  write(root, "src/b.py", "x = 1");
  write(root, "node_modules/lib/index.js", "x");
  write(root, "package-lock.json", "{}");
  write(root, "logo.png", "\u0000PNG");
  write(root, ".env", "API_KEY=abc");
  write(root, "app.log", "log");
  write(root, "generated/x.ts", "x");
  write(root, "sub/.gitignore", "local.txt\n");
  write(root, "sub/local.txt", "x");
  write(root, "sub/kept.txt", "x");
  const outside = mkTmp();
  write(outside, "leak.ts", "secret");
  try { fs.symlinkSync(outside, path.join(root, "link"), "junction"); } catch { /* ohne Rechte: Teil überspringen */ }
  const s = scanProject(root);
  assert.deepEqual(s.files.map((f) => f.rel).sort(), [".gitignore", "src/a.ts", "src/b.py", "sub/.gitignore", "sub/kept.txt"]);
  assert.match(renderTree(s.files), /src\/\n  a\.ts\n  b\.py/);
});

// ---------- Geheimnisse ----------

test("secrets: typical secrets are found and redacted; the user can lift single redactions", () => {
  const text = [
    "const aws = 'AKIAIOSFODNN7EXAMPLE';",
    "const google = \"AIzaSyD-1234567890abcdefghijklmnopqrstu\";",
    "const gh = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';",
    "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----",
    "DATABASE_URL=postgres://admin:S3cr3t!pw@db.example.com:5432/app",
    "Server=db;User Id=sa;Password=Hunter2024;",
    "API_TOKEN=4f9a8b7c6d5e4f3a2b1c",
    "const password = \"correct-horse-42\";",
    "auth: eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
    "openai = 'sk-proj-abcdefghijklmnopqrstuvwxyz123456'",
  ].join("\n");
  const f = scanSecrets(text, "file:a.ts");
  const kinds = f.map((x) => x.kind);
  for (const k of ["AWS access key", "Google API key", "GitHub token", "private key", "password in connection string", "secret value", "JSON Web Token", "API key"]) {
    assert.ok(kinds.includes(k), `found ${k}`);
  }
  assert.ok(f.length >= 10, `all ten found (${f.length})`);
  const red = redactSecrets(text, f);
  for (const s of ["AKIAIOSFODNN7EXAMPLE", "AIzaSyD-1234", "ghp_abc", "MIIEowIBAAKCAQEA", "S3cr3t!pw", "Hunter2024", "4f9a8b7c6d5e4f3a2b1c", "correct-horse-42", "eyJhbGci", "sk-proj-"]) {
    assert.ok(!red.includes(s), `redacted ${s}`);
  }
  assert.match(red, /postgres:\/\/admin:\[REDACTED password in connection string\]@db/);
  assert.ok(f.every((x) => !x.sample.includes("IOSFODNN7")), "samples never show the whole value");
  // einzeln freigeben
  const aws = f.find((x) => x.kind === "AWS access key")!;
  const partly = redactSecrets(text, f, new Set([aws.id]));
  assert.ok(partly.includes("AKIAIOSFODNN7EXAMPLE"));
  assert.ok(!partly.includes("ghp_abc"));
  assert.equal(scanSecrets(text, "file:a.ts")[0].id, f[0].id, "ids are stable across rebuilds");
});

test("secrets: no false alarms on ordinary code and placeholders", () => {
  const code = [
    "function login(password: string, token?: string) {}",
    "const token = getToken();",
    "const apiKey = process.env.API_KEY;",
    "\"password\": \"${DB_PASSWORD}\",",
    "const tokenType = \"Bearer\";",
    "password = \"changeme\"",
    "if (secret === '') return;",
    "API_KEY=your-api-key-here",
    "DB_PASSWORD=${PASSWORD}",
    "const url = 'https://example.com/path?x=1';",
    "const conn = 'postgres://user@localhost/db';",
    "label: 'Password'",
    "const s = \"skipped-items-count\";",
  ].join("\n");
  assert.deepEqual(scanSecrets(code).map((f) => `${f.kind}@${f.line}`), []);
});

test("secrets: secret files are never included", () => {
  for (const p of [".env", ".env.local", "config/.env.production", "id_rsa", "certs/server.pem", "tls.key", "credentials.json", ".aws/credentials", "home/.ssh/config", "service-account-prod.json", "terraform.tfvars", ".npmrc"]) {
    assert.ok(isSecretPath(p), p);
  }
  for (const p of ["src/env.ts", "environment.md", "keys.ts", "src/secretSanta.ts", "token.py", "README.md"]) assert.ok(!isSecretPath(p), p);
});

// ---------- Antwort einlesen ----------

const answer = (id: string, body: string, fence = true) => `${fence ? "````\n" : ""}@@LEVITY ${id}\n${body}${fence ? "\n````" : ""}`;

test("answer: valid answer with edits and NEED, with or without fences, CRLF", () => {
  const body = "@@ANSWER\nUse `trim()`:\n```ts\nx.trim()\n```\n@@EDIT src/a.ts\n@@SEARCH\nconst a = 1;\n@@REPLACE\nconst a = 2;\n@@NEED src/b.ts\n@@END";
  for (const raw of [answer("abc", body), answer("abc", body, false), answer("abc", body).replace(/\n/g, "\r\n"), `Here you go:\n\n${answer("abc", body)}\n\nAnything else?`]) {
    const r = parseAnswer(raw, { knownIds: ["abc"] });
    assert.equal(r.status, "ok", raw.slice(0, 30));
    if (r.status !== "ok") continue;
    assert.equal(r.answer, "Use `trim()`:\n```ts\nx.trim()\n```");
    assert.deepEqual(r.edits, [{ path: "src/a.ts", search: "const a = 1;", replace: "const a = 2;", problem: undefined }]);
    assert.deepEqual(r.needs, ["src/b.ts"]);
  }
});

test("answer: incomplete, foreign, plain, empty and package in the clipboard", () => {
  const inc = parseAnswer("````\n@@LEVITY abc\n@@ANSWER\nhalf an answer\n@@EDIT a.ts\n@@SEARCH\nx\n````", { knownIds: ["abc"] });
  assert.equal(inc.status, "incomplete");
  assert.equal(inc.status === "incomplete" && inc.complete, false);
  const foreign = parseAnswer(answer("zzz", "@@ANSWER\nhi\n@@END"), { knownIds: ["abc"] });
  assert.deepEqual([foreign.status, foreign.status === "foreign" && foreign.id], ["foreign", "zzz"]);
  const plain = parseAnswer("```\nJust some text without markers.\n```", { knownIds: ["abc"] });
  assert.deepEqual(plain, { status: "plain", text: "Just some text without markers." });
  assert.deepEqual(parseAnswer("  \n ", { knownIds: [] }), { status: "empty" });
  assert.equal(parseAnswer("same text", { knownIds: [], packageText: "same text\r\n" }).status, "package");
});

test("answer: marker-like lines inside code don't break parsing (@@@ escape, last @@END wins)", () => {
  const body = "@@ANSWER\nSee below\n@@EDIT notes.md\n@@SEARCH\n@@@END of section\n@@REPLACE\n@@@END of section\n@@@SEARCH again\n@@END";
  const r = parseAnswer(answer("abc", body), { knownIds: ["abc"] });
  assert.equal(r.status, "ok");
  if (r.status !== "ok") return;
  assert.deepEqual(r.edits[0], { path: "notes.md", search: "@@END of section", replace: "@@END of section\n@@SEARCH again", problem: undefined });
  // unvollständige Änderung (kein @@REPLACE) wird markiert, nicht angeboten
  const bad = parseAnswer(answer("abc", "@@ANSWER\nx\n@@EDIT a.ts\n@@SEARCH\nfoo\n@@END"), { knownIds: ["abc"] });
  assert.equal(bad.status === "ok" && bad.edits[0].problem, "missing @@REPLACE");
  // höchstens 5 NEED
  const many = parseAnswer(answer("abc", "@@ANSWER\nx\n" + Array.from({ length: 8 }, (_, i) => `@@NEED f${i}.ts`).join("\n") + "\n@@END"), { knownIds: ["abc"] });
  assert.equal(many.status === "ok" && many.needs.length, MAX_NEEDS);
});

// ---------- Pfade und Änderungen ----------

test("edit paths: only relative paths inside the project (Windows and POSIX forms)", () => {
  assert.deepEqual(checkEditPath("src/a.ts"), { ok: true, rel: "src/a.ts" });
  assert.deepEqual(checkEditPath("src\\sub\\a.ts"), { ok: true, rel: "src/sub/a.ts" });
  assert.deepEqual(checkEditPath("./src/a.ts"), { ok: true, rel: "src/a.ts" });
  for (const bad of ["", "/etc/passwd", "C:\\Windows\\x.ts", "C:/x.ts", "c:x.ts", "\\\\server\\share\\a.ts", "//server/share/a.ts", "../x.ts",
    "src/../../x.ts", "src\\..\\x.ts", ".git/config", "a/.GIT/hooks/pre-commit", "~/x.ts", "a.txt:stream", "src/", "con?.ts", "file:///x.ts"]) {
    assert.equal(checkEditPath(bad).ok, false, bad);
  }
});

test("edit paths: symbolic links out of the project are refused, new files inside are fine", () => {
  const root = mkTmp();
  write(root, "src/a.ts", "x");
  const outside = mkTmp();
  write(outside, "x.ts", "y");
  assert.equal(resolveInside(root, "src/a.ts").ok, true);
  const nf = resolveInside(root, "src/new/deep.ts");
  assert.ok(nf.ok && !nf.exists);
  let linked = false;
  try { fs.symlinkSync(outside, path.join(root, "out"), "junction"); linked = true; } catch { /* ohne Rechte */ }
  if (linked) {
    assert.equal(resolveInside(root, "out/x.ts").ok, false);
    assert.equal(resolveInside(root, "out/new.ts").ok, false);
  }
});

test("planEdits: SEARCH zero / once / several times, new files, CRLF kept, sequential edits", () => {
  const files: Record<string, string> = {
    "a.ts": "const a = 1;\nconst b = 2;\n",
    "dup.ts": "x();\nx();\n",
    "win.ts": "line1\r\nline2\r\n",
  };
  const read = (rel: string) => files[rel];
  const { plans, invalid } = planEdits([
    { path: "a.ts", search: "const a = 1;", replace: "const a = 10;" },
    { path: "a.ts", search: "const b = 2;", replace: "const b = 20;" },
    { path: "a.ts", search: "missing", replace: "y" },
    { path: "dup.ts", search: "x();", replace: "y();" },
    { path: "win.ts", search: "line1\nline2", replace: "LINE1\nLINE2" },
    { path: "new/file.ts", search: "", replace: "export {};" },
    { path: "a.ts", search: "", replace: "overwrite" },
    { path: "gone.ts", search: "x", replace: "y" },
    { path: "../evil.ts", search: "", replace: "x" },
    { path: ".env", search: "", replace: "x" },
  ], read, (rel) => (rel === ".env" ? "files with secrets are never changed" : undefined));
  const by = Object.fromEntries(plans.map((p) => [p.rel, p]));
  assert.equal(by["a.ts"].after, "const a = 10;\nconst b = 20;\n");
  assert.equal(by["a.ts"].applied, 2);
  assert.deepEqual(by["a.ts"].rejected.map((r) => r.reason), ["SEARCH text not found in the file", "empty SEARCH only creates new files, but this file already exists"]);
  assert.equal(by["dup.ts"].applied, 0);
  assert.equal(by["dup.ts"].rejected[0].reason, "SEARCH text found 2 times – it must be unique");
  assert.equal(by["win.ts"].after, "LINE1\r\nLINE2\r\n");
  assert.deepEqual([by["new/file.ts"].isNew, by["new/file.ts"].before, by["new/file.ts"].after], [true, null, "export {};\n"]);
  assert.equal(by["gone.ts"].rejected[0].reason, "the file does not exist");
  assert.deepEqual(invalid.map((i) => i.reason), ["'..' is not allowed in paths", "files with secrets are never changed"]);
});

// ---------- Browser ----------

function browserMock(commands: string[], failExecute = false) {
  const calls: Array<[string, unknown]> = [];
  const deps: BrowserDeps = {
    commands: async () => commands,
    execute: async (c, a) => { calls.push([c, a]); if (failExecute) throw new Error("nope"); },
    openExternal: async (u) => { calls.push(["external", u]); return true; },
  };
  return { deps, calls };
}

test("browser: integrated browser beside the editor; fallback to the normal browser when the command is missing or fails", async () => {
  let m = browserMock([BROWSER_OPEN]);
  assert.equal(await openGemini(m.deps, { openIn: "integrated", followUp: false }), "integrated");
  assert.deepEqual(m.calls, [[BROWSER_OPEN, { url: GEMINI_URL, openToSide: true, reuseUrlFilter: GEMINI_FILTER }]]);
  m = browserMock(["other.command"]);
  assert.equal(await openGemini(m.deps, { openIn: "integrated", followUp: false }), "external");
  assert.deepEqual(m.calls, [["external", GEMINI_URL]]);
  m = browserMock([BROWSER_OPEN], true);
  assert.equal(await openGemini(m.deps, { openIn: "integrated", followUp: false }), "external");
  m = browserMock([BROWSER_OPEN]);
  assert.equal(await openGemini(m.deps, { openIn: "external", followUp: false }), "external");
  assert.deepEqual(m.calls, [["external", GEMINI_URL]]);
});

test("browser: follow-up questions never reload Gemini – bring the open tab forward or ask the user to switch", async () => {
  let m = browserMock([BROWSER_OPEN]);
  assert.equal(await openGemini(m.deps, { openIn: "integrated", followUp: true, tabOpen: true }), "focused");
  assert.deepEqual(m.calls, [[BROWSER_OPEN, { reuseUrlFilter: GEMINI_FILTER, openToSide: true }]], "no url → no navigation");
  m = browserMock([BROWSER_OPEN]);
  assert.equal(await openGemini(m.deps, { openIn: "integrated", followUp: true, tabOpen: false }), "switch");
  assert.deepEqual(m.calls, []);
  m = browserMock([]);
  assert.equal(await openGemini(m.deps, { openIn: "external", followUp: true, tabOpen: true }), "switch");
  assert.deepEqual(m.calls, []);
});

test("browser: app window mode is default, falls back to external browser, and never opens a duplicate on follow-up", async () => {
  assert.equal(openInSetting(undefined), "app");
  assert.equal(openInSetting("app"), "app");
  assert.equal(openInSetting("external"), "external");
  assert.equal(openInSetting("integrated"), "integrated");

  const calls: unknown[] = [];
  const okDeps: BrowserDeps = {
    commands: async () => [BROWSER_OPEN],
    execute: async (c, a) => { calls.push([c, a]); },
    openExternal: async (u) => { calls.push(["external", u]); return true; },
    openApp: async (u) => { calls.push(["app", u]); return true; },
  };
  assert.equal(await openGemini(okDeps, { openIn: "app", followUp: false }), "app");
  assert.deepEqual(calls, [["app", GEMINI_URL]]);

  calls.length = 0;
  assert.equal(await openGemini(okDeps, { openIn: "app", followUp: true, tabOpen: true }), "switch");
  assert.deepEqual(calls, []);

  calls.length = 0;
  const failAppDeps: BrowserDeps = { ...okDeps, openApp: async () => false };
  assert.equal(await openGemini(failAppDeps, { openIn: "app", followUp: false }), "external");
  assert.deepEqual(calls, [["external", GEMINI_URL]]);

  calls.length = 0;
  const noAppDeps: BrowserDeps = { ...okDeps, openApp: undefined };
  assert.equal(await openGemini(noAppDeps, { openIn: "app", followUp: false }), "external");
  assert.deepEqual(calls, [["external", GEMINI_URL]]);

  const win = appLaunchCandidates(GEMINI_URL, "win32", { ProgramFiles: "C:\\Program Files" });
  assert.equal(win[0].cmd, "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe");
  assert.deepEqual(win[0].args, [`--app=${GEMINI_URL}`]);
  assert.ok(win.some((c) => c.cmd.endsWith("msedge.exe")));

  const mac = appLaunchCandidates(GEMINI_URL, "darwin", { HOME: "/Users/dev" });
  assert.equal(mac[0].cmd, "open");
  assert.deepEqual(mac[0].args, ["-na", "/Applications/Google Chrome.app", "--args", `--app=${GEMINI_URL}`]);

  const linux = appLaunchCandidates(GEMINI_URL, "linux", {});
  assert.equal(linux[0].cmd, "google-chrome");
  assert.deepEqual(linux[0].args, [`--app=${GEMINI_URL}`]);

  // follow-up focuses existing app window when focusApp succeeds
  let focused = 0;
  const focusDeps: BrowserDeps = { ...okDeps, focusApp: async () => { focused++; return true; } };
  assert.equal(await openGemini(focusDeps, { openIn: "app", followUp: true }), "focused");
  assert.equal(focused, 1);
  const missFocusDeps: BrowserDeps = { ...okDeps, focusApp: async () => false };
  assert.equal(await openGemini(missFocusDeps, { openIn: "app", followUp: true }), "switch");
});

test("windowDock: right drawer geometry and script builders", () => {
  const drawer = computeDrawerRect({ x: 100, y: 0, width: 1920, height: 1040 })!;
  assert.equal(drawer.x + drawer.width, 2020);
  assert.equal(drawer.height, 1040);
  assert.ok(drawer.width >= 420);
  assert.equal(computeDrawerRect({ x: 0, y: 0, width: 400, height: 300 }), undefined);

  const ps = buildWindowsDrawerScript({ focusOnly: false, waitMs: 3000 });
  assert.match(ps, /SetWindowPos/);
  assert.match(ps, /\$focusOnly = \$false/);
  assert.match(ps, /\$newWindow = \$false/);
  assert.match(buildWindowsDrawerScript({ focusOnly: false, newWindow: true }), /\$newWindow = \$true/);
  const mac = buildMacDrawerScript({ focusOnly: true });
  assert.match(mac, /set focusOnly to true/);
});

test("agentsFileStatus and smart AGENTS.md handoff hints stay opt-in and token-aware", async () => {
  const root = mkTmp();
  assert.deepEqual(agentsFileStatus(root), { tokens: 0 });
  const fx = sessionFixture(root);
  const a = write(root, "src/a.ts", "export const a = 1;\n");
  const pMissing = await fx.session.prepare({ question: "q?", openFile: a });
  assert.deepEqual(pMissing.agentsMd, { state: "missing" });

  write(root, "AGENTS.md", "# Rules\n- Keep it lean.\n");
  const pLean = await fx.session.prepare({ question: "q?", openFile: a });
  assert.equal(pLean.agentsMd, undefined);

  write(root, "AGENTS.md", "rule line ".repeat(KNOWLEDGE_WARN_TOKENS + 100));
  const pLarge = await fx.session.prepare({ question: "q?", openFile: a });
  assert.equal(pLarge.agentsMd?.state, "large");
  assert.equal(pLarge.agentsMd?.file, "AGENTS.md");
  assert.ok((pLarge.agentsMd?.tokens ?? 0) > KNOWLEDGE_WARN_TOKENS);

  // Checkbox defaults to off: standard briefing must NOT ask to edit AGENTS.md
  await fx.session.copy(pLarge.id);
  fx.clipboard = answer(pLarge.id, "@@ANSWER\nPlan ready.\n@@END");
  const pasted = await fx.session.paste();
  assert.equal(pasted.kind, "answer");
  const briefDefault = fx.session.toAgyText(pasted.answer.answerId, { brief: true })!;
  assert.ok(!briefDefault.includes("AGENTS.md"));
  const briefWithAgents = fx.session.toAgyText(pasted.answer.answerId, { brief: true, updateAgents: true })!;
  assert.match(briefWithAgents, /Only if lasting architecture, commands, or project rules changed/);
});

// ---------- Kontext, Importe, Symbole ----------

test("context: imports one level, knowledge, problems and diff of the involved files; secrets and ignored files stay out", async () => {
  const root = mkTmp();
  write(root, ".gitignore", "secret-notes.ts\n");
  const main = write(root, "src/main.ts", "import { util } from './util';\nimport type { T } from \"./types.js\";\nimport fs from 'node:fs';\nexport const run = () => util();\n");
  write(root, "src/util.ts", "import { deep } from './deep';\nexport const util = () => deep();\n");
  write(root, "src/deep.ts", "export const deep = () => 1;\n");
  write(root, "src/types.ts", "export type T = string;\n");
  write(root, "AGENTS.md", "# Rules\nUse tabs.\n");
  write(root, "README.md", "# Readme\n");
  write(root, "package.json", JSON.stringify({ name: "demo", scripts: { test: "node --test" }, devDependencies: { typescript: "^5" } }));
  const env = write(root, ".env", "KEY=1");
  const ignored = write(root, "secret-notes.ts", "x");
  const deps: ContextDeps = {
    readText: (abs) => { try { return fs.readFileSync(abs, "utf8"); } catch { return undefined; } },
    problems: (abs) => (abs === main ? [{ line: 4, severity: "error", message: "Cannot find name 'util'" }] : []),
    gitDiff: async (_root, rels) => `diff --git a/${rels[0]} b/${rels[0]}\n+changed`,
    symbols: async (abs) => (abs === main ? ["function run"] : []),
  };
  const { parts, skipped } = await collectSources({ root, question: "why?", openFile: main, mentions: [env, ignored] }, deps);
  const keys = parts.map((p) => `${p.kind}:${p.rel ?? p.key}`);
  assert.deepEqual(keys, ["question:question", "openFile:src/main.ts", "import:src/util.ts", "import:src/types.ts", "problems:problems", "diff:diff", "knowledge:AGENTS.md", "map:map"]);
  assert.ok(!keys.some((k) => k.includes("deep")), "only one level of imports");
  assert.deepEqual(skipped.map((s) => s.label).sort(), [".env", "secret-notes.ts"]);
  const map = parts.find((p) => p.kind === "map")!.text;
  assert.match(map, /package\.json:\n  name: demo\n  frameworks\/tools: TypeScript \^5\n  scripts: test = node --test/);
  assert.match(map, /src\/main\.ts: function run/);
  assert.match(parts.find((p) => p.kind === "problems")!.text, /src\/main\.ts:4 error: Cannot find name/);
  // ohne offenen Ordner und ohne Git geht es trotzdem
  const noRoot = await collectSources({ question: "q", openFile: main, selection: { startLine: 1, endLine: 1, text: "x" } }, { ...deps, gitDiff: async () => undefined });
  assert.deepEqual(noRoot.parts.map((p) => p.kind), ["question", "selection", "openFile", "problems"]);
});

test("project knowledge: AGENTS.md, then GEMINI.md, then the start of the README (about one page)", () => {
  const a = mkTmp();
  write(a, "GEMINI.md", "gemini");
  write(a, "README.md", "readme");
  assert.equal(projectKnowledge(a)?.file, "GEMINI.md");
  write(a, "AGENTS.md", "agents");
  assert.equal(projectKnowledge(a)?.file, "AGENTS.md");
  const b = mkTmp();
  write(b, "readme.md", `${"word ".repeat(400)}\n`.repeat(10));
  const k = projectKnowledge(b)!;
  assert.ok(k.truncated && k.text.length <= 3500);
  assert.equal(projectKnowledge(mkTmp()), undefined);
});

test("directImports: TS/JS (relative, .js→.ts, index) and Python (relative and package imports)", () => {
  const set = new Set(["src/a.ts", "src/b.tsx", "src/lib/index.ts", "src/c.ts", "pkg/mod.py", "pkg/__init__.py", "pkg/sibling.py"]);
  const has = (r: string) => set.has(r);
  assert.deepEqual(directImports("src/main.ts", "import a from './a';\nimport { B } from './b';\nexport * from './lib';\nconst c = require('./c.js');\nimport x from 'react';\nimport y from '../../outside';", has),
    ["src/a.ts", "src/b.tsx", "src/lib/index.ts", "src/c.ts"]);
  assert.deepEqual(directImports("pkg/main.py", "from . import sibling\nimport pkg.mod\nimport os\n", has), ["pkg/sibling.py", "pkg/mod.py"]);
});

test("symbols: flattened names and a cache by modification time with a time limit", async () => {
  assert.deepEqual(flattenSymbols([
    { name: "Parser", kind: 4, children: [{ name: "parse", kind: 5 }, { name: "x", kind: 7 }] },
    { name: "helper", kind: 11 },
    { name: "CONST", kind: 13 },
  ]), ["class Parser", "Parser.parse", "function helper"]);
  let calls = 0;
  let mtime = 1;
  const cache = new SymbolCache(async () => { calls++; return [{ name: "f", kind: 11 }]; }, () => mtime, 50);
  assert.deepEqual(await cache.get("/a.ts"), ["function f"]);
  await cache.get("/a.ts");
  assert.equal(calls, 1);
  mtime = 2;
  await cache.get("/a.ts");
  assert.equal(calls, 2);
  const slow = new SymbolCache(() => new Promise(() => {}), () => 1, 20);
  assert.deepEqual(await slow.get("/b.ts"), [], "time limit → no symbols");
});

// ---------- Ablauf je Chat: Folgepakete, NEED-Runden, kein agy ----------

function sessionFixture(root: string) {
  let clipboard = "";
  const browser = browserMock([BROWSER_OPEN]);
  let tabOpen = false;
  const deps: HandoffDeps = {
    root: () => root,
    readText: (abs) => { try { return fs.readFileSync(abs, "utf8"); } catch { return undefined; } },
    problems: () => [],
    gitDiff: async () => undefined,
    symbols: async () => [],
    maxTokens: () => 15000,
    writeClipboard: async (t) => { clipboard = t; },
    readClipboard: async () => clipboard,
    browser: browser.deps,
    openIn: () => "integrated",
    geminiTabOpen: () => tabOpen,
  };
  return {
    session: new HandoffSession(deps),
    browser,
    get clipboard() { return clipboard; },
    set clipboard(v: string) { clipboard = v; },
    setTab(v: boolean) { tabOpen = v; },
  };
}

test("session: follow-ups send only new and changed parts – but only after the answer was taken over", async () => {
  const root = mkTmp();
  const a = write(root, "src/a.ts", "export const a = 1;\n");
  const b = write(root, "src/b.ts", "export const b = 1;\n");
  const fx = sessionFixture(root);
  const p1 = await fx.session.prepare({ question: "first?", openFile: a, mentions: [b] });
  assert.equal(p1.canFollowUp, false);
  const c1 = await fx.session.copy(p1.id);
  assert.equal(c1?.how, "integrated");
  assert.equal(c1?.followUp, false);
  assert.ok((c1?.tokens ?? 0) > 0);
  assert.match(fx.clipboard, /export const a = 1;/);
  assert.equal((await fx.session.paste()).kind, "package", "the package itself is still in the clipboard");
  // Vor der Übernahme gilt nichts als bekannt
  const early = await fx.session.prepare({ question: "second?", openFile: a, mentions: [b] });
  assert.ok(early.parts.every((x) => !x.known));
  fx.session.cancel(early.id);
  fx.clipboard = answer(p1.id, "@@ANSWER\nfine\n@@END");
  const r1 = await fx.session.paste();
  assert.equal(r1.kind === "answer" && r1.answer.status, "ok");
  assert.ok(fx.session.knownCount > 0);
  // Folgefrage: b geändert, a unverändert
  fs.writeFileSync(b, "export const b = 2;\n");
  fx.setTab(true);
  const p2 = await fx.session.prepare({ question: "second?", openFile: a, mentions: [b] });
  assert.equal(p2.canFollowUp, true);
  const byRel = Object.fromEntries(p2.parts.map((x) => [x.label, x]));
  assert.equal(byRel["src/a.ts"].known, true);
  assert.equal(byRel["src/b.ts"].known, false);
  assert.equal(byRel["Project map"]?.known, true);
  const c2 = await fx.session.copy(p2.id);
  assert.equal(c2?.how, "focused");
  assert.equal(c2?.followUp, true);
  assert.ok((c2?.tokens ?? 0) > 0);
  assert.ok(!fx.clipboard.includes("export const a = 1;"), "unchanged file not repeated");
  assert.match(fx.clipboard, /export const b = 2;/);
  assert.match(fx.clipboard, /Already shared earlier in this conversation and unchanged[^\n]*src\/a\.ts/);
  assert.match(fx.clipboard, /@@LEVITY [0-9a-f]+/, "the answer format is repeated every time");
  // Neuer Gemini-Chat: wieder alles
  fx.clipboard = answer(p2.id, "@@ANSWER\nok\n@@END");
  await fx.session.paste();
  const p3 = await fx.session.prepare({ question: "third?", openFile: a });
  const p3b = await fx.session.update(p3.id, { newChat: true });
  assert.ok(p3b!.parts.every((x) => !x.known));
  const c3 = await fx.session.copy(p3.id);
  assert.equal(c3?.how, "integrated");
  assert.equal(c3?.followUp, false);
  assert.match(fx.clipboard, /export const a = 1;/);
});

test("session: NEED rounds pack only the requested files; the second request suggests agy", async () => {
  const root = mkTmp();
  const a = write(root, "src/a.ts", "import './b';\n");
  write(root, "src/b.ts", "export const b = 1;\n");
  write(root, "src/c.ts", "export const c = 1;\n");
  write(root, ".env", "API_KEY=abcdef123456");
  const fx = sessionFixture(root);
  const p1 = await fx.session.prepare({ question: "q?", openFile: a });
  await fx.session.copy(p1.id);
  fx.clipboard = answer(p1.id, "@@ANSWER\nneed more\n@@NEED src/c.ts\n@@NEED .env\n@@NEED ../outside.ts\n@@END");
  const r1 = await fx.session.paste();
  assert.ok(r1.kind === "answer");
  if (r1.kind !== "answer") return;
  assert.deepEqual(r1.answer.needs, ["src/c.ts", ".env", "../outside.ts"]);
  assert.equal(r1.answer.suggestAgy, false);
  const n1 = (await fx.session.prepareNeed(r1.answer.answerId))!;
  assert.equal(n1.needRound, 1);
  assert.deepEqual(n1.parts.map((x) => `${x.kind}:${x.label}`), ["need:src/c.ts"]);
  assert.deepEqual(n1.skipped.map((s) => s.label).sort(), ["../outside.ts", ".env"].sort());
  await fx.session.copy(n1.id);
  assert.match(fx.clipboard, /The files you asked for with @@NEED are included below/);
  assert.match(fx.clipboard, /## Question\nq\?/);
  fx.clipboard = answer(n1.id, "@@ANSWER\nstill need\n@@NEED src/b.ts\n@@END");
  const r2 = await fx.session.paste();
  assert.ok(r2.kind === "answer" && r2.answer.suggestAgy, "second request → suggest agy");
});

test("session: edits are planned against the current file, foreign ids need confirmation, pass to agy", async () => {
  const root = mkTmp();
  const a = write(root, "src/a.ts", "const a = 1;\n");
  const fx = sessionFixture(root);
  const p = await fx.session.prepare({ question: "fix", openFile: a });
  await fx.session.copy(p.id);
  fx.clipboard = answer(p.id, "@@ANSWER\nchange it\n@@EDIT src/a.ts\n@@SEARCH\nconst a = 1;\n@@REPLACE\nconst a = 2;\n@@EDIT C:\\Windows\\evil.ts\n@@SEARCH\n\n@@REPLACE\nx\n@@END");
  const r = await fx.session.paste();
  assert.ok(r.kind === "answer");
  if (r.kind !== "answer") return;
  assert.deepEqual(r.answer.edits.map((e) => [e.path, e.ok]), [["src/a.ts", true], ["C:\\Windows\\evil.ts", false]]);
  const plan = fx.session.planFile(r.answer.answerId, "src/a.ts");
  assert.equal(plan.plan?.after, "const a = 2;\n");
  assert.equal(fs.readFileSync(a, "utf8"), "const a = 1;\n", "nothing is written without confirmation");
  fs.writeFileSync(a, "const a = 5;\n");
  assert.equal(fx.session.planFile(r.answer.answerId, "src/a.ts").reason, "SEARCH text not found in the file");
  assert.match(fx.session.toAgyText(r.answer.answerId)!, /^fix\n\nGemini \(Web\) handoff:\n\nchange it/);
  assert.match(fx.session.toAgyText(r.answer.answerId, { brief: true })!, /Goal: fix[\s\S]*change it[\s\S]*Implement this cleanly/);
  // fremde id: erst nachfragen
  fx.clipboard = answer("deadbeef", "@@ANSWER\nother\n@@END");
  assert.deepEqual(await fx.session.paste(), { kind: "foreign", id: "deadbeef" });
  const forced = await fx.session.paste(true);
  assert.equal(forced.kind === "answer" && forced.answer.status, "foreign");
  // ohne Marken: normale Textantwort
  fx.clipboard = "Just text.";
  const plain = await fx.session.paste();
  assert.equal(plain.kind === "answer" && plain.answer.status, "plain");
});

test("the handoff never starts an agy process and never sends a prompt", async () => {
  const spawned: string[] = [];
  const orig = { spawn: cp.spawn, execFile: cp.execFile, exec: cp.exec, fork: cp.fork, execSync: cp.execSync, execFileSync: cp.execFileSync, spawnSync: cp.spawnSync };
  const trap = (name: string) => ((...args: unknown[]) => { spawned.push(`${name} ${String(args[0])}`); throw new Error("no processes in the handoff"); }) as never;
  const acp = { start: AcpConnection.prototype.start, request: AcpConnection.prototype.request };
  Object.assign(cp, { spawn: trap("spawn"), execFile: trap("execFile"), exec: trap("exec"), fork: trap("fork"), execSync: trap("execSync"), execFileSync: trap("execFileSync"), spawnSync: trap("spawnSync") });
  syncBuiltinESMExports();
  AcpConnection.prototype.start = (() => { spawned.push("acp start"); throw new Error("no agy"); }) as never;
  AcpConnection.prototype.request = (() => { spawned.push("acp request"); throw new Error("no prompt"); }) as never;
  try {
    const root = mkTmp();
    const a = write(root, "src/a.ts", "export const a = 1;\n");
    write(root, "package.json", "{\"name\":\"x\"}");
    const fx = sessionFixture(root);
    const p = await fx.session.prepare({ question: "q", openFile: a, selection: { abs: a, startLine: 1, endLine: 1, text: "export const a = 1;" } });
    await fx.session.update(p.id, { level: "large" });
    await fx.session.copy(p.id);
    fx.clipboard = answer(p.id, "@@ANSWER\nok\n@@EDIT src/a.ts\n@@SEARCH\nexport const a = 1;\n@@REPLACE\nexport const a = 2;\n@@NEED src/a.ts\n@@END");
    const r = await fx.session.paste();
    assert.ok(r.kind === "answer");
    if (r.kind === "answer") {
      fx.session.planFile(r.answer.answerId, "src/a.ts");
      await fx.session.prepareNeed(r.answer.answerId);
    }
  } finally {
    Object.assign(cp, orig);
    syncBuiltinESMExports();
    AcpConnection.prototype.start = acp.start;
    AcpConnection.prototype.request = acp.request;
  }
  assert.deepEqual(spawned, []);
  // und statisch: die Übergabe hängt nicht an agy
  const files = [...fs.readdirSync(path.join(import.meta.dirname, "..", "src", "handoff")).map((f) => path.join("src", "handoff", f)), path.join("src", "views", "geminiHandoff.ts")]
    .filter((f) => fs.existsSync(path.join(import.meta.dirname, "..", f)));
  assert.ok(files.length >= 9);
  for (const f of files) {
    const text = fs.readFileSync(path.join(import.meta.dirname, "..", f), "utf8");
    assert.doesNotMatch(text, /from "\.\.\/(agy|sessions)\//, f);
    assert.doesNotMatch(text, /session\/prompt|AcpConnection/, f);
  }
});

test("handoff: recent chat context is included in normal/large, omitted in question, and redacted for secrets", () => {
  const secret = ["AIza", "SyD9kLmPqR7vXwZ2nBcF4jHtY8uAe3sG5mK"].join("");
  const sources = [
    { key: "question", kind: "question" as const, label: "Question", text: "zu 3. erklär mal genauer" },
    { key: "chat:recent", kind: "chat" as const, label: "Recent chat", text: `Assistant:\n3. Usage Analytics (${secret})` },
  ];
  const normal = buildPackage("zu 3. erklär mal genauer", sources, { id: "c1", level: "normal", maxTokens: 15_000 });
  assert.ok(normal.parts.some((p) => p.kind === "chat"));
  assert.ok(normal.text.includes("### Recent chat context"));
  assert.ok(normal.text.includes("3. Usage Analytics"));
  assert.equal(normal.text.includes(secret), false, "secret in chat context must be redacted");
  assert.ok(normal.parts.find((p) => p.kind === "chat")!.findings.length >= 1);

  const qOnly = buildPackage("zu 3. erklär mal genauer", sources, { id: "c2", level: "question", maxTokens: 15_000 });
  assert.equal(qOnly.parts.some((p) => p.kind === "chat"), false);
});

test("handoff v2: planFile normalizes quoted/backticked paths & newChat clears sent IDs", async () => {
  const root = mkTmp();
  const a = write(root, "src/a.ts", "export const a = 1;\n");
  const fx = sessionFixture(root);

  const p1 = await fx.session.prepare({ question: "edit", openFile: a });
  await fx.session.copy(p1.id);
  fx.clipboard = answer(p1.id, "@@ANSWER\nok\n@@EDIT `src//./a.ts`\n@@SEARCH\nexport const a = 1;\n@@REPLACE\nexport const a = 2;\n@@END");
  const r1 = await fx.session.paste();
  assert.equal(r1.kind, "answer");
  if (r1.kind === "answer") {
    assert.equal(r1.answer.edits[0].ok, true);
    const planned = fx.session.planFile(r1.answer.answerId, "src/a.ts");
    assert.ok(planned.plan && planned.plan.applied === 1);
  }
  assert.ok(fx.session.knownCount > 0);

  // New chat clears both known and sent IDs so old answer cannot re-poison known
  const p2 = await fx.session.prepare({ question: "fresh", openFile: a, newChat: true });
  await fx.session.copy(p2.id);
  assert.equal(fx.session.knownCount, 0);
  fx.clipboard = answer(p1.id, "@@ANSWER\nstale\n@@END");
  const stale = await fx.session.paste();
  assert.equal(stale.kind, "foreign");
  assert.equal(fx.session.knownCount, 0);
});

test("handoff v2: natural chat + /handoff contract, mirror mode, secrets & ignore hardening", async () => {
  // Chat mode allows normal Markdown replies and puts /handoff checkpoint contract in prompt
  const pkg = buildPackage("Warum schlägt der Test fehl?", [src("question", "question", "Warum schlägt der Test fehl?")], {
    id: "chat1234", level: "normal", mode: "chat", maxTokens: 15_000,
  });
  assert.match(pkg.text, /Chat naturally in normal Markdown/);
  assert.match(pkg.text, /\/handoff/);
  assert.match(pkg.text, /Answer in the same language as the Question/);
  assert.match(pkg.text, /Do NOT copy `\[REDACTED \.\.\.\]`/);

  // Answer parser accepts up to 3 leading spaces on markers and @@END
  const indented = parseAnswer("  @@LEVITY id1\n  @@ANSWER\n  ok\n  @@END", { knownIds: ["id1"] });
  assert.equal(indented.status, "ok");
  if (indented.status === "ok") assert.equal(indented.complete, true);

  // Ignore hardening: invalid regex does not crash, uppercase excluded dirs match
  const ig = new GitIgnore();
  assert.doesNotThrow(() => ig.add("[z-a]\n*.log\n"));
  assert.equal(ig.ignores("debug.log"), true);
  assert.equal(isExcludedPath("NODE_MODULES/pkg/index.js"), true);
  assert.equal(isExcludedPath("Package-Lock.json"), true);

  // Secret scanner: fewer false positives & new high-confidence prefixes
  assert.equal(scanSecrets('fetch(url, { credentials: "same-origin" })').length, 0);
  assert.equal(scanSecrets('const msg = { password: "Passwort zurücksetzen" }').length, 0);
  assert.ok(scanSecrets(`token = "${["hf_", "1234567890abcdefghij"].join("")}"`).length >= 1);
  assert.ok(scanSecrets(`Authorization: Bearer ${["eyJhbGciOi", "JIUzI1NiIsInR5cCI6"].join("")}`).length >= 1);

  // Selection inside workspace nested under .docker/ is NOT falsely blocked, while .env still is
  const parent = mkTmp();
  const dockerRoot = path.join(parent, ".docker", "my-app");
  const codeFile = write(dockerRoot, "src/index.ts", "export const ok = true;\n");
  const envFile = write(dockerRoot, ".env", "API_KEY=1234567890\n");
  const res = await collectSources(
    { root: dockerRoot, question: "q", selection: { abs: codeFile, startLine: 1, endLine: 1, text: "export const ok = true;" } },
    { readText: (f) => fs.readFileSync(f, "utf8"), problems: () => [], gitDiff: async () => undefined, symbols: async () => [] },
  );
  assert.ok(res.parts.some((p) => p.kind === "selection"));
  const envRes = await collectSources(
    { root: dockerRoot, question: "q", selection: { abs: envFile, startLine: 1, endLine: 1, text: "API_KEY=1234567890" } },
    { readText: (f) => fs.readFileSync(f, "utf8"), problems: () => [], gitDiff: async () => undefined, symbols: async () => [] },
  );
  assert.equal(envRes.parts.some((p) => p.kind === "selection"), false);
});

test("handoff v2: extractExecutionMirror captures delta results, thoughts, plan, changes & tool errors", () => {
  const items = [
    { kind: "user", id: "u1", text: "old prompt" },
    { kind: "handoffAnswer", id: "ha1" },
    { kind: "user", id: "u2", text: "implement retry" },
    { kind: "thought", id: "t1", text: "Using exponential backoff because rate limits reset in 2s." },
    { kind: "plan", id: "p1", entries: [{ content: "Add retry helper", status: "completed" }, { content: "Add tests", status: "in_progress" }] },
    { kind: "tool", id: "tl1", call: { title: "npm test", status: "failed", content: [{ type: "text", text: "AssertionError: expected 2 to equal 3" }] } },
    { kind: "changes", id: "c1", set: { files: [{ rel: "src/retry.ts", status: "added", added: 24, removed: 0 }] }, undone: [] },
    { kind: "text", id: "tx1", text: "Added retry helper; 1 test still failing." },
  ];
  const m = extractExecutionMirror(items, { sinceItemId: "ha1" });
  assert.equal(m.turnCount, 1);
  assert.ok(!m.summary?.includes("old prompt"));
  assert.match(m.summary ?? "", /Added retry helper/);
  assert.match(m.thoughts ?? "", /exponential backoff/);
  assert.match(m.plan ?? "", /\[x\] Add retry helper/);
  assert.match(m.changes ?? "", /src\/retry\.ts/);
  assert.match(m.toolErrors ?? "", /AssertionError/);
  assert.deepEqual(m.rels, ["src/retry.ts"]);

  const mirrorPkg = buildPackage("Was sollen wir als Nächstes tun?", [
    src("question", "question", "Was sollen wir als Nächstes tun?"),
    { key: "mirror:summary", kind: "summary", label: "Execution result", text: m.summary! },
    { key: "mirror:thoughts", kind: "thoughts", label: "Thoughts & reasoning", text: m.thoughts! },
    { key: "mirror:plan", kind: "plan", label: "Plan status", text: m.plan! },
    { key: "mirror:changes", kind: "changes", label: "Changed files", text: m.changes! },
    { key: "mirror:errors", kind: "toolErrors", label: "Failed tool/test output", text: m.toolErrors! },
  ], { id: "mir12345", level: "normal", mode: "chat", isMirror: true, maxTokens: 15_000 });
  assert.match(mirrorPkg.text, /Update from Levity since your last handoff/);
  assert.match(mirrorPkg.text, /Levity thoughts & reasoning/);
  assert.match(mirrorPkg.text, /Failed tool\/test output/);
});

test("pack: slim mode omits knowledge & map (and their secret findings) while keeping task files", () => {
  const fakeKey = ["AIza", "SyD9kLmPqR7vXwZ2nBcF4jHtY8uAe3sG5mK"].join("");
  const sources = [
    src("question", "question", "Explain foo"),
    src("selection", "selection", "foo()"),
    src("file:src/a.ts", "openFile", "export function foo() { return 1; }", "src/a.ts"),
    src("file:src/b.ts", "need", "export const b = 2;", "src/b.ts"),
    src("knowledge", "knowledge", `# Rules\nkey=${fakeKey}`),
    src("map", "map", `Project map\nkey=${fakeKey}`),
  ];
  const slim = buildPackage("Explain foo", sources, { id: "s1", level: "normal", slim: true, maxTokens: 15_000 });
  assert.equal(slim.slim, true);
  assert.deepEqual(slim.parts.map((p) => p.kind), ["question", "selection", "openFile", "need"]);
  assert.equal(slim.parts.flatMap((p) => p.findings).length, 0, "skipped parts must not trigger secret findings");
  assert.match(slim.text, /Slim handoff: static project knowledge and project map are omitted/);
  assert.equal(slim.text.includes(fakeKey), false);

  // Im NEED-Runden-Modus wird slim nicht als weglassend aktiviert
  const need = buildPackage("Explain foo", sources, { id: "s2", level: "normal", slim: true, needRound: 1, maxTokens: 15_000 });
  assert.equal(need.slim, false);
  assert.ok(need.parts.some((p) => p.kind === "knowledge"));
  assert.ok(need.parts.some((p) => p.kind === "map"));
});

test("session: prepareNeed preserves mode, incomplete answers do not poison known, and maps are capped", async () => {
  const root = mkTmp();
  const a = write(root, "src/a.ts", "export const a = 1;\n");
  const b = write(root, "src/b.ts", "export const b = 2;\n");
  const fx = sessionFixture(root);

  // 1) chat mode stays chat mode across @@NEED
  const pChat = await fx.session.prepare({ question: "discuss?", openFile: a, mode: "chat", slim: true });
  await fx.session.copy(pChat.id);
  fx.clipboard = answer(pChat.id, "@@ANSWER\nneed b\n@@NEED src/b.ts\n@@END");
  const rChat = await fx.session.paste();
  assert.ok(rChat.kind === "answer");
  if (rChat.kind !== "answer") return;
  const needPreview = (await fx.session.prepareNeed(rChat.answer.answerId))!;
  assert.equal(needPreview.mode, "chat", "prepareNeed must preserve chat mode instead of forcing edit");
  assert.equal(needPreview.needRound, 1);

  // 2) incomplete answer must NOT populate known
  const fx2 = sessionFixture(root);
  const pInc = await fx2.session.prepare({ question: "fix?", openFile: a });
  await fx2.session.copy(pInc.id);
  fx2.clipboard = `\`\`\`\n@@LEVITY ${pInc.id}\n@@ANSWER\ncut off`;
  const rInc = await fx2.session.paste();
  assert.ok(rInc.kind === "answer" && rInc.answer.status === "incomplete");
  assert.equal(fx2.session.knownCount, 0, "incomplete answers must not mark parts as known");

  // 3) applicablePaths returns unique ok paths
  const pEd = await fx2.session.prepare({ question: "edit both", openFile: a, mentions: [b] });
  await fx2.session.copy(pEd.id);
  fx2.clipboard = answer(pEd.id, "@@ANSWER\ndone\n@@EDIT src/a.ts\n@@SEARCH\nexport const a = 1;\n@@REPLACE\nexport const a = 10;\n@@EDIT src/b.ts\n@@SEARCH\nexport const b = 2;\n@@REPLACE\nexport const b = 20;\n@@END");
  const rEd = await fx2.session.paste();
  assert.ok(rEd.kind === "answer");
  if (rEd.kind === "answer") {
    assert.deepEqual(fx2.session.applicablePaths(rEd.answer.answerId), ["src/a.ts", "src/b.ts"]);
  }

  // 4) drafts, sent, and answers maps stay capped at 50
  const fxCap = sessionFixture(root);
  for (let i = 0; i < 60; i++) {
    const p = await fxCap.session.prepare({ question: `d${i}`, openFile: a });
    await fxCap.session.prepare({ question: `extra${i}`, openFile: a });
    await fxCap.session.copy(p.id);
    fxCap.clipboard = answer(p.id, `@@ANSWER\nok ${i}\n@@END`);
    await fxCap.session.paste();
  }
  assert.ok(fxCap.session.draftCount <= 50, `draftCount=${fxCap.session.draftCount}`);
  assert.ok(fxCap.session.sentCount <= 50, `sentCount=${fxCap.session.sentCount}`);
  assert.ok(fxCap.session.answerCount <= 50, `answerCount=${fxCap.session.answerCount}`);
});

test("without an open file the package brings the source files that match the question", async () => {
  const root = mkTmp();
  write(root, "src/discount.ts", "export interface Voucher { expires: string }\nexport function applyVoucher(total: number, v: Voucher) { return total; }\n");
  write(root, "src/cart.ts", "import { applyVoucher } from './discount';\nexport const cartTotal = (cents: number) => applyVoucher(cents, { expires: '' });\n");
  write(root, "src/mailer.ts", "export const receipt = (cents: number) => `Paid ${cents}`;\n");
  write(root, "src/logo.ts", "export const logo = 1;\n");
  write(root, ".env", "VOUCHER_TOTAL=1");
  write(root, "ignored/voucher.ts", "voucher total");
  write(root, ".gitignore", "ignored/\n");
  const deps: ContextDeps = { readText: (f) => fs.readFileSync(f, "utf8"), problems: () => [], gitDiff: async () => undefined, symbols: async () => [] };
  const related = async (question: string, extra: object = {}) =>
    (await collectSources({ root, question, ...extra }, deps)).parts.filter((p) => p.kind === "related").map((p) => p.rel);

  assert.deepEqual((await related("Vouchers stop too early, and some totals are wrong. Why?")).sort(), ["src/cart.ts", "src/discount.ts"]);
  assert.deepEqual(await related("What is wrong here?"), [], "filler words alone match nothing");
  assert.deepEqual(await related("Is mailer.ts ok?"), ["src/mailer.ts"], "a named file wins");
  assert.deepEqual(await related("Vouchers and totals", { mentions: [path.join(root, "src", "logo.ts")] }), [], "the user's own choice is respected");
  assert.ok(!(await related("Vouchers and totals", { openFile: path.join(root, "src", "cart.ts") })).includes("src/cart.ts"), "never twice");
  assert.deepEqual(questionTerms("Warum wird der applyVoucher Rabatt nicht berechnet?"), ["apply", "vouch", "rabatt", "berechnet"].map((x) => questionTerms(x)[0]));
  assert.deepEqual(relatedFiles("voucher", [], () => "", 4), []);
});

test("session: requested files are answered with a block at once and bring the edited files along", async () => {
  const root = mkTmp();
  const a = write(root, "src/a.ts", "const a = 1;\n");
  write(root, "test/a.test.ts", "// tests\n");
  const fx = sessionFixture(root);
  const p = await fx.session.prepare({ question: "fix and test", openFile: a, mode: "chat" });
  await fx.session.copy(p.id);
  assert.match(fx.clipboard, /ONLY when the user writes `\/handoff`/);
  fx.clipboard = answer(p.id, "@@ANSWER\nfix\n@@EDIT src/a.ts\n@@SEARCH\nconst a = 1;\n@@REPLACE\nconst a = 2;\n@@NEED test/a.test.ts\n@@END");
  const r = await fx.session.paste();
  assert.ok(r.kind === "answer");
  if (r.kind !== "answer") return;
  write(root, "src/a.ts", "const a = 2;\n");
  const need = (await fx.session.prepareNeed(r.answer.answerId))!;
  assert.deepEqual(need.parts.map((x) => x.label), ["test/a.test.ts", "src/a.ts"]);
  await fx.session.copy(need.id);
  assert.doesNotMatch(fx.clipboard, /ONLY when the user writes `\/handoff`/);
  assert.match(fx.clipboard, /Reply with exactly ONE code block/);
  assert.match(fx.clipboard, /const a = 2;/, "current state after applying");
});

test("edits: a redacted secret in SEARCH is matched locally and never written as a placeholder", () => {
  const key = ["sk_demo_", "4f9a7c2e81b64d0fa35c9e7712bd08aa"].join("");
  const file = `const config = {\r\n  from: "shop@example.com",\r\n  api_key: "${key}",\r\n};\r\nexport const x = 1;\r\n`;
  const run = (search: string, replace: string) => planEdits([{ path: "src/m.ts", search, replace }], () => file).plans[0];
  const red = redactSecrets(file.replace(/\r\n/g, "\n"), scanSecrets(file.replace(/\r\n/g, "\n"), "k"));
  const line = red.split("\n")[2];
  assert.match(line, /\[REDACTED /);
  // Zeile mit dem Schlüssel entfernen
  assert.equal(run(`  from: "shop@example.com",\n${line}\n};`, "  key: process.env.KEY,\n};").after, "const config = {\r\n  key: process.env.KEY,\r\n};\r\nexport const x = 1;\r\n");
  // Umgebung ändern, Platzhalter bleibt: der echte Schlüssel bleibt stehen
  const same = run(`${line}\n};`, `${line}\n  retries: 3,\n};`);
  assert.ok(same.after.includes(`api_key: "${key}",\r\n  retries: 3,`));
  assert.doesNotMatch(same.after, /REDACTED/);
  // Platzhalter an neuer Stelle oder erfunden: abgelehnt
  assert.match(run("export const x = 1;", `export const x = "[REDACTED secret value]";`).rejected[0].reason, /placeholder/);
  assert.match(run(`${line}\n};`, `${line}\n${line}\n};`).rejected[0].reason, /placeholder/);
  assert.match(run("  from: \"[REDACTED secret value]\",", "x").rejected[0].reason, /not found/);
});

test("format: the block uses a tilde fence, and code with template strings survives", () => {
  for (const mode of ["edit", "chat", "plan", "grill", "review", "opinion"] as const) {
    const f = answerFormat("abc", mode);
    assert.match(f, /~~~~text/);
    assert.doesNotMatch(f, /fenced with four backticks/);
  }
  const code = "const a = `x ${n}`;\n\nconst b = `y`;";
  const r = parseAnswer(`~~~~text\n@@LEVITY abc\n@@ANSWER\nok\n@@EDIT a.ts\n@@SEARCH\n${code}\n@@REPLACE\n1\n@@END\n~~~~`, { knownIds: ["abc"] });
  assert.ok(r.status === "ok" && r.edits[0].search === code);
});
