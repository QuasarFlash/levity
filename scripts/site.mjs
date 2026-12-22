// Bilder für Webseite und README aus der echten, gebauten Oberfläche erzeugen (erfundene Beispieldaten).
//   npm run build && npm run site           alles neu: site/img, site/demo.html, media/screenshots
//   npm run site -- hero quota              nur einzelne Szenen
// Braucht Chrome oder Edge (sonst CHROME_EXE setzen). Kein Netz, kein agy, kein Kontingent.
import { chromium } from "playwright-core";
import { build } from "esbuild";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const root = path.resolve(import.meta.dirname, "..");
const only = process.argv.slice(2);
const want = (n) => !only.length || only.includes(n);
const version = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version;
const VARS = `--vscode-foreground:#ccc;--vscode-descriptionForeground:#9d9d9d;--vscode-editor-background:#1f1f1f;--vscode-sideBar-background:#181818;--vscode-panel-border:#2b2b2b;--vscode-widget-border:#313131;--vscode-editorWidget-background:#202020;--vscode-focusBorder:#8b7cf6;--vscode-textLink-foreground:#4daafc;--vscode-testing-iconPassed:#73c991;--vscode-testing-iconFailed:#f88070;--vscode-editorWarning-foreground:#cca700;--vscode-button-background:#6a5bd0;--vscode-button-foreground:#fff;--vscode-button-hoverBackground:#7869de;--vscode-button-secondaryBackground:#313131;--vscode-button-secondaryForeground:#ccc;--vscode-input-background:#313131;--vscode-input-foreground:#ccc;--vscode-input-border:#3c3c3c;--vscode-dropdown-background:#313131;--vscode-dropdown-foreground:#ccc;--vscode-list-hoverBackground:#2a2d2e;--vscode-list-activeSelectionBackground:#37373d;--vscode-badge-background:#4d4d55;--vscode-badge-foreground:#fff;--vscode-toolbar-hoverBackground:#5a5d5e50;--vscode-scrollbarSlider-background:#79797940;--vscode-diffEditor-insertedTextBackground:#2ea04333;--vscode-diffEditor-removedTextBackground:#f8514933;--vscode-font-size:13px;--vscode-font-family:'Segoe UI',system-ui,sans-serif;--vscode-editor-font-family:Consolas,Menlo,monospace;--vscode-editor-font-size:13px;`;
const view = (entry) => `<!DOCTYPE html><html lang="en" style="${VARS}"><meta charset="utf-8"><link rel="stylesheet" href="/w/${entry}.css"><style>html,body{height:100%;color:#ccc;background:${entry === "sidebar" ? "#181818" : "#1f1f1f"}}*{caret-color:transparent!important}::-webkit-scrollbar{width:0;height:0}</style><body class="vscode-dark"><div id="root"></div><script>window.acquireVsCodeApi=()=>({postMessage(){},getState(){},setState(){}})</script><script type="module" src="/w/${entry}.js"></script></body></html>`;

