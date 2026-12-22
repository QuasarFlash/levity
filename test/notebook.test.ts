// Unit-Tests für src/handoff/notebook.ts: Outline-Extraktion, deterministisches Pack,
// Secret-Schwärzung, Selbst-Ausschluss, Pfad-/Symlink-Prüfungen und Veraltet-Erkennung.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildNotebookPack,
  checkNotebookPack,
  DEFAULT_NOTEBOOK_REL,
  extractOutline,
  NOTEBOOK_STATE_REL,
  readNotebookState,
  resolveNotebookOutputPath,
  writeNotebookPackFile,
  writeNotebookState,
} from "../src/handoff/notebook";

const tmpDirs: string[] = [];
const mkTmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "lv-notebook-"));
  tmpDirs.push(d);
  return d;
};
after(() => {
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

const write = (root: string, rel: string, text: string) => {
  const f = path.join(root, ...rel.split("/"));
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, text, "utf8");
  return f;
};

test("extractOutline: extracts symbols for TS/JS, Python, Go, and Rust", () => {
  const ts = [
    "export class Parser {}",
    "export interface Config { ok: boolean }",
    "export async function parseAll() {}",
    "export const VERSION = 1;",
    "function helperOnly() {}",
  ].join("\n");
  assert.deepEqual(extractOutline("src/parser.ts", ts), [
    "class Parser",
    "interface Config",
    "function parseAll",
    "const VERSION",
    "function helperOnly",
  ]);

  const py = [
    "class Engine:",
    "    def inner(self): pass",
    "async def run_job():",
    "    pass",
    "def _private():",
    "    pass",
  ].join("\n");
  assert.deepEqual(extractOutline("pkg/engine.py", py), ["class Engine", "def run_job", "def _private"]);

  const go = [
    "type Server struct {}",
    "type Handler interface {}",
    "func (s *Server) Start() error { return nil }",
    "func New() *Server { return nil }",
  ].join("\n");
  assert.deepEqual(extractOutline("cmd/server.go", go), ["struct Server", "interface Handler", "func Start", "func New"]);

  const rs = [
    "pub struct Pack {}",
    "pub enum Mode { A }",
    "pub trait Builder {}",
    "pub async fn build_all() {}",
    "fn internal_only() {}",
  ].join("\n");
  assert.deepEqual(extractOutline("src/lib.rs", rs), ["struct Pack", "enum Mode", "trait Builder", "fn build_all"]);
});

test("buildNotebookPack: deterministic hash, secret redaction, and self-exclusion", () => {
  const root = mkTmp();
  const fakeKey = ["AIza", "SyD9kLmPqR7vXwZ2nBcF4jHtY8uAe3sG5mK"].join("");
  write(root, "package.json", JSON.stringify({ name: "demo", scripts: { test: "node --test" } }));
  write(root, "AGENTS.md", `# Rules\n- Never commit keys like ${fakeKey}\n`);
  write(root, "docs/decisions.md", "# Decisions\nUse strict mode.\n");
  write(root, "src/index.ts", "export function main() { return 1; }\n");
  write(root, ".env", `API_KEY=${fakeKey}\n`);
  // Vorheriges Pack und State dürfen nicht erneut in sich selbst landen
  write(root, DEFAULT_NOTEBOOK_REL, "# old notebook pack\n");
  write(root, NOTEBOOK_STATE_REL, JSON.stringify({ hash: "old" }));

  const p1 = buildNotebookPack(root);
  const p2 = buildNotebookPack(root);
  assert.equal(p1.hash, p2.hash, "hash must be deterministic across identical snapshots");
  assert.equal(p1.markdown, p2.markdown);
  assert.equal(p1.markdown.includes(fakeKey), false, "detected secrets must be redacted");
  assert.ok(p1.redactions.length >= 1, "redactions should be counted");
  assert.equal(p1.markdown.includes("notebook-context.md"), false, "self output file must be excluded");
  assert.equal(p1.markdown.includes("notebook-state.json"), false, "self state file must be excluded");
  assert.equal(p1.markdown.includes(".env"), false, "secret file path must be excluded");
  assert.match(p1.markdown, /`src\/index\.ts`: function main/);
  assert.deepEqual(p1.includedDocs, ["AGENTS.md", "docs/decisions.md"]);
});

test("resolveNotebookOutputPath: blocks unsafe paths and allows valid external folders", () => {
  const root = mkTmp();
  const outside = mkTmp();

  // Standard
  const def = resolveNotebookOutputPath(root, "");
  assert.ok(def.ok && !def.external && def.rel === DEFAULT_NOTEBOOK_REL);

  // Unsichere Pfade blockieren
  for (const bad of [
    "\\\\server\\share\\ctx.md",
    "//server/share/ctx.md",
    "../escape.md",
    "sub/../../escape.md",
    ".git/context.md",
    ".env",
    "secrets/.env.local",
    "bad\u0000name.md",
    "C:relative.md",
  ]) {
    assert.equal(resolveNotebookOutputPath(root, bad).ok, false, `should reject: ${bad}`);
  }

  // Symlink nach außen blockieren
  let linked = false;
  try {
    fs.symlinkSync(outside, path.join(root, "sym"), "junction");
    linked = true;
  } catch { /* ohne Symlink-Rechte überspringen */ }
  if (linked) {
    assert.equal(resolveNotebookOutputPath(root, "sym/out.md").ok, false);
  }

  // Gültiger externer Zielordner (z. B. lokaler Google-Drive-Sync-Ordner)
  const extDir = resolveNotebookOutputPath(root, outside);
  assert.ok(extDir.ok && extDir.external);
  assert.equal(path.dirname(extDir.abs), path.resolve(outside));
  assert.match(path.basename(extDir.abs), /-context\.md$/);

  const extFile = resolveNotebookOutputPath(root, path.join(outside, "custom.md"));
  assert.ok(extFile.ok && extFile.external && extFile.abs === path.resolve(outside, "custom.md"));
});

test("checkNotebookPack: missing -> ok -> changed lifecycle", () => {
  const root = mkTmp();
  write(root, "src/app.ts", "export const v = 1;\n");

  const c0 = checkNotebookPack(root, readNotebookState(root), "");
  assert.equal(c0.stale, true);
  assert.equal(c0.reason, "missing");

  const written = writeNotebookPackFile(root, c0.pack, "");
  assert.ok(written.ok);
  assert.equal(writeNotebookState(root, {
    version: c0.pack.version,
    hash: c0.pack.hash,
    outputPath: written.abs,
    updatedAt: "2026-01-01T00:00:00.000Z",
    fileCount: c0.pack.fileCount,
    estimatedTokens: c0.pack.estimatedTokens,
  }), true);

  const c1 = checkNotebookPack(root, readNotebookState(root), "");
  assert.equal(c1.stale, false);
  assert.equal(c1.reason, "ok");

  write(root, "src/app.ts", "export function v() { return 2; }\n");
  const c2 = checkNotebookPack(root, readNotebookState(root), "");
  assert.equal(c2.stale, true);
  assert.equal(c2.reason, "changed");
});
