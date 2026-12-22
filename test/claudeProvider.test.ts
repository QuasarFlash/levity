import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  buildClaudeContinueDraft,
  normalizeProvider,
  parseClaudeAuth,
  parseClaudeQuota,
  providerLabel,
} from "../src/shared/provider";
import {
  compareVersionDesc,
  findBundledClaudeExecutable,
  findClaudeAcpEntry,
  findClaudeExecutable,
} from "../src/acp/claudeProvider";
import { checkClaudeKey, CLAUDE_MODELS_URL, isClaudeApiKey, isClaudeAuthError } from "../src/acp/claudeKey";

function touch(filePath: string, mtimeMs?: number): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, "stub", "utf8");
  if (mtimeMs !== undefined) {
    const t = new Date(mtimeMs);
    fs.utimesSync(filePath, t, t);
  }
}

describe("provider helpers", () => {
  it("normalizes provider ids and labels", () => {
    assert.equal(normalizeProvider("claude"), "claude");
    assert.equal(normalizeProvider("agy"), "agy");
    assert.equal(normalizeProvider("other"), "agy");
    assert.equal(normalizeProvider(undefined), "agy");
    assert.equal(providerLabel("claude"), "Claude");
    assert.equal(providerLabel("agy"), "Antigravity");
    assert.equal(providerLabel(undefined), "Antigravity");
  });

  it("parses Claude quota pools with usedPercent and remainingPercent", () => {
    const groups = parseClaudeQuota({
      pools: [
        {
          poolId: "plan",
          label: "Claude Pro",
          meters: [
            {
              meterId: "five_hour",
              label: "Session",
              usedPercent: 35,
              window: "PT5H",
              resetsAt: "2026-12-21T12:00:00Z",
            },
            {
              meterId: "seven_day",
              label: "Weekly",
              remainingPercent: 80,
              window: "P7D",
              state: "disabled",
            },
          ],
        },
        {
          poolId: "extra",
          label: "Extra Usage",
          state: "disabled",
          meters: [
            { meterId: "monthly", label: "Monthly", usedPercent: 120 },
          ],
        },
      ],
    });
    assert.equal(groups.length, 2);
    assert.equal(groups[0].name, "Claude");
    assert.equal(groups[0].description, "Claude Pro");
    assert.equal(groups[0].buckets.length, 2);
    assert.equal(groups[0].buckets[0].window, "5h");
    assert.ok(Math.abs(groups[0].buckets[0].remainingFraction - 0.65) < 1e-6);
    assert.equal(groups[0].buckets[0].resetTime, "2026-12-21T12:00:00Z");
    assert.equal(groups[0].buckets[0].disabled, undefined);

    assert.equal(groups[0].buckets[1].window, "weekly");
    assert.ok(Math.abs(groups[0].buckets[1].remainingFraction - 0.8) < 1e-6);
    assert.equal(groups[0].buckets[1].disabled, true);

    assert.equal(groups[1].name, "Extra Usage");
    assert.equal(groups[1].buckets[0].remainingFraction, 0);
    assert.equal(groups[1].buckets[0].disabled, true);
  });

  it("handles malformed quota payloads gracefully", () => {
    assert.deepEqual(parseClaudeQuota(null), []);
    assert.deepEqual(parseClaudeQuota({}), []);
    assert.deepEqual(parseClaudeQuota({ pools: [{ meters: [{ label: "broken" }] }] }), []);
  });

  it("parses auth/status_update and _auth/status_update without leaking email or org", () => {
    const a = parseClaudeAuth({
      state: "authenticated",
      accounts: [
        {
          active: true,
          label: "Claude Pro",
          email: "secret@example.com",
          organization: "Secret Org",
          _meta: { claudeCode: { plan: "pro" } },
        },
      ],
    });
    assert.deepEqual(a, { authenticated: true, label: "Claude Pro", plan: "pro" });
    assert.equal("email" in (a as unknown as Record<string, unknown>), false);
    assert.equal("organization" in (a as unknown as Record<string, unknown>), false);

    const b = parseClaudeAuth({
      authStatus: {
        kind: "account",
        label: "Claude Max",
        email: "user@example.com",
        account: { plan: "max", orgName: "Private" },
      },
    });
    assert.deepEqual(b, { authenticated: true, label: "Claude Max", plan: "max" });
    assert.equal(parseClaudeAuth({}), undefined);
  });

  it("builds a bounded Continue in Claude handover draft", () => {
    const draft = buildClaudeContinueDraft("Quota test", "  recent turns  ", "finish step 4");
    assert.match(draft, /Continuing session "Quota test" from Antigravity in Claude\./);
    assert.match(draft, /Recent context:\nrecent turns/);
    assert.match(draft, /Current request:\nfinish step 4/);

    const fallback = buildClaudeContinueDraft("", "x".repeat(5000));
    assert.match(fallback, /previous chat/);
    assert.match(fallback, /Inspect the current workspace state/);
    assert.ok(fallback.length < 3800);
  });
});

