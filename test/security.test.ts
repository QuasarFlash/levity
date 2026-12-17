import { after, test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { hasLeadingDash, insideRoot, isSafeExternalUrl, isUncPath, isValidSessionId, redactCliArgs } from "../src/util/security";
import { parseGithubUrl } from "../src/agy/skills";
import { mcpAddArgs } from "../src/agy/tools";
import { replayHtml, scrubber } from "../src/agents/replay";

const tmpDirs: string[] = [];
const mkTmp = (p: string) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); tmpDirs.push(d); return d; };
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

test("security: sessionId validation blocks traversal and control chars", () => {
  assert.equal(isValidSessionId("abc-123_XYZ"), true);
  assert.equal(isValidSessionId("../secret"), false);
  assert.equal(isValidSessionId("a/b"), false);
  assert.equal(isValidSessionId("a\\b"), false);
  assert.equal(isValidSessionId(""), false);
  assert.equal(isValidSessionId(null), false);
});

test("security: insideRoot prevents prefix bypass and parent traversal", () => {
  const base = mkTmp("lv-sec-");
  const agents = path.join(base, "agents");
  const agentsOld = path.join(base, "agents-old");
  fs.mkdirSync(agents, { recursive: true });
  fs.mkdirSync(agentsOld, { recursive: true });
  assert.equal(insideRoot(agents, path.join(agents, "rev.md")), true);
  assert.equal(insideRoot(agents, agents), false);
  assert.equal(insideRoot(agents, agents, { allowEqual: true }), true);
  // Klassischer startsWith-Bypass (".../agents-old" beginnt mit ".../agents")
  assert.equal(insideRoot(agents, path.join(agentsOld, "rev.md")), false);
  assert.equal(insideRoot(agents, path.join(agents, "..", "agents-old", "rev.md")), false);
});

test("security: external URLs and UNC/SMB paths are strictly checked", () => {
  assert.equal(isSafeExternalUrl("https://ko-fi.com/levity_youtscheen"), true);
  assert.equal(isSafeExternalUrl("http://example.com"), false);
  assert.equal(isSafeExternalUrl("javascript:alert(1)"), false);
  assert.equal(isSafeExternalUrl("file:///C:/Windows/win.ini"), false);

  assert.equal(isUncPath("\\\\attacker\\share\\x.txt"), true);
  assert.equal(isUncPath("//attacker/share/x.txt"), true);
  assert.equal(isUncPath("file://///attacker/share/x.txt"), true);
  assert.equal(isUncPath("file://attacker/share/x.txt"), true);
  assert.equal(isUncPath("file:///C:/Software/a.ts"), false);
  assert.equal(isUncPath("file:///home/user/a.ts"), false);
  assert.equal(isUncPath("C:\\Software\\a.ts"), false);
});

test("security: CLI redaction masks headers and env values", () => {
  const args = ["mcp", "add", "--header", "Authorization: Bearer supersecret", "--env", "GITHUB_TOKEN=ghp_123456", "--token=xyz", "myserver", "https://mcp.example"];
  const redacted = redactCliArgs(args);
  assert.deepEqual(redacted, [
    "mcp", "add", "--header", "Authorization:[REDACTED]", "--env", "GITHUB_TOKEN=[REDACTED]", "--token=[REDACTED]", "myserver", "https://mcp.example",
  ]);
  assert.equal(hasLeadingDash("--evil"), true);
  assert.equal(hasLeadingDash("safe"), false);
});

test("security: parseGithubUrl and mcpAddArgs reject argument injection and path traversal", () => {
  assert.equal(parseGithubUrl("https://github.com/acme/kit/tree/--upload-pack=evil/skills"), undefined);
  assert.equal(parseGithubUrl("https://github.com/acme/kit/tree/main/../../etc"), undefined);
  assert.equal(parseGithubUrl("https://github.com/-bad/repo"), undefined);
  assert.equal(mcpAddArgs("-flag", "https://example.com"), undefined);
});

test("security: replayHtml embeds SHA-256 CSP and scrubber preserves hyphenated neighbors & redacts tokens", () => {
  const scrub = scrubber("C:\\Work\\proj", "C:\\Users\\bob");
  // Bindestrich-Nachbar darf nicht zu "~-admin" verstümmelt werden
  assert.equal(scrub("C:\\Users\\bob-admin\\file.ts"), "C:\\Users\\bob-admin\\file.ts");
  assert.equal(scrub("C:\\Users\\bob\\file.ts"), "~\\file.ts");
  // Secrets/Tokens redigieren
  assert.equal(scrub("curl -H 'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.secret'"), "curl -H 'Authorization: Bearer [REDACTED]'");
  assert.equal(scrub("https://user:pass123@api.example.com?token=secretvalue"), "https://user:[REDACTED]@api.example.com?token=[REDACTED]");

  const html = replayHtml(
    { title: "Demo", sessionId: "s1", agents: [], messages: [], locale: "en", version: "0.5.2", createdAt: "2026-12-14T00:00:00Z" },
    "console.log(1);",
    "body{}",
    "--x:1",
  );
  assert.match(html, /<meta http-equiv="Content-Security-Policy" content="default-src 'none'; base-uri 'none'; form-action 'none'; object-src 'none'; connect-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'sha256-[^']+' 'sha256-[^']+'">/);
});

test("security: replayHtml safely embeds compare payload under strict SHA-256 CSP", () => {
  const baseData = { title: "Base", sessionId: "s1", agents: [], messages: [], locale: "en", version: "0.5.2", createdAt: "2026-12-14T00:00:00Z" };
  const compareData = {
    title: "</script><img src=x>\u2028\u2029",
    sessionId: "s2",
    agents: [],
    messages: [{ from: "a", to: "b", at: "2026-12-14T00:00:01Z", text: "</script><svg onload=alert(1)>\u2028\u2029" }],
    locale: "en",
    version: "0.5.2",
    createdAt: "2026-12-14T00:00:02Z",
  };
  const html = replayHtml(baseData, "console.log(1);", "body{}", "--x:1", "", compareData);
  assert.match(html, /connect-src 'none'/);

  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  assert.equal(scripts.length, 2);
  const [bootScript, appScript] = scripts;
  assert.ok(bootScript.includes("window.__LEVITY_REPLAY_COMPARE__="));
  assert.equal(/<\/script/i.test(bootScript), false);
  assert.equal(bootScript.includes("<"), false);
  assert.equal(bootScript.includes("\u2028"), false);
  assert.equal(bootScript.includes("\u2029"), false);

  const sha = (s: string) => `'sha256-${crypto.createHash("sha256").update(s, "utf8").digest("base64")}'`;
  const cspMatch = /script-src ([^"]+)"/.exec(html);
  assert.ok(cspMatch);
  assert.equal(cspMatch[1], `${sha(bootScript)} ${sha(appScript)}`);
});