// ---------- Beispieldaten ----------
const now = Date.now(), iso = (min) => new Date(now + min * 60e3).toISOString();
const bucket = (window, left, reset) => ({ id: window, name: window, window, remainingFraction: left, resetTime: iso(reset) });
const usage = [
  { name: "Gemini models", buckets: [bucket("5h", 0.42, 130), bucket("weekly", 0.57, 4300)] },
  { name: "Claude and GPT models", buckets: [bucket("5h", 0.81, 190), bucket("weekly", 0.73, 5200)] },
];
const crew = [["scout", "Codebase scout", "flash_lite", "gemini-3.5-flash-lite"], ["tests", "Test writer", "flash", "gemini-3.5-flash"], ["sec", "Security reviewer", "pro", "gemini-3.1-pro"]];
const sidebar = (o = {}) => ({ type: "state", state: {
  agy: { found: true, version: "1.5.27" }, setup: { step: "ready", installCommand: "", minVersion: "1.5.0" }, account: { signedIn: true, method: "Google", canLogout: true },
  tier: "Google AI Pro", usage, loading: false, locale: "en", workspaceCwd: "C:/shop", fallback: { mode: "auto" }, defaultProvider: "agy",
  sessions: [["Refactor the checkout flow", -1, { open: true, busy: true, agents: 3 }], ["Add retry to the payment client", -95, { open: true }], ["Explain the cache layer", -1500, { provider: "claude" }], ["Flaky date tests", -1700, {}], ["Migrate config to YAML", -2900, {}]]
    .map(([title, m, x], i) => ({ sessionId: `s${i}`, title, cwd: "C:/shop", updatedAt: iso(m), open: false, busy: false, ...x })),
  studio: { agents: [{ name: "security-reviewer", scope: "workspace", model: "pro", description: "", path: "a" }, { name: "test-writer", scope: "workspace", model: "flash", description: "", path: "b" }], teams: [{ id: "t", name: "Release check", members: ["a", "b", "c"], crew: [] }] },
  ...o,
} });
const tools = { scout: ["view_file", "grep_search", "list_dir"], tests: ["view_file", "write_to_file", "run_command"], sec: ["grep_search", "view_file", "codebase_search"] };
const files = ["src/checkout/cart.ts", "src/checkout/payment.ts", "test/checkout.test.ts"];
const agents = (k) => ({ type: "agents", nodes: [
  { id: "m", parentId: null, typeName: "main", role: "Main agent", state: k >= 9 ? "done" : "running", startedAt: iso(-2), lastActivityAt: iso(0), model: "gemini-3.1-pro", tokens: { input: 9000 + k * 900, output: 1200, cache: 30000 }, stepCount: 4, steps: [], messages: [] },
  ...crew.map(([id, role, req, model], i) => {
    const done = k >= 5 + i * 2, n = Math.min(k + 1, 5 + i * 2);
    return { id, parentId: "m", toolCallId: `tc-${id}`, typeName: "research", role, state: done ? "done" : "running", startedAt: iso(-1.5), lastActivityAt: iso(0), model, requestedModel: req, prompt: `Work on the checkout refactor as ${role}.`,
      tokens: { input: n * (1700 + i * 900), output: n * 260, cache: n * 5200 }, stepCount: n,
      steps: Array.from({ length: n }, (_, s) => ({ index: s, kind: "tool", at: iso(-1.4 + s * 0.1), tool: tools[id][s % 3], args: ((t) => t.includes("search") ? { Query: "applyDiscount" } : t === "run_command" ? { CommandLine: "npm test" } : { AbsolutePath: files[(s + i) % 3] })(tools[id][s % 3]) })), messages: [] };
  }),
] });
const u = (update) => ({ type: "update", update });
const say = (text) => u({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
const chatStart = [
  { type: "init", init: { sessionId: "s0", title: "Refactor the checkout flow", locale: "en", resumed: true, workspace: "C:/shop", provider: "agy", configOptions: [
    { id: "model", name: "Model", type: "select", category: "model", currentValue: "p", options: [{ value: "p", name: "Gemini 3.1 Pro" }] }] } },
  { type: "agentSupport", support: { status: "ok", testedWith: "1.5.27", agyVersion: "1.5.27" } },
  u({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "Refactor the checkout flow. Check tests and security in parallel." } }), { type: "replayDone" }, { type: "turnStart" },
  say("I'll split this up: one agent maps the code, one writes tests, one checks security."),
  ...crew.map(([id, role]) => u({ sessionUpdate: "tool_call", toolCallId: `tc-${id}`, title: "invoke_subagent", name: "invoke_subagent", kind: "other", status: "in_progress", rawInput: { Role: role, TypeName: "research", Prompt: role } })),
];
const chatEnd = [
  ...crew.map(([id]) => u({ sessionUpdate: "tool_call_update", toolCallId: `tc-${id}`, status: "completed" })),
  say("Done. Checkout is split into three small functions, all 48 tests pass, no security findings."),
  { type: "turnEnd", stopReason: "end_turn" },
  { type: "changes", set: { id: "c", files: [["src/checkout/cart.ts", 24, 41], ["src/checkout/payment.ts", 18, 9], ["test/checkout.test.ts", 63, 0, "added"]].map(([rel, added, removed, status = "modified"]) => ({ path: `C:/shop/${rel}`, rel, status, added, removed, undoable: true })) } },
  { type: "receipt", receipt: { buckets: [{ group: "Gemini models", window: "5h", used: 0.031, remaining: 0.389 }, { group: "Gemini models", window: "weekly", used: 0.006, remaining: 0.564 }], totalTokens: 74200, ms: 96000,
    agents: [["m", "Main agent", true, "gemini-3.1-pro", 17300], ...crew.map(([id, r, , m], i) => [id, r, false, m, [9800, 17600, 29500][i]])].map(([id, role, main, model, tokens]) => ({ id, role, main, model, tokens, share: tokens / 74200 })),
    cache: { hitRate: 0.78, cachedTokens: 58000, inputTokens: 74000, isMiss: false } } },
];
const day = (d) => { const x = new Date(now - d * 864e5); return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, "0")}-${String(x.getDate()).padStart(2, "0")}`; };
const daily = [2.1, 3.4, 0.6, 0, 4.2, 5.1, 3.8, 6.4, 2.2, 0.4, 0, 3.1, 4.6, 5.8, 3.9, 2.7, 0.9, 0, 4.4, 6.9, 5.2, 4.1, 3.3, 0.5, 0, 2.8, 3.7, 4.9, 2.6, 1.8]
  .map((q, i) => ({ date: day(29 - i), turns: Math.round(q * 5), tokens: q * 310000, weeklyQuotaPct: q, reserveUsd: 0, savings: [5, 13, 19, 27].includes(i) ? 1 : 0 }));
const analytics = [{ type: "init", locale: "en" }, { type: "data",
  firewall: { watchdogEnabled: true, watchdogAction: "autoStopLoops", watchdogSensitivity: "balanced", answerBudget: 5, answerBudgetAction: "autoStop", dailyQuotaLimit: 10, dailyQuotaUsedPct: 1.8 },
  summary: { range: "30d", turnCount: 471, totalTokens: 29_100_000, cacheHitRate: 0.76, cacheHealth: { cachedTokens: 21_300_000, uncachedInputTokens: 6_700_000, evaluatedTurns: 460, misses: 38, missesByReason: { idleGap: 24, modelSwitch: 9, upstream: 5 } }, reserveUsd: 1.84, reserveTurns: 12,
    quotaByWindow: [{ group: "Gemini models", window: "weekly", usedPct: 94.2 }], savings: { total: 23, watchdogStops: 4, budgetStops: 2, modelDowngrades: 6, quotaFallbacks: 3, geminiHandoffs: 8, geminiHandoffsAnswered: 7 }, daily, tips: [],
    byModel: [["gemini-3.1-pro", 210, 15.2e6, 58.1], ["gemini-3.5-flash", 188, 10.4e6, 29.7], ["gemini-3.5-flash-lite", 73, 3.5e6, 6.4]].map(([model, turns, tokens, weeklyQuotaPct]) => ({ model, turns, tokens, weeklyQuotaPct, reserveUsd: 0 })),
    byRole: [["Main agent", true, 471, 14.8e6], ["Security reviewer", false, 64, 7.9e6], ["Test writer", false, 81, 6.4e6]].map(([role, main, turns, tokens]) => ({ role, main, turns, tokens, topModel: "gemini-3.1-pro" })),
    byWorkspace: [["shop", 302, 19.6e6, 61.3], ["levity", 169, 9.5e6, 32.9]].map(([workspace, turns, tokens, weeklyQuotaPct]) => ({ workspace, turns, tokens, weeklyQuotaPct })) } }];
const studio = [{ type: "init", locale: "en", hasWorkspace: true }, { type: "state", agents: [], builtins: ["research", "self"], resources: { mcp: [], plugins: [], skills: [] },
  teams: [{ id: "t", name: "Release check", scope: "workspace", path: "C:/shop/.agents/teams/release.yaml", members: [
    { id: "a", agent: "research", model: "flash_lite", brief: "Map the code this release touches." }, { id: "b", agent: "research", model: "flash", brief: "Write and run missing tests.", after: ["a"] },
    { id: "c", agent: "research", model: "pro", brief: "Look for security problems.", after: ["a"] }, { id: "d", agent: "self", model: "inherit", brief: "Sum up: ship it or not?", after: ["b", "c"] }] }] }];

const OLD = `export function applyDiscount(cart: Cart, code: string) {
  const pct = CODES[code];
  return cart.total - pct;
}`, NEW = `export function applyDiscount(cart: Cart, code: string) {
  const pct = CODES[code] ?? 0;
  return cart.total * (1 - pct / 100);
}`;
const tool = (toolCallId, kind, title, o) => u({ sessionUpdate: "tool_call", toolCallId, kind, title, status: "completed", ...o });
const chat = [chatStart[0], chatStart[1],
  u({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "Discount codes take off cents instead of percent. Fix it." } }), { type: "replayDone" }, { type: "turnStart" },
  tool("r", "read", "Read cart.ts", { locations: [{ path: "C:/shop/src/checkout/cart.ts" }] }),
  tool("e", "edit", "Edit cart.ts", { locations: [{ path: "C:/shop/src/checkout/cart.ts" }], content: [{ type: "diff", path: "C:/shop/src/checkout/cart.ts", oldText: OLD, newText: NEW }] }),
  tool("x", "execute", "npm test", { rawInput: { CommandLine: "npm test" }, rawOutput: { output: "48 passed", exit_code: 0 } }),
  say("Fixed. `applyDiscount` subtracted the raw number; it now takes a percentage, and unknown codes change nothing. All 48 tests pass."),
  { type: "turnEnd", stopReason: "end_turn" },
  { type: "changes", set: { id: "c", files: [{ path: "C:/shop/src/checkout/cart.ts", rel: "src/checkout/cart.ts", status: "modified", added: 2, removed: 2, undoable: true }] } },
  { type: "receipt", receipt: { buckets: [{ group: "Gemini models", window: "5h", used: 0.008, remaining: 0.412 }], totalTokens: 11800, ms: 21000, agents: [], cache: { hitRate: 0.91, cachedTokens: 10700, inputTokens: 11800, isMiss: false } } },
];
const part = (key, kind, label, tokens, o = {}) => ({ key, kind, label, tokens, truncated: false, excluded: false, known: false, dropped: false, removable: true, ...o });
const gemini = [chatStart[0], chatStart[1], { type: "replayDone" }, { type: "handoffPreview", preview: { id: "h", level: "normal", mode: "chat", question: "Why is the discount applied twice when the cart is reloaded?",
  parts: [part("q", "question", "Question", 16, { removable: false }), part("a", "file", "src/checkout/cart.ts", 1840), part("b", "import", "src/checkout/payment.ts", 1210), part("c", "import", "src/config.ts", 260), part("d", "diff", "git diff", 730), part("m", "map", "Project map", 540)],
  totalTokens: 4596, budget: 15000, overBudget: false, findings: [{ id: "f", part: "src/config.ts", line: 12, kind: "API key", sample: "sk_l…9f2", unredacted: false }], skipped: [{ label: ".env", reason: "secret" }], canFollowUp: false, newChat: true, needRound: 0 } }];

// ---------- Browser ----------
const exe = [process.env.CHROME_EXE, "C:/Program Files/Google/Chrome/Application/chrome.exe", "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "/usr/bin/google-chrome", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find((p) => p && fs.existsSync(p));
const browser = await chromium.launch({ executablePath: exe });
const frame = (parts) => `<!DOCTYPE html><meta charset="utf-8"><style>body{margin:0;height:100vh;display:flex;background:#1f1f1f}iframe{border:0;height:100%}iframe+iframe{border-left:1px solid #2b2b2b}</style>${parts.map(([n, w]) => `<iframe name="${n}" src="/v/${n}" style="${w ? `width:${w}px` : "flex:1"}"></iframe>`).join("")}`;
async function open(parts, width, height, scale = 2) {
  const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: scale, colorScheme: "dark" });
  page.on("pageerror", (e) => console.log("SEITENFEHLER", e.message));
  await page.route("**/*", (r) => {
    const p = new URL(r.request().url()).pathname;
    if (p === "/") return r.fulfill({ contentType: "text/html", body: frame(parts) });
    if (p.startsWith("/v/")) return r.fulfill({ contentType: "text/html", body: view(p.slice(3)) });
    const f = path.join(root, "dist/webview", p.slice(3));
    return p.startsWith("/w/") && fs.existsSync(f) ? r.fulfill({ path: f }) : r.fulfill({ status: 404 });
  });
  await page.goto("http://levity.local/"); await page.waitForTimeout(500);
  return { page, post: (name, msgs) => page.frame({ name }).evaluate((ms) => { for (const m of ms) window.postMessage(m, "*"); }, [msgs].flat()), in: (name) => page.frame({ name }) };
}
const img = (n) => path.join(root, "site/img", n);
/** PNG-Bilder zu einem GIF: eine gemeinsame Palette, nur geänderte Punkte je Bild (klein). */
async function gif(file, shots) {
  const page = await browser.newPage(); await page.goto("about:blank");
  await page.addScriptTag({ content: `var module={exports:{}},exports=module.exports;${fs.readFileSync(path.join(root, "node_modules/gifenc/dist/gifenc.js"), "utf8")};window.G=module.exports;` });
  const b64 = await page.evaluate(async (list) => {
    const { GIFEncoder, quantize, applyPalette } = window.G, enc = GIFEncoder(); let pal, prev;
    const px = []; for (const s of list) { const i = new Image(); i.src = `data:image/png;base64,${s.b64}`; await i.decode(); const c = new OffscreenCanvas(i.width, i.height).getContext("2d"); c.drawImage(i, 0, 0); px.push(c.getImageData(0, 0, i.width, i.height)); }
    const mix = new Uint8ClampedArray(px[0].data.length * 3); [0, px.length >> 1, px.length - 1].forEach((k, i) => mix.set(px[k].data, i * px[0].data.length));
    pal = quantize(mix, 255); const T = pal.length; pal.push([0, 0, 0]);
    px.forEach((f, k) => { const idx = applyPalette(f.data, pal.slice(0, T)), out = idx.slice(); if (prev) for (let i = 0; i < out.length; i++) if (idx[i] === prev[i]) out[i] = T; prev = idx;
      enc.writeFrame(out, f.width, f.height, { palette: k ? undefined : pal, delay: list[k].ms, transparent: k > 0, transparentIndex: T, dispose: 1 }); });
    enc.finish(); const b = enc.bytes(); let s = ""; for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode(...b.subarray(i, i + 8192)); return btoa(s);
  }, shots);
  fs.writeFileSync(file, Buffer.from(b64, "base64")); await page.close();
}

