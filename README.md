# Levity – open Antigravity's black box

[![CI](https://github.com/YoutscheenDerEchte/levity/actions/workflows/ci.yml/badge.svg)](https://github.com/YoutscheenDerEchte/levity/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Zero Telemetry](https://img.shields.io/badge/Telemetry-Zero-brightgreen.svg)](#privacy)
[![Languages: EN · DE · ES · 简体中文](https://img.shields.io/badge/Languages-EN%20%C2%B7%20DE%20%C2%B7%20ES%20%C2%B7%20%E7%AE%80%E4%BD%93%E4%B8%AD%E6%96%87-6c63ff.svg)](#everything-else)
[![Support on Ko-fi](https://img.shields.io/badge/Ko--fi-Support%20Levity-ff5e5b.svg?logo=ko-fi&logoColor=white)](https://ko-fi.com/levity_youtscheen)

**See what your agents do. Then shape how they work.**

Levity is a visual agent chat and observability cockpit for the Antigravity CLI (`agy`) in VS Code — fully localized in **English, Deutsch, Español, and 简体中文**, with **zero telemetry**. agy hands work to subagents, teams and swarms – Levity shows you who does what, what it costs, and lets you change it in one click.

> Found a bug or missing something? Please report it
> (sidebar → bug icon, or **Levity: Report a Problem** – opens a GitHub issue with your versions filled in).
>
> Levity is an independent open-source project. It is **not affiliated with, endorsed by or sponsored by Google or Anthropic.**
> "Antigravity" and "Gemini" are trademarks of Google LLC.

## 1 · See inside

Usually agy is a black box: you send a prompt, wait, and get an answer. To improve your prompts and your results,
you need to see what happened under the hood.

![Three subagents run in parallel: live agent cards in the chat, the agent map with a nested subagent, a hover card that restarts the Bug Hunter with another model, and the quota receipt with the cost per agent](media/screenshots/blackbox.gif)

- **Subagent cards** right in the chat: live steps, status, model, tokens – nested agents included.
- **Agent map**: a live tree of the main agent and all subagents, with the messages flowing between them.
- **Swap the model and rerun**: hover any agent to see its model, brief and definition – and restart it with
  Flash Lite, Flash or Pro in one click.
- **Quota receipt** after each answer: what it cost, per agent.
- **Swarm replay**: replay a finished run as a timeline – one lane per agent, every step and message. Export it as a
  single HTML file to share.
- **Swarm watchdog**: warns when a subagent loops, stalls or burns tokens fast – with one click to restart it on Flash Lite.

![Swarm replay: one lane per agent, the scrubber runs through the session and shows each step](media/screenshots/replay.gif)

## 2 · Then shape it

Once you see how your agents work, take control: define your own agents and orchestrate them as a team.

![Agent Studio: an agent gets its own MCP server and skill, a team is built with clicks and re-wired like a node editor, then runs in a new chat stage by stage](media/screenshots/studio.gif)

- **Agent Studio**: create subagents with a form instead of hand-written Markdown – model, tools, shell policy,
  instructions – and give each agent **its own MCP servers, plugins and skills**.
- **Team builder**: members run in parallel or in stages. Build it in a form and on a visual board side by side; drag,
  cut and re-wire connections like in a node editor.
- **One click to run**: a team starts in a new chat; the agent map shows it working, stage by stage.
- Your agents and teams have their own section in the sidebar.

## More highlights

- **Goal mode** (`/goal`): a goal bar with status, running time and pause / continue / end.
- **Teamwork** (`/teamwork`) and **swarm** (`/swarm`) views: members, their status and model, and the swarm's message board.
  *Experimental – see below.*
- **Project page**: every session has a button that opens its project in a tab – rules (`AGENTS.md`, `GEMINI.md`,
  `.agents/rules`), agents and teams, skills and workflows, MCP servers, plugins and config files, the agy project with its
  permissions, and every session with its brain folder: a readable log per agent and subagent, step outputs, scratch files
  and uploads.

**Fix with agy** – straight from the light bulb on a TypeScript error:

![Quick fix "Fix with agy" on a type error in cart.ts; agy reads the file, fixes the line and the diff shows up in the chat](media/screenshots/fix.gif)

**Full-text session search** – finds words in your prompts and in agy's answers:

![Typing "missing tests" in the sidebar search finds the matching session with a highlighted snippet](media/screenshots/search.gif)

## Screenshots

![Chat with the Levity sidebar: agy fixes a bug in cart.ts – side-by-side diff with the changed words highlighted, a compact terminal block with exit badge, the changed-files card and the quota receipt](media/screenshots/chat.png)

![Plugins & MCP servers: agy's plugin catalog with search, categories and recommendations for developers, install with one click – plus a tab to add your own](media/screenshots/catalog.png)

## Everything else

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
  paste or drop images; queued messages shown while agy works.
- **Slash menu** with search and Tab completion: all agy commands plus Levity commands such as
  `/model`, `/export`, `/log`, `/changes`, `/prompts`.
- **Side-by-side diffs in the chat**: old left, new right, changed words highlighted. "Show diff" opens the whole file
  in VS Code's diff view; optionally also with **Accept** / **Reject** when agy asks for permission.
- **Changed files** after every answer, with diff and undo.
- **Keeps going when a quota runs out**: the same chat continues without asking on a model from another quota group
  of your plan (Gemini ↔ Claude) and switches back to your model by itself as soon as its quota is back. Every switch
  shows up as one note in the chat. If agy had already started working, Levity does not repeat your message but tells
  agy to check the files and continue. Off with `levity.quotaFallback: off`.
- **Quota warning** before you send when every quota is used up (or switching is off); new sessions switch to a model
  that still has quota. **Run when quota is back**: Levity keeps the message and sends it automatically after the reset.
- **Quota forecast** in the sidebar: "At this pace: empty Saturday 06:00".
- **Context meter**: click it to compact the conversation (`/compact`); it turns orange from 80 %.
- **Full-text session search**: the sidebar search also finds words in your prompts and agy's answers, with a snippet.
- **Editor markers** for lines agy changed (gutter and scrollbar) and a **Fix with agy** quick fix on problems.
- **Remote Control**: continue your agy sessions in the browser at [antigravity.google.com](https://antigravity.google.com) –
  also on your phone – with the same Google account (`agy remote-control`). Started and stopped from the sidebar.
- **Account help**: when Google rejects an account ("Eligibility check failed"), Levity explains why and links to the fix.
- Export as Markdown, command log, prompt library, tokens per answer, notifications, accent colours,
  setup assistant for installing and signing in to agy.
- English, German, Spanish and Simplified Chinese – follows VS Code or set `levity.language`.

## Requirements

- VS Code 1.90 or newer.
- The [Antigravity CLI](https://antigravity.google/docs/cli) (`agy`) 1.5 or newer, signed in.
  Levity does **not** ship `agy`. It finds your installation (PATH, `%LOCALAPPDATA%\agy\bin`, `~/.gemini/bin`, `~/.local/bin`)
  or uses the `levity.agyPath` setting. If agy is missing, the sidebar guides you through installing it.

## How it works – and what is unofficial

Levity starts `agy acp` and talks to it over the open [Agent Client Protocol](https://agentclientprotocol.com).
Chat, tools, permissions, models and sessions all use this official interface.

**The agent views use undocumented data.** Subagent cards, the agent map, teamwork and swarm views, the swarm replay,
the watchdog, quota receipts and the full-text search read agy's internal
folder `~/.gemini/antigravity-cli/brain/…/.system_generated/`. It is not a public API and may change with any agy update.
Levity was tested with **agy 1.5.27** and checks the folder's structure before using it:

- Unknown structure → the agent views are hidden with a short note ("not available with this agy version"); the chat keeps working.
- Other agy versions are tried, but count as untested.

Levity only **reads** this folder; it never writes to it.

**Experimental:** the teamwork and swarm views were only tested briefly and are marked as experimental in the UI.

## Privacy

- **No telemetry.** Levity collects no usage data and contacts no server of its own.
- The only network access by Levity itself: when you open **Plugins & MCP servers**, it downloads agy's public
  plugin catalogs from `www.gstatic.com` (the same files `agy plugin install` uses). Nothing is sent along.
- Your prompts go only to agy, which talks to Google's services under your account.
- **Remote Control** is off until you start it. agy then runs a background service that connects this computer to
  Antigravity Remote Control for your Google account, until you stop it or sign out of your computer.
- A **replay export** is a local HTML file you save yourself. It contains the session's prompts and answers – check it before you share it.
- Settings and saved prompts stay in VS Code's local storage.

## Development

```sh
npm ci
npm run typecheck && npm test
npm run package          # builds levity-<version>.vsix
npm run tour             # opens an isolated VS Code with the newest .vsix and saves screenshots to .tour/shots
npm run tour -- --live   # … including a real agy prompt (uses quota; the session is deleted afterwards)
npm run check:brain      # after an agy update: does agy's brain folder still look the way Levity reads it?
```

## Settings

| Setting | Default | |
|---|---|---|
| `levity.agyPath` | – | Path to `agy`, if it is not found automatically |
| `levity.defaultModel` / `levity.defaultMode` | – / `default` | Model and mode for new sessions |
| `levity.defaultThinking` | – | Thinking level for new sessions (low, medium, high), also for team presets and "Fix with agy" |
| `levity.openDiffOnEdit` | `false` | Also open whole-file diffs in editor tabs: Accept / Reject when agy asks to change a file, Undo after files agy changed without asking |
| `levity.notifications` | `true` | Notify when a longer answer finishes or agy needs permission while VS Code is in the background |
| `levity.accent` | `feather` | Accent colour: feather, ocean, forest, sunset, mono |
| `levity.quotaReceipts` | `true` | Show a quota receipt after each answer |
| `levity.answerBudget` | `0` | Warn when one answer uses more than this % of a weekly quota (0 = off) |
| `levity.quotaFallback` | `auto` | When a model's quota is used up: `auto` continues on another model of your plan, `sameModel` keeps Gemini on Gemini (reserve first, once available), `off` asks first as before |
| `levity.fallbackModel` | – | Preferred model to continue with (ID such as `claude-sonnet-5-5`, or its name); empty = first model with quota |
| `levity.watchdog` | `true` | Warn about subagents that loop, stall or burn tokens fast |
| `levity.highlightAgentChanges` | `true` | Mark lines agy changed in the editor gutter and scrollbar |
| `levity.fixWithAgy` | `true` | Offer "Fix with agy" as a quick fix on problems |
| `levity.language` | `auto` | Language of the Levity interface: auto (VS Code), en, de, es, zh-cn |
| `levity.startAnimation` | `true` | Show the logo animation when the sidebar opens for the first time |

## Support & Sustainability

Levity is 100 % open source (MIT), free to use, and collects **zero telemetry**.
Keeping Subagent Cards, the Agent Map, Quota Receipts, and Swarm Replay working smoothly means reverse-engineering and tracking `agy`'s undocumented internal `brain` layout across every CLI release.

If Levity saves you quota, time, or debugging headaches — or if your team relies on rapid `agy`-compatibility updates — you can support ongoing maintenance on [Ko-fi](https://ko-fi.com/levity_youtscheen). ♥

## License

MIT
