# Levity – think in Gemini, code in Antigravity

[![Open VSX](https://img.shields.io/open-vsx/v/Levity/levity?label=Open%20VSX&color=6c63ff)](https://open-vsx.org/extension/Levity/levity)
[![Open VSX downloads](https://img.shields.io/open-vsx/dt/Levity/levity?label=downloads&color=6c63ff)](https://open-vsx.org/extension/Levity/levity)
[![VS Code Marketplace](https://img.shields.io/badge/VS%20Code-Marketplace-007ACC.svg)](https://marketplace.visualstudio.com/items?itemName=Levity.levity)
[![CI](https://github.com/YoutscheenDerEchte/levity/actions/workflows/ci.yml/badge.svg)](https://github.com/YoutscheenDerEchte/levity/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Zero Telemetry](https://img.shields.io/badge/Telemetry-Zero-brightgreen.svg)](#privacy)
[![Languages: EN · DE · ES · 简体中文](https://img.shields.io/badge/Languages-EN%20%C2%B7%20DE%20%C2%B7%20ES%20%C2%B7%20%E7%AE%80%E4%BD%93%E4%B8%AD%E6%96%87-6c63ff.svg)](#everything-else)
[![Support on Ko-fi](https://img.shields.io/badge/Ko--fi-Support%20Levity-ff5e5b.svg?logo=ko-fi&logoColor=white)](https://ko-fi.com/levity_youtscheen)

A VS Code extension with its own chat for the Antigravity CLI (`agy`) and local Claude. Ask and plan with Gemini in your browser, let Antigravity write the code, and see what every agent did and what it cost.

[![Levity Relay: ask a question in VS Code, paste it into Gemini, paste the answer back and apply the change](media/screenshots/relay-ask.gif)](https://youtscheenderechte.github.io/levity/#relay)

**[▶ Watch the video (1:22)](https://youtscheenderechte.github.io/levity/#relay)** · **[Try the live demo in your browser](https://youtscheenderechte.github.io/levity/)** – nothing to install.

- **Think in the browser:** Levity Relay hands your question and the matching files to the Gemini web app. You paste the answer back and apply it as a diff. It uses no Antigravity quota.
- **See inside:** live cards, a map and a replay for every subagent.
- **Watch your quota:** usage, forecast, a receipt per answer, and a stop for runaway loops.
- **Build teams:** give agents their own model, tools and instructions, then start them with one click.
- **Stay private:** no telemetry, no server, open source (MIT).

## Quick start

1. **Install Levity** – from the [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=Levity.levity),
   or from [Open VSX](https://open-vsx.org/extension/Levity/levity) in editors that use it.
2. **Pick your backend** – the sidebar installs the Antigravity CLI (`agy`) and signs you in if you don't have it yet.
   Prefer Claude? Click **Use Claude instead** and enter your own Anthropic API key – `agy` is not required.
3. **Chat** – open the Levity sidebar and start a session. Subagents show up as live cards.

## Levity Relay: ask Gemini in your browser

Many prompts aren't coding at all, they are questions about your own project. Hand those to the Gemini web app and keep Antigravity for the code. It uses **no Antigravity quota**.

1. **Copy.** Click **Levity Relay**. Levity packs your question with the files that match it.
2. **Ask.** Paste it into Gemini and send. Talk as long as you like, then type `/handoff`.
3. **Paste back.** Copy Gemini's block and click **Paste answer**. Look at the changes, apply them with one click, undo them with another.

You send everything yourself. Levity never reads or controls the Gemini page. That means some copying and pasting. Making it less is what comes next.

**Good to know:** Levity finds files by the words in your question and by imports. It can miss code that uses a function under an unrelated name. Add such files yourself, or let your agent check the impact before you change something big.

| Way to work | What it does | Command |
| --- | --- | --- |
| **Ask** | Talk about your code | `/relay` |
| **Plan** | Gemini plans, your agent builds it | `/relay-plan` |
| **Grill me** | Gemini asks you questions until the task is clear | `/relay-grill` |
| **Review** | Bugs, edge cases and missing tests | `/relay-review` |
| **Second opinion** | Should you keep what your agent just changed? | `/relay-opinion` |

Inside the Gemini chat you can switch at any time with `/ask`, `/plan`, `/grill-me`, `/review` and `/handoff`.

**Keys are blacked out before you copy.** Levity looks for keys and passwords and hides the ones it finds. Check the package yourself too, no scanner finds everything.

![Levity finds an API key, hides it from Gemini, and applies the change with the new config file](media/screenshots/relay-secrets.gif)

<details>
<summary><strong>What do the @@ lines in Gemini's block mean?</strong></summary>

Gemini writes them for Levity. You only copy the block.

| Line | Meaning |
| --- | --- |
| `@@LEVITY 14fdd9fd` | The number of your question |
| `@@ANSWER` | The answer you read in the chat |
| `@@EDIT src/discount.ts` | A change to this file |
| `@@SEARCH` | Find this code. If it is empty, a new file is created |
| `@@REPLACE` | Put this in its place, once you click **Apply** |
| `@@NEED test/cart.test.ts` | Gemini wants to see another file. One click adds it |
| `@@END` | The block is complete. If it is missing, you copied too early, and Levity tells you |

</details>

## See what happened

![Levity in VS Code: three subagents work in parallel in the chat, then the changed files and the quota receipt with the cost per agent appear](media/screenshots/hero.gif)

![Swarm replay: one lane per agent, the token curve on top, activity, files and messages below](media/screenshots/replay.png)

- **Subagent cards** in the chat show steps, status, model and tokens while agents work.
- **The agent map** shows who started whom, as a tree or a timeline. Restart any agent on another model from there.
- **Replay** lets you scrub through a finished run, jump to errors and spikes, compare two runs, or continue from any point in a new chat.

## Keep your quota under control

Levity doesn't give you more quota. It shows where it goes, helps you spend less, and keeps you working when it is empty.

<img src="media/screenshots/quota.png" width="330" alt="Levity sidebar: percent used per quota, reset times, forecast and sessions">

- **Live usage and forecast** in the sidebar and status bar, with the time of the next reset.
- **A receipt after each answer:** cost per agent and how much came from the prompt cache.
- **Loop protection:** confirmed tool loops are stopped automatically. Limits per answer and per day are optional.
- **When a quota runs out:** continue on another model of your plan, on Claude, or on your own Gemini API key – or let Levity send your message after the reset.

![Usage Analytics: quota used, tokens, cache hit rate and daily activity](media/screenshots/analytics.png)

## Build your own team

![Agent Studio: a team of four agents in three stages, as a form and as a visual board](media/screenshots/studio.png)

Create agents with a form, connect them on a board and run them in parallel or in stages. Teams are plain YAML files you can keep in Git.

## A chat made for code

![Chat: Antigravity fixes a bug in cart.ts, with a side-by-side diff, the test result, the changed files and the quota receipt](media/screenshots/chat.png)

Side-by-side diffs, undo for every changed file, **Fix with Antigravity** from the light bulb, and full-text search across your sessions.

![Plugins and MCP servers: recommended servers, added with one click](media/screenshots/catalog.png)

Add plugins and MCP servers with one click, or bring your own.

> Levity is an independent open-source project. It is **not affiliated with, endorsed by or sponsored by Google or Anthropic.**
> "Antigravity" and "Gemini" are trademarks of Google LLC.
> Found a bug or missing something? Sidebar → bug icon, or **Levity: Report a Problem**.

## FAQ

**Does Levity lift Antigravity's quota limits?**
No. Levity uses your own plan exactly as Antigravity does. It shows where your quota goes, helps you spend less of it, and
continues on another model of **your** plan or – if you set it up – on **your own** Gemini API key.

**Is this allowed by Google's terms?**
Levity runs Google's unmodified `agy` over the agent client protocol, which Section 6 of the
[Antigravity Additional Terms](https://antigravity.google/terms) names as a permitted way to wrap it. Details in
[How it works](#how-it-works--and-what-is-unofficial). Google decides how its terms apply – check them yourself.

**What does the Gemini reserve cost?**
It is off until you set it up. Requests in the reserve are billed to your own Google Cloud project; Google AI Pro
includes monthly Cloud credits you can claim in AI Studio. Set a spending limit there.

**Which editors are supported?**
VS Code 1.90 or newer (VS Code Marketplace). Editors that install extensions from Open VSX can install Levity from
there. Levity talks to the Antigravity CLI (`agy`) and/or local Claude Code over ACP (`@agentclientprotocol/claude-agent-acp`).

**Does it run in the Antigravity IDE?**
Not tested yet. Levity is built and used in VS Code. The Antigravity IDE can install extensions from Open VSX, so it may work.
If you try it, please [tell us what happens](https://github.com/YoutscheenDerEchte/levity/issues).

**Does Gemini read everything I paste?**
In a test it did: pasted code arrived complete up to about 60,000 tokens (one account, model Helium). A package has about
15,000 tokens by default. If something doesn't fit, Levity shortens it and marks the spot.

**Does Levity send my code anywhere?**
No. Levity has no server and collects no telemetry. Your prompts go only to the local ACP backend you chose (`agy` or
Claude Code ACP). Usage Analytics (`events.jsonl`) stays 100% local and never stores prompt text. With "Ask Gemini via
the clipboard", **you** paste the package into the Gemini app yourself – see [Privacy](#privacy).

## Everything else

<details>
<summary>All features in detail</summary>

### Agents and replay

- **Subagent cards** right in the chat: live steps, status, model, tokens – nested agents included.
- **Agent map (Tree & Timeline)**: a live tree and wave-clustered timeline of the main agent and all subagents, with per-agent token/cache KPIs, quick filters (*Active*, *Latest wave*, *Most expensive*, role/model search), and the messages flowing between them.
- **Swap the model and rerun**: hover any agent to see its model, brief and definition – and restart it with
  Flash Lite, Flash or Pro in one click.
- **Quota & Cache receipt** after each answer: what it cost per agent, plus live prompt-cache hit rate (`⚡ 91% cached` / `❄ cache miss` with probable cause).
- **Time-Travel Swarm Replay & A/B Run Compare**: scrub a finished run with a synchronized token & prompt-cache burn curve, jump straight to anomalies (*Errors*, *Cache drops*, *Spikes*), inspect the live cursor file trace, **Fork from here** into a new chat, or compare two runs side by side (KPI deltas, normalized burn overlay, edited-file diff matrix, Markdown benchmark copy, and offline SHA-256 CSP HTML export).
- **Active Quota Firewall (Swarm Watchdog)**: detects looping, stalled, or high-burn subagents and can automatically stop confirmed tool loops (`levity.watchdogAction`, `levity.watchdogSensitivity`) before they drain your weekly quota.

### Quota

**See it coming**
- **% used, live** in the sidebar and the status bar – with a time marker that shows how much of the window has
  passed, so you see at a glance whether you are ahead of the pace.
- **Forecast**: "At this pace: empty Saturday 06:00".
- **100% Local Usage Analytics** (`/analytics`, `Levity: Open Usage Analytics`, sidebar chart bar): KPI cards for
  *Today*, *7 days*, *30 days*, and *All time* (weekly quota %, tokens & cache hit rate, estimated Gemini Reserve API spend,
  and Levity savings interventions), daily charts, per-model / per-role / per-project breakdowns, actionable savings tips,
  and CSV/JSON export – stored locally with zero telemetry and no prompts saved.
- **Prompt Cache Health & Diagnostics**: live per-turn cache hit pills, an honest probabilistic cache warmth indicator
  in the composer (`~warm`, `uncertain`, `cold`), and a miss-cause breakdown (*Idle > 5 min*, *Model switch*, *Upstream / context*)
  in Usage Analytics.

**Spend less**
- **Active Quota Firewall**: automatically stop confirmed subagent tool loops (`levity.watchdogAction`, `levity.watchdogSensitivity`),
  enforce a per-answer budget (`levity.answerBudget`, `levity.answerBudgetAction`), and set an optional daily weekly-quota
  self-limit (`levity.dailyQuotaLimit`) with 1-click handoff or override.
- **Eco-Context & smart compact guard**: avoids re-sending unchanged active editor files in the same chat (`levity.ecoContext`)
  and calm `/compact` hints that follow the prompt cache: nothing below `levity.compactHintTokens` (default `200000`)
  while it is warm, and a new session first once it has expired.
- **Levity Relay** (button next to the input field): simple questions go with project context – and
  optionally the last 2 chat turns (redacted by the secret scanner) – to the Gemini web app you use yourself with zero
  Antigravity quota used. A card walks you through the three
  steps – paste, copy the answer, **Paste answer** – and one click applies and saves all suggested changes.
- **Restart a subagent on Flash Lite** in one click, and **compact** a long conversation from the context meter.

**Keep working**
- **Switch within your plan – right in the sidebar**: expand *"When a quota runs out"* inside the sidebar quota card
  to choose *Other model* (free, within your plan), *Stay on Gemini* (Gemini reserve first), or *Off*, and pick a
  preferred fallback model. Levity automatically continues on another quota group (Gemini ↔ Claude) and switches back
  once your model has quota again.
- **Local Claude ACP Backend (Multi-ACP)**: switch the sidebar to **Claude** (`Antigravity | Claude`) or run
  `Levity: New Claude Session (ACP)` to chat directly with Claude via `@agentclientprotocol/claude-agent-acp` using your
  own Anthropic API key or an existing Claude Code sign-in (**no Antigravity quota**) – no Claude Code extension and no `agy` needed, with live 5h/weekly quota bars, model/mode/effort pickers,
  1-click adapter installation, and a **Continue in Claude** button right on exhausted Antigravity quota cards.
- **Gemini reserve** (opt-in): when **every** quota of your plan is used up, the chat continues on **your own Gemini
  API key** and moves back once your plan has quota again (syncing the reserve conversation back cleanly). Enter your
  AI Studio prepaid balance in the sidebar to track estimated spend on a progress bar with a draggable stop-limit slider.
- **Run when quota is back**: Levity keeps your message and sends it after the reset.

### Agent Studio

- **Agent Studio**: create subagents with a form instead of hand-written Markdown – model, tools, shell policy,
  instructions – and give each agent **its own MCP servers, plugins and skills**.
- **Team builder & Git-native YAML teams**: members run in parallel or in stages. Build teams in a form and on a visual
  board side by side; drag, cut and re-wire connections like in a node editor. Teams are saved as Git-friendly YAML files
  (`.agents/teams/*.yaml` in your workspace or `~/.gemini/config/teams/*.yaml` globally).
- **One click to run**: a team starts in a new chat; the agent map shows it working, stage by stage.
- **Nothing gets lost**: unsaved agents and teams stay as drafts when you switch between them and are clearly marked.
- Your agents and teams have their own section in the sidebar.

### Chat, sidebar and more

- **Goal mode** (`/goal`): a goal bar with status, running time and pause / continue / end.
- **Teamwork** (`/teamwork`) view: members, their status and model. *Experimental – see below.*
- **Sidebar**: account and live quota (5-hour and weekly), searchable session list, agents & teams, MCP servers, plugins,
  skills and schedules.
- **Plugins & MCP servers**: browse agy's official and partner plugin catalogs (search, categories, recommendations
  for developers) and a curated list of proven MCP servers – install with one click (`/plugins`). **Add your own**:
  any MCP server (URL or command, with headers or environment variables), plugin or skill from a URL, a GitHub address
  or a folder.
- **Chat in an editor tab**: Markdown, thinking, tool calls, permission cards, plans, diffs in VS Code's diff view.
  Compact terminal blocks (folded when they succeed, exit-code badge, no filler lines); paths shown relative to the
  workspace. The running prompt stays pinned at the top while the answer scrolls.
- **Composer**: model, mode and thinking level; `@` files; the active file, selection and problems as context chips;
  paste or drop images; queued messages shown while Antigravity works.
- **Slash menu** with search and Tab completion: all Antigravity commands plus Levity commands such as
  `/model`, `/export`, `/log`, `/changes`, `/prompts`.
- **Side-by-side diffs in the chat**: old left, new right, changed words highlighted. "Show diff" opens the whole file
  in VS Code's diff view; optionally also with **Accept** / **Reject** when agy asks for permission.
- **Changed files** after every answer, with diff and undo.
- **Switching within your plan – details**: if agy had already started working when a quota ran out, Levity does not
  repeat your message but tells agy to check the files and continue. `levity.fallbackModel` sets a preferred model.
- **Gemini reserve – details** (`Levity: Set up Gemini reserve`): the reserve is a second, unchanged `agy acp`
  process. The chat's mode is restored first and checked – if the reserve doesn't offer it (e.g. `auto`), the chat
  stays on your plan. Enter your prepaid AI Studio balance in the sidebar to track estimated spend on a progress bar
  with a draggable stop-limit slider (defaults to 90%). The sidebar shows the reserve's state under the account;
  `Levity: Remove Gemini reserve` deletes the key.
- **Levity Relay – details** (the **Levity Relay** button, or the editor context menu): Levity builds a package locally – question, selection, open file, `@` files, their direct imports, problems,
  git diff, a short project map and `AGENTS.md` / `GEMINI.md` / README – and shows it first: level (*Question only*,
  *Normal*, *Large*), every part with its token estimate and a checkbox, and possible secrets it redacted.
  **Copy & open Gemini** copies the package and opens the Gemini web app beside the editor (its own window by
  default; VS Code's built-in browser or your normal browser if you prefer). You paste and send it there yourself, copy the answer (after a longer chat, type
  `/handoff` there first and copy the summary block) and click **Paste answer**. One click applies and saves all suggested
  changes, another one undoes them; you can view each diff first. If Gemini asks for more files, one click packs just those. Follow-up questions in the same
  Gemini chat only send what is new or changed. **Pass question & answer to Antigravity** puts both into the input field.
  Levity never controls, reads or changes the Gemini page, and the handoff never calls agy.
- **Fits your layout**: works in narrow sidebars and split editors, with the keyboard, and in high contrast themes; numbers
  and dates follow your language.
- **Quota warning** before you send when every quota is used up (or switching is off); new sessions switch to a model
  that still has quota.
- **Context meter**: click it to compact the conversation (`/compact`); it turns orange from 80 %.
- **Editor markers** for lines Antigravity changed (gutter and scrollbar) and a **Fix with Antigravity** quick fix on problems.
- **Remote Control**: continue your Antigravity sessions in the browser at [antigravity.google.com](https://antigravity.google.com) –
  also on your phone – with the same Google account (`agy remote-control`). Started and stopped from the sidebar.
- **Account help**: when Google rejects an account ("Eligibility check failed"), Levity explains why and links to Google's fix.
- Export as Markdown, command log, prompt library, tokens per answer, notifications, accent colours,
  setup assistant for installing and signing in to agy.
- English, German, Spanish and Simplified Chinese – follows VS Code or set `levity.language`.

</details>

## Requirements

- VS Code 1.90 or newer.
- The [Antigravity CLI](https://antigravity.google/docs/cli) (`agy`) 1.5 or newer, signed in – and/or the
  optional Claude ACP backend (`@agentclientprotocol/claude-agent-acp`). The Claude Code extension is **not** required:
  the adapter's npm install brings Anthropic's unmodified Claude Code program along. Claude needs your own Anthropic API key
  (`Levity: Enter Anthropic API key (Claude)`, billed to your Console account) or an existing Claude Code sign-in; Levity has no Claude login of its own.
  Levity does **not** ship `agy` or Claude Code. It detects both automatically or uses `levity.agyPath`,
  `levity.claude.acpPath`, and `levity.claude.executablePath`. If `agy` is missing, the sidebar guides you through
  installing it; if the Claude ACP adapter is missing, the Claude card offers a 1-click install into VS Code's storage.

## How it works – and what is unofficial

Levity starts `agy acp` – and optionally `@agentclientprotocol/claude-agent-acp` for Claude sessions – and talks to both
over the open [Agent Client Protocol](https://agentclientprotocol.com). Chat, tools, permissions, models and sessions all
use this official interface.

**Google's Antigravity terms:** Section 6 of the [Antigravity Additional Terms](https://antigravity.google/terms)
allows wrapping the unmodified agy with a third-party user interface via the agent client protocol. Levity is built
to stay within that: it runs Google's unmodified `agy`, lets agy do the sign-in, never reads or uses your sign-in
tokens, is no model proxy and never shares a plan between people. Every prompt starts from something you do. Where
Levity continues on its own (another model of your plan when a quota runs out, "Run when quota is back"), it stays on
your own plan – turn it off with `levity.quotaFallback: off`. The Gemini reserve uses your own Gemini API key, the route
Google names for other tools. Google decides how its terms apply; check them yourself.

**The agent views use undocumented data.** Subagent cards, the agent map, teamwork and swarm views, the swarm replay,
the watchdog, quota receipts and the full-text search read agy's internal
folder `~/.gemini/antigravity-cli/brain/…/.system_generated/`. It is not a public API and may change with any agy update.
Levity was tested with **agy 1.5.27** and checks the folder's structure before using it:

- Unknown structure → the agent views are hidden with a short note ("not available with this agy version"); the chat keeps working.
- Other agy versions are tried, but count as untested.

Levity only **reads** this folder; it never writes to it.

**Gemini reserve:** the reserve process runs with its own home folder inside Levity's VS Code storage, because agy's
API-key sign-in applies to every agy process of the same home – your normal agy keeps your Google sign-in. To move a
chat, Levity copies that one session's files (`conversations/<id>.db*`, `implicit/<id>.pb`, `brain/<id>/`) into the
reserve and resumes it there. agy keeps the original open, so on the way back your normal agy reopens its own copy and
gets a short summary of what happened in the reserve with your next message. Only sessions your normal agy never
opened (e.g. a branch created in the reserve) are copied back into `~/.gemini/antigravity-cli`.

**Experimental:** the teamwork and swarm views were only tested briefly and are marked as experimental in the UI.

## Privacy

- **No telemetry.** Levity collects no usage data and contacts no server of its own.
- **Usage Analytics** writes only aggregate turn/token/quota/intervention metrics to a bounded local `events.jsonl` file inside VS Code's global storage – prompts and code are never stored, and you can export or clear it anytime.
- **Local Claude ACP (optional):** runs `@agentclientprotocol/claude-agent-acp` locally using your own Anthropic API key or an existing Claude Code sign-in. If you enter a key, Levity checks it once with
  `GET https://api.anthropic.com/v1/models`, keeps it in VS Code's secret storage, and passes it only to the local Claude process (commands Claude runs can read it from their environment). Levity never reads Claude sign-in tokens, does not accept subscription tokens, and drops email addresses and organization names from status updates.
- Network access by Levity itself: when you open **Plugins & MCP servers**, it downloads agy's public
  plugin catalogs from `www.gstatic.com` (the same files `agy plugin install` uses). Nothing is sent along.
- **Gemini reserve (only if you set it up):** Levity checks the key once with
  `GET https://generativelanguage.googleapis.com/v1beta/models` (key in the `x-goog-api-key` header, not in the URL).
  After that, only the reserve's agy process talks to the Gemini API with your key. The key is stored only in VS Code's
  secret storage, passed only in the environment of the reserve process (so commands agy runs there can read it) and
  replaced by `«API key»` in every log and error message. Levity never reads or reuses your Google sign-in.
- Your prompts go only to agy, which talks to Google's services under your account.
- **Ask Gemini via the clipboard:** Levity builds the package locally (files, project map, `git diff`), copies it to
  the clipboard and opens the Gemini web page – nothing else. **You** paste it into the Gemini app and send it, so
  Google's terms and privacy rules for the Gemini app apply to it; don't hand over confidential code. Files such as
  `.env*`, keys, certificates and credentials are never included, `.gitignore` is respected, and text that looks like
  a secret is redacted unless you lift a redaction yourself. Levity reads the clipboard only when you click
  **Paste answer**, writes no context file into your project, and never controls, reads or changes the Gemini page.
  Levity is not affiliated with or endorsed by Google; "Gemini" only names the web app you use yourself.
- **Remote Control** is off until you start it. agy then runs a background service that connects this computer to
  Antigravity Remote Control for your Google account, until you stop it or sign out of your computer.
- A **replay export** is a local HTML file you save yourself. It contains the session's prompts and answers – check it before you share it.
- Settings and saved prompts stay in VS Code's local storage.

## Settings

<details>
<summary>All settings</summary>

In VS Code they are sorted into five groups: *General*, *Chat*, *Quota & context*, *Quota Firewall* and *Gemini (Web)*.

| Setting | Default | |
|---|---|---|
| `levity.agyPath` | – | Path to `agy`, if it is not found automatically |
| `levity.defaultProvider` | `agy` | Default backend for new sessions: `agy` (Antigravity) or `claude` (local Claude ACP) |
| `levity.claude.acpPath` | – | Optional path to `@agentclientprotocol/claude-agent-acp` (`dist/index.js`) |
| `levity.claude.executablePath` | – | Optional path to the native `claude` / `claude.exe` binary |
| `levity.defaultModel` / `levity.defaultMode` | – / `default` | Model and mode for new sessions |
| `levity.defaultThinking` | – | Thinking level for new sessions (low, medium, high), also for team presets and "Fix with Antigravity" |
| `levity.openDiffOnEdit` | `false` | Also open whole-file diffs in editor tabs: Accept / Reject when agy asks to change a file, Undo after files agy changed without asking |
| `levity.notifications` | `true` | Notify when a longer answer finishes or permission is needed while VS Code is in the background |
| `levity.notificationSound` | `false` | Play a gentle chime when a longer answer finishes or permission is needed |
| `levity.accent` | `feather` | Accent colour: feather, ocean, forest, sunset, mono |
| `levity.quotaReceipts` | `true` | Show a quota & cache receipt after each answer |
| `levity.answerBudget` | `0` | Warn or auto-stop when one answer uses more than this % of a weekly quota (0 = off) |
| `levity.answerBudgetAction` | `autoStop` | Action when `levity.answerBudget` is reached: `autoStop` or `warn` |
| `levity.dailyQuotaLimit` | `0` | Optional daily self-imposed limit in % of a weekly quota (0 = off) |
| `levity.quotaFallback` | `auto` | When a model's quota is used up: `auto` continues on another model of your plan, `sameModel` keeps Gemini on Gemini (Gemini reserve first, if set up), `off` asks first as before |
| `levity.fallbackModel` | – | Preferred model to continue with (ID such as `claude-sonnet-5-5`, or its name); empty = first model with quota |
| `levity.sidebar.hiddenQuotaGroups` | `[]` | Hide quota groups in the sidebar and status bar by part of their name, e.g. `["claude", "gpt"]`. Model switching is not affected |
| `levity.gemini.maxTokens` | `15000` | Size limit of a "Gemini (Web)" package at level *Normal* (tokens estimated as characters / 4). Shortened in this order: project map, thoughts, imports, recent chat context, diff, project knowledge, open file; never the question or the selection. *Large* only warns |
| `levity.gemini.openIn` | `app` | Where "Copy & open Gemini" opens the Gemini web app: `app` (a separate Chrome/Edge app window), `integrated` (VS Code's built-in browser beside the editor; sign in to Gemini there once), or `external` (your normal browser) |
| `levity.gemini.slimHandoff` | `false` | Leave out project knowledge and project map when a Levity Notebook Pack is attached to your Gemini Notebook |
| `levity.gemini.notebookPath` | – | Output file or folder for the Notebook Pack; empty = `.levity/notebook-context.md` |
| `levity.watchdog` | `true` | Watch subagents for loops, stalls, or rapid token burn |
| `levity.watchdogAction` | `autoStopLoops` | Watchdog enforcement: `autoStopLoops`, `autoStopAll`, or `warn` |
| `levity.watchdogSensitivity` | `balanced` | Watchdog thresholds: `strict`, `balanced`, or `relaxed` |
| `levity.compactHintTokens` | `200000` | Calm hint about `/compact` once context reaches this many tokens (0 = only when the window is nearly full) |
| `levity.ecoContext` | `true` | Avoid re-sending the active editor file when it was already shared unchanged in the same chat |
| `levity.highlightAgentChanges` | `true` | Mark lines Antigravity changed in the editor gutter and scrollbar |
| `levity.fixWithAgy` | `true` | Offer "Fix with Antigravity" as a quick fix on problems |
| `levity.language` | `auto` | Language of the Levity interface: auto (VS Code), en, de, es, zh-cn |
| `levity.startAnimation` | `true` | Show the logo animation when the sidebar opens for the first time |

</details>

## Development

```sh
npm ci
npm run typecheck && npm test
npm run package          # builds levity-<version>.vsix
npm run tour             # opens an isolated VS Code with the newest .vsix and saves screenshots to .tour/shots
npm run tour -- --live   # … including a real agy prompt (uses quota; the session is deleted afterwards)
npm run build && npm run site   # regenerates the website and README pictures from sample data
npm run check:brain      # after an agy update: does agy's brain folder still look the way Levity reads it?
```

## Support & Sustainability

Levity is 100 % open source (MIT), free to use, and collects **zero telemetry**.
Keeping Subagent Cards, the Agent Map, Quota Receipts, and Swarm Replay working smoothly means reverse-engineering and tracking `agy`'s undocumented internal `brain` layout across every CLI release.

If Levity saves you quota, time, or debugging headaches — or if your team relies on rapid `agy`-compatibility updates — you can support ongoing maintenance on [Ko-fi](https://ko-fi.com/levity_youtscheen). ♥

## License

MIT