if (want("hero")) {
  const s = await open([["sidebar", 290], ["chat"]], 1100, 680, 1), shots = [];
  const snap = async (ms) => shots.push({ b64: (await s.page.screenshot()).toString("base64"), ms });
  await s.post("sidebar", sidebar()); await s.post("chat", chatStart);
  for (let k = 0; k < 10; k++) { await s.post("chat", agents(k)); await s.page.waitForTimeout(350); await snap(700); }
  await s.post("chat", chatEnd); await s.page.waitForTimeout(700);
  await s.in("chat").evaluate(() => document.querySelectorAll("*").forEach((e) => { if (e.scrollHeight > e.clientHeight + 40 && getComputedStyle(e).overflowY !== "visible") e.scrollTop = 1e6; }));
  await s.page.waitForTimeout(300); await snap(4500);
  await gif(path.join(root, "media/screenshots/hero.gif"), shots); fs.copyFileSync(path.join(root, "media/screenshots/hero.gif"), img("hero.gif")); await s.page.close();
}
const still = async (name, entry, w, h, msgs, act) => { if (!want(name)) return; const s = await open([[entry]], w, h); await s.post(entry, msgs); await s.page.waitForTimeout(900); if (act) { await act(s.in(entry), s); await s.page.waitForTimeout(600); } const shot = path.join(root, "media/screenshots", `${name}.png`); await s.page.screenshot({ path: shot }); if (name !== "catalog") fs.copyFileSync(shot, img(`${name}.png`)); await s.page.close(); };
await still("quota", "sidebar", 330, 620, [sidebar()]);
await still("analytics", "analytics", 1100, 760, analytics);
await still("map", "agents", 1000, 560, [{ type: "init", title: "Refactor the checkout flow", locale: "en" }, { ...agents(4), title: "Refactor the checkout flow" }]);
await still("studio", "studio", 1160, 640, studio, async (f) => { await f.getByText("Team presets").first().click(); await f.locator(".st-item").first().click(); });
await still("chat", "chat", 900, 540, chat, (f) => f.evaluate(() => document.querySelectorAll("*").forEach((e) => { e.scrollTop = 0; })));
await still("gemini", "chat", 760, 560, gemini);
if (want("catalog")) {
  const src = fs.readFileSync(path.join(root, "src/agy/catalog.ts"), "utf8"), out = path.join(root, "node_modules/.cache/levity-catalog.mjs");
  await build({ stdin: { contents: src, resolveDir: path.join(root, "src/agy"), loader: "ts" }, bundle: true, platform: "node", format: "esm", external: ["vscode"], outfile: out });
  const { RECOMMENDED_MCP } = await import(pathToFileURL(out));
  await still("catalog", "catalog", 1000, 640, [{ type: "init", locale: "en", tab: "mcp" }, { type: "catalog", plugins: [], mcp: RECOMMENDED_MCP, errors: [], loading: false, workspace: "C:/shop" }, { type: "installed", plugins: [], mcp: [RECOMMENDED_MCP[0].name] }]);
}
if (want("demo")) {
  const out = path.join(root, "node_modules/.cache/levity-site.mjs");
  await build({ stdin: { contents: `export { demoReplayData } from "./src/agents/demoReplay"; export { replayHtml } from "./src/agents/replay";`, resolveDir: root, loader: "ts" }, bundle: true, platform: "node", format: "esm", outfile: out, banner: { js: `import{createRequire}from"node:module";const require=createRequire(import.meta.url);` },
    plugins: [{ name: "vscode", setup(b) { b.onResolve({ filter: /^vscode$/ }, () => ({ path: "vscode", namespace: "v" })); b.onLoad({ filter: /.*/, namespace: "v" }, () => ({ contents: `const f=(s,...a)=>s.replace(/\\{(\\d+)\\}/g,(_,i)=>a[i]);module.exports={env:{language:"en"},l10n:{t:f},workspace:{getConfiguration:()=>({get:(_,d)=>d})},Uri:{},EventEmitter:class{}}` })); } }] });
  const m = await import(pathToFileURL(out)), rd = (f) => fs.readFileSync(path.join(root, "dist/webview", f), "utf8");
  fs.writeFileSync(path.join(root, "site/demo.html"), m.replayHtml(m.demoReplayData("en", version), rd("replay.js"), rd("replay.css"), VARS));
  const page = await browser.newPage({ viewport: { width: 1100, height: 680 }, deviceScaleFactor: 2 });
  page.on("pageerror", (e) => console.log("SEITENFEHLER demo", e.message));
  await page.goto(pathToFileURL(path.join(root, "site/demo.html")).href); await page.waitForTimeout(800);
  await page.locator(".rp-scrub").fill("48000"); await page.evaluate(() => document.activeElement.blur()); await page.waitForTimeout(400); await page.screenshot({ path: img("replay.png") }); fs.copyFileSync(img("replay.png"), path.join(root, "media/screenshots/replay.png"));
}
await browser.close();
for (const f of fs.readdirSync(img(""))) console.log(f, Math.round(fs.statSync(img(f)).size / 1024), "KB");