describe("claudeProvider discovery", () => {
  it("sorts semver strings descending", () => {
    const list = ["2.1.35-win32-x64", "2.1.351-win32-x64", "2.10.0-win32-x64", "1.9.9"];
    list.sort(compareVersionDesc);
    assert.deepEqual(list, ["2.10.0-win32-x64", "2.1.351-win32-x64", "2.1.35-win32-x64", "1.9.9"]);
  });

  it("rejects .cmd wrappers on Windows and picks highest VS Code native binary", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "levity-claude-exe-"));
    try {
      const home = path.join(root, "home");
      const cmdWrapper = path.join(root, "npm", "claude.cmd");
      const oldExe = path.join(home, ".vscode", "extensions", "anthropic.claude-code-2.1.35-win32-x64", "resources", "native-binary", "claude.exe");
      const newExe = path.join(home, ".vscode", "extensions", "anthropic.claude-code-2.1.351-win32-x64", "resources", "native-binary", "claude.exe");
      touch(cmdWrapper);
      touch(oldExe);
      touch(newExe);

      const found = findClaudeExecutable({
        globalStoragePath: path.join(root, "storage"),
        configuredExePath: cmdWrapper,
        homeDir: home,
        env: { CLAUDE_CODE_EXECUTABLE: cmdWrapper, LOCALAPPDATA: path.join(root, "local"), PATH: path.dirname(cmdWrapper) },
        platform: "win32",
      });
      assert.equal(found, newExe);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("prefers the adapter's own binary, but skips an interrupted npm install", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "levity-claude-bundled-"));
    try {
      const home = path.join(root, "home");
      const modules = path.join(root, "storage", "acp", "node_modules");
      const adapterEntry = path.join(modules, "@agentclientprotocol", "claude-agent-acp", "dist", "index.js");
      const pkg = path.join(modules, "@anthropic-ai", "claude-agent-sdk-win32-x64");
      const bundled = path.join(pkg, "claude.exe");
      const extension = path.join(home, ".vscode", "extensions", "anthropic.claude-code-2.1.351-win32-x64", "resources", "native-binary", "claude.exe");
      const explicit = path.join(root, "own", "claude.exe");
      for (const f of [adapterEntry, bundled, extension, explicit]) touch(f);
      const opts = {
        globalStoragePath: path.join(root, "storage"), adapterEntry, homeDir: home,
        env: { LOCALAPPDATA: path.join(root, "local"), PATH: "" }, platform: "win32" as const, arch: "x64",
      };

      // Ohne package.json gilt das Plattformpaket als unvollständig
      assert.equal(findBundledClaudeExecutable(adapterEntry, "win32", "x64"), undefined);
      assert.equal(findClaudeExecutable(opts), extension);

      touch(path.join(pkg, "package.json"));
      assert.equal(findClaudeExecutable(opts), bundled);
      assert.equal(findBundledClaudeExecutable(adapterEntry, "win32", "arm64"), undefined);
      assert.equal(findClaudeExecutable({ ...opts, configuredExePath: explicit }), explicit);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("discovers adapter entry with priority: configured -> globalStorage -> newest _npx", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "levity-claude-acp-"));
    try {
      const home = path.join(root, "home");
      const localAppData = path.join(root, "local");
      const storage = path.join(root, "storage");
      const rel = path.join("node_modules", "@agentclientprotocol", "claude-agent-acp", "dist", "index.js");

      const oldNpx = path.join(localAppData, "npm-cache", "_npx", "aaa", rel);
      const newNpx = path.join(localAppData, "npm-cache", "_npx", "bbb", rel);
      touch(oldNpx, 1_700_000_000_000);
      touch(newNpx, 1_800_000_000_000);

      // 1. Falls back to newest _npx cache entry
      assert.equal(
        findClaudeAcpEntry({
          globalStoragePath: storage,
          homeDir: home,
          env: { APPDATA: path.join(root, "roaming"), LOCALAPPDATA: localAppData },
          platform: "win32",
        }),
        newNpx,
      );

      // 2. Prefers globalStorage over _npx
      const gsEntry = path.join(storage, "acp", rel);
      touch(gsEntry);
      assert.equal(
        findClaudeAcpEntry({
          globalStoragePath: storage,
          homeDir: home,
          env: { APPDATA: path.join(root, "roaming"), LOCALAPPDATA: localAppData },
          platform: "win32",
        }),
        gsEntry,
      );

      // 3. Prefers explicit configured path over globalStorage
      const customEntry = path.join(root, "custom", "index.js");
      touch(customEntry);
      assert.equal(
        findClaudeAcpEntry({
          globalStoragePath: storage,
          configuredAcpPath: customEntry,
          homeDir: home,
          env: { APPDATA: path.join(root, "roaming"), LOCALAPPDATA: localAppData },
          platform: "win32",
        }),
        customEntry,
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("Anthropic API key", () => {
  const key = `sk-ant-api03-${"x".repeat(40)}`;

  it("accepts API keys, but never subscription tokens or admin keys", () => {
    assert.equal(isClaudeApiKey(` ${key} `), true);
    for (const kind of ["oat01", "ort01", "admin01"]) assert.equal(isClaudeApiKey(`sk-ant-${kind}-${"x".repeat(40)}`), false);
    for (const v of ["", "sk-ant-api03-short", `AIza${"x".repeat(40)}`, `${key} y`]) assert.equal(isClaudeApiKey(v), false);
  });

  it("checks the key once in a header and redacts it from errors", async () => {
    const calls: { url: string; headers: Record<string, string> }[] = [];
    const ok = await checkClaudeKey(key, async (url, init) => { calls.push({ url, headers: init.headers }); return { status: 200 }; });
    assert.equal(ok.verdict, "ok");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, CLAUDE_MODELS_URL);
    assert.equal(calls[0].headers["x-api-key"], key);
    assert.equal((await checkClaudeKey(key, async () => ({ status: 401 }))).verdict, "rejected");
    assert.equal((await checkClaudeKey(key, async () => ({ status: 529 }))).verdict, "unverified");
    const net = await checkClaudeKey(key, async () => { throw new Error(`failed for ${key}`); });
    assert.equal(net.verdict, "unverified");
    assert.ok(!net.error!.includes(key));
  });

  it("recognizes missing sign-in, not other errors", () => {
    assert.equal(isClaudeAuthError(new Error("Authentication required")), true);
    assert.equal(isClaudeAuthError(new Error("session/new timed out after 60000 ms")), false);
  });
});
