# Changelog

## 0.11.1 – 2026-12-23

- **Clearer store page**: Levity Relay comes first, the short description says what Levity does, and the FAQ answers the first questions from users. No changes to the extension itself.

## 0.11.0 – 2026-12-23

- **Levity Relay**: The handoff to Gemini (Web) has a name and four ways to work: **Ask**, **Plan**, **Grill me** and **Review** (`/relay`, `/relay-plan`, `/relay-grill`, `/relay-review`). Plan and grill in the browser, then let your agent do the work.
- **Second opinion**: One click on the changes card lets Gemini (Web) check what your agent just did, with a clear verdict: keep, fix or undo. Suggested fixes apply with one click (`/relay-opinion`).
- **Commands inside the Gemini chat**: Type `/plan`, `/grill-me`, `/review`, `/ask` or `/handoff` in the middle of a Gemini (Web) conversation to change how it works with you.
- **See which provider you use**: Antigravity and Claude have their own subtle colour in the chat and sidebar, and every session shows its provider. Opening a chat switches the sidebar, its quota and the status bar to that provider.
- **Gemini (Web) always knows where you are**: A line above the input field shows what Gemini (Web) is missing and offers one next step: paste the answer, review its changes, or update it. Work from this chat now goes along with every handoff automatically.
- **Your agent knows too**: After you apply changes from Gemini (Web), your next message tells the agent which files to read again.
- **Finds the right files**: Ask a question without naming a file and Levity adds up to four project files that match it. The matching runs on your computer, and you see and can remove every file before you copy.
- **Easier to copy back**: The answer block from `/handoff` now asks Gemini for a format with its own copy button, and the cards say which button to use.
- **Copied too early?** If Gemini was still writing, the answer card says so and offers **Paste again**; the finished answer then replaces the half one.
- **Fewer round trips**: When Gemini asks for more files, it now also gets the current state of the files it already changed and answers with the finished block right away. You no longer have to type `/handoff` again.
- **Fixed – redacted keys**: Gemini never sees your keys, so its changes to lines with a key could not be applied. Levity now matches the placeholder to your real key on your computer and never writes a placeholder into your code.
- **Fixed – code with backticks**: Gemini's web app removed line breaks from code with template strings, so such changes could not be applied. Levity now asks for a block format that keeps your code intact.
- **Fixed – reopened chats**: Your agent's changes are known again after VS Code reloads, so a second opinion and the next update include them.
- **Undo and redo**: Take back a wrongly pasted answer, cancel a handoff, and undo or redo applied changes.
- **The right Gemini chat**: A new Levity chat always opens a new Gemini chat instead of reusing whatever is open. Later handoffs continue there, or start fresh with the whole state in one click.
- **See who wrote what**: Answers from Gemini (Web) have a blue bar, your agent's answers carry its name, and Levity's own cards are labelled.
- **More commands in Claude chats**: `/plan`, `/grill-me`, `/teamwork`, `/boost`, `/learn` and `/browser` now work with Claude too. The slash menu lists Claude's own commands first and skills separately, without entries that only make sense for `agy`.
- **Plain names**: Levity says **Antigravity** instead of `agy`; the program itself is called Antigravity CLI, for example when you install it.
- **Calmer sidebar**: A dot now only means that something is running. Low quota and problems use coloured text and bars, and account and version are no longer shown twice.
- **Chats reopen**: After VS Code reloads, your chat tabs come back with their conversation.
- **Agent Map for Claude**: See Claude's subagents live in the same map as in Antigravity chats: who started whom, model, tokens, steps and reports. Their cards in the chat update live too.
- **Agent Map opens on the latest turn**: You first see the subagents of the last answer and everything still running, instead of all agents of the chat. **All** is one click away.
- **Tidier Claude chats**: Levity Relay and Swarm Replay only appear in Antigravity chats.
- **Smarter compact hints**: Long chats cost little while the prompt cache is warm, so Levity no longer pushes you to compact at 120k tokens. From 200k you see a calm hint, and once the cache has expired a new session is suggested first. In Antigravity chats Levity warns before the automatic compaction at about 512k tokens.
- **Fixed – Gemini Reserve (API) costs**: Cached Gemini 4 tokens are now estimated at Google's current price (5 % instead of 10 % of the input price).
- **Quota receipts for Claude**: Each answer shows how much of your 5-hour and weekly Claude limit it used. New tokens written to the cache are now counted, so the cache rate no longer always reads 100 %.
- **Smooth loading**: Opening a saved chat shows a loading screen with the Levity logo right away and then the finished conversation, instead of jumping through every message.
- **Fixed – saved chats**: Automatic summaries of long Claude conversations no longer appear as your own message, messages sent back to back stay separate, and your images are shown again.
- **Fixed**: Work done before you pasted the Gemini answer, or after you only opened a package without copying it, is no longer left out of the next update.
- **One click for all changes**: Apply and save everything Gemini (Web) suggests with one button, and undo it with another. Diffs are optional.
- **Simpler cards**: The package shows your question and one button, the answer shows its changes and one button. Everything else is under **More**.

## 0.10.1 – 2026-12-22

- **New website with a live demo**: Try the swarm replay in your browser at [youtscheenderechte.github.io/levity](https://youtscheenderechte.github.io/levity/).
- **New store page**: Shorter description and new pictures of the current interface. The extension itself works exactly as in 0.10.0.

## 0.10.0 – 2026-12-22

- **Claude without the Claude Code extension**: Claude sessions now use the unmodified Claude Code program that npm installs together with the ACP adapter, skip interrupted installs, and still fall back to an existing Claude Code installation. A new button in the Claude card updates the adapter to get new models.
- **Your own Anthropic API key**: Enter or remove a key from the Claude card or the command palette. It is checked once, kept in VS Code's secret storage and passed only to the local Claude process. Subscription tokens are rejected, and a missing sign-in now shows a clear message instead of "Authentication required".
- **Fixed – chats**: Reconnecting, changing the API key or updating the adapter no longer repeats old answers, aborts answers in other chats or leaves unused chats dead; the next message after a crash works again; closed Claude tabs end their process; images and context survive "take back" and quota waiting; several messages can wait for quota in one chat.
- **Fixed – files**: Undo and Gemini (Web) edits keep non-UTF-8 files and BOMs intact, "Apply & save all" stops when a file changed in the meantime, and the Notebook export never overwrites a file it did not create.
- **Fixed – secrets**: Mirrored diffs, Windows short names, data streams and links inside the project can no longer bring secret or ignored files into a Gemini (Web) package; more token names and unquoted YAML values are redacted.
- **Fixed – quota and costs**: The Gemini Reserve (API) is only used after a fresh quota check and never while it is paused or off, its cost estimate uses agy's real token counts, and parallel chats no longer count the same quota twice.
- **Polished – nothing gets lost**: Agent Studio keeps unsaved agents and teams when you switch entries and marks them, closing a Gemini (Web) package brings back your question with its files, and multi-line messages keep their line breaks.
- **Polished – first start**: Without `agy` the sidebar now offers Claude as an alternative and hides sections that have no content yet. The Gemini (Web) handoff shows its three steps, and a failed quota check says what happened and what to do.
- **Polished – layout**: Chat, changes card, model picker, Agent Studio, Replay, run compare, Usage Analytics and Agent Map fit narrow windows. A finished Agent Map shows all agents instead of an empty view.
- **Polished – consistency**: One set of font sizes, button styles and number formats in your language, better text contrast, clearer selection in high contrast themes, more keyboard control, and settings sorted into five groups.

## 0.9.1 – 2026-12-21

- **Natural Multi-Round Gemini (Web) Handoff & `/handoff` Checkpoint**: Gemini (Web) now converses naturally in clean Markdown across multiple rounds without rigid code-block wrapping; type `/handoff` in Gemini whenever you are ready to copy a structured summary or diff block back into Levity. Includes three workflow presets (*Chat + `/handoff`*, *Review*, *Edit*), a visual token budget bar, collapsible *Already known / omitted* parts, **Inspect raw package** & **Copy again** actions, Shift+Click quick-copy (when 0 secrets and within budget), `/gemini` and `/mirror` slash commands, and 1-click **Send plan to agy/Claude** execution briefings.
- **Bidirectional Execution Mirror**: Mirror Levity's latest results, thoughts, plan progress, changed files, fresh `git diff`, and failed tool outputs back into your Gemini (Web) chat as a clean delta via **Mirror to Gemini** on the Changes card or `/mirror`.
- **Formatted Markdown Reading Overlay in Chat**: Clicking Markdown links in chat (such as `walkthrough.md`, plans, or docs) now opens a clean, formatted reading overlay directly inside the chat instead of a raw `.md` editor tab — complete with in-document `#` heading jumps, GitHub alert callouts (`NOTE`, `TIP`, `IMPORTANT`, `WARNING`, `CAUTION`), chained-document **Back** navigation, 1-click copy, and an **Open in editor** button.
- **In-Chat Agent Map Overlay & Obsolete Swarm Card Removal**: Open the Agent Map as a clean overlay directly inside the chat without spawning extra tabs, and removed the obsolete experimental `/swarm` chat card and its background polling.
- **Honest Handoff Analytics, Secret Hardening & Polish**: Usage Analytics now tracks *Gemini (Web) copied* and *answered* separately without double-counting savings; hardened secret detection and path checks (Windows case-insensitive exclusions, fewer false positives, new token patterns); fixed active-editor selection race conditions and follow-up state resets; unified escalation options across daily limit, quota hold, and inline quota errors; consistent German "Sie" tone and `Gemini (Web)` vs. `Gemini Reserve (API)` naming across all locales.

## 0.9.0 – 2026-12-21

- **Local Multi-ACP & Claude Backend**: Switch seamlessly between **Antigravity (`agy`)** and **Claude** directly in the sidebar (`Antigravity | Claude`), start Claude sessions via `Levity: New Claude Session (ACP)`, or click **Continue in Claude** right from an exhausted `agy` quota card. Connects directly to `@agentclientprotocol/claude-agent-acp` (using your local Claude Code login or API key, **0 agy quota**), auto-detects the native `claude` binary on Windows/macOS/Linux, surfaces live 5h/weekly Claude quota bars and account status (dropping email/org for privacy), supports 1-click adapter installation, and lists Claude sessions right alongside `agy` sessions with a `Claude` tag. New settings: `levity.defaultProvider`, `levity.claude.acpPath`, `levity.claude.executablePath`.
- **Usage Analytics Dashboard** (`/analytics`, `Levity: Open Usage Analytics`, sidebar chart bar): Inspect 100% local usage across *Today*, *7 days*, *30 days*, and *All time* with KPI cards (weekly quota used, tokens & cache hit rate, estimated Gemini Reserve API spend, and Levity savings interventions), a daily quota/token bar chart, per-model / per-subagent-role / per-project breakdowns, actionable savings tips, and CSV/JSON export (`events.jsonl` bounded locally with zero telemetry and no prompts stored).
- **Active Quota Firewall**: Configurable Watchdog enforcement (`levity.watchdogAction`: `autoStopLoops` default, `autoStopAll`, `warn`) and sensitivity (`levity.watchdogSensitivity`: `strict`, `balanced`, `relaxed`), optional per-answer auto-stop (`levity.answerBudgetAction`), and an optional daily weekly-quota self-limit (`levity.dailyQuotaLimit`) that pauses before sending with a 1-click *To Gemini (0 agy quota)* handoff or same-day override.
- **Prompt Cache Optimizer, Honest Warmth Indicator & Eco-Context**: Live per-turn cache hit pills (`⚡ 91% cached` / `❄ cache miss` with probable cause) in quota receipts, an honest probabilistic cache warmth indicator in the composer (`~warm` < 5 min, `uncertain` 5–10 min or low last-turn hit, `cold` ≥ 10 min), a **Prompt Cache Health & Diagnostics** card in Usage Analytics breaking down misses (`Idle > 5 min`, `Model switch`, `Upstream / context`), a smart token-based compact guard (`levity.compactHintTokens`, default `120000`) for 1M-token windows, and **Eco-Context** (`levity.ecoContext`, default `true`) that avoids re-sending unchanged active editor files in the same chat.
- **Time-Travel Run Autopsy & A/B Session Compare**: Swarm Replay now includes a synchronized token & prompt-cache burn curve, clickable anomaly jump pills (*Errors*, *Cache drops*, *Spikes*), a live cursor file trace with safe workspace open, **Fork from here** (prefills a clean continuation draft without auto-sending), and a side-by-side **Compare** mode (KPI deltas incl. local weekly quota % and reserve USD, normalized burn curve overlay, edited-file diff matrix, Markdown benchmark copy, and offline SHA-256 CSP HTML export).
- **Agent Map Timeline, Waves, KPIs & Filters**: Agent Map now offers Timeline and Tree views, automatic wave clustering for parallel fan-outs, per-agent token/cache KPIs, and quick filters (*All*, *Active*, *Latest wave*, *Most expensive*, plus role/model search).
- **Gemini Reserve Prepaid Balance Bar, Stop-Limit Slider & Reliable DB Sync**: Enter your AI Studio prepaid balance directly in the sidebar to track estimated spend on a progress bar with a draggable stop-limit slider (default 90%, auto-pauses when reached or on billing exhaustion), consistent with the Usage Analytics estimate, plus reliable reserve-to-main conversation DB synchronization so reserve replies are preserved when switching back to your main plan.
- **Sidebar Fallback Control & `agy 1.5.x` Quota Notice Fix**: Manage quota fallback directly inside the sidebar quota card (*When a quota runs out*: *Other model*, *Stay on Gemini*, or *Off*, plus preferred fallback model). Also fixed `agy 1.5.x` inline quota-reached notices ("⚠ Individual quota reached …") so automatic fallback and continuation work reliably again.
- **Gemini Handoff with Recent Chat Context**: Clipboard handoff now optionally includes the last 2 chat turns (redacted by the secret scanner and individually toggleable) so follow-up questions make immediate sense in Gemini Web.
- **Git-Native YAML Teams & Calmer UI**: Team presets are now stored as YAML files (`.agents/teams/*.yaml` in workspace and `~/.gemini/config/teams/*.yaml` globally) with automatic migration and scope switcher in Agent Studio; long prompts stay unclipped while scrolling; right-click / Shift+F10 session context menus stay open reliably; collapsed **MCP, plugins & skills** by default; removed duplicate `"Levity: "` command prefix and redundant Project Page.

## 0.8.1 – 2026-12-15

- **New README and Marketplace listing**: Levity still opens Antigravity's black box – and now shows clearly how it keeps your quota under control (see it coming, spend less, keep working). New GIFs for the agent views, the quota display, "Ask Gemini via the clipboard" and the quota settings; a quick start and an FAQ (quota limits, Google's terms, Gemini reserve costs, supported editors, privacy).
- **What's new** shows the quota features with direct actions: show usage, open the switching setting, set up the Gemini reserve, try "To Gemini".
- Marketplace name, description and keywords now mention quota and usage, so Levity is easier to find.
- **Quota receipt shows % used** like the sidebar and status bar: "+0.6 %" for this answer and the total used share; the bar shows what was used before and what this answer used.
- **Fix**: subagent cards and the agent views no longer show texts injected by hooks of agy plugins (e.g. at session start) or agy's "not actually sent by the user" preamble as messages between agents.

## 0.8.0 – 2026-12-15

- **Keeps going when a quota runs out** (`levity.quotaFallback`, default `auto`): when the selected model's quota is used up, the same chat continues without asking on a model from another quota group of your plan (Gemini ↔ Claude) and returns to your model – including its thinking level – as soon as its quota is back. Each switch appears as one note in the chat. Decisions always start from the model you chose, so the way back works; a model you pick yourself becomes the new choice. If `agy usage` lags behind a quota error, the group counts as empty for about 5 minutes. If agy had already written or used tools in the interrupted answer, Levity does not resend your message but tells agy to check the files and continue. Each quota pot is tried at most once per message; when everything is used up the quota card appears as before. `levity.fallbackModel` sets a preferred model to continue with.
- **Gemini reserve** (opt-in, `Levity: Set up Gemini reserve`): when every quota of your plan is used up, the chat continues in a second `agy acp` process signed in with your own Gemini API key, and moves back by itself once your plan has quota again. The reserve has its own home folder, so your normal agy keeps its Google sign-in and settings. The chat's mode is restored first and checked; if the reserve can't offer it, the chat stays on your plan. On the way back agy gets a short summary of the reserve part with your next message. The setup dialog explains costs (your own Google Cloud project, AI Studio credits, spending limit) and that commands run by agy can read the key. The key is checked once against the Gemini API, kept in VS Code's secret storage and redacted from all logs. A rejected key or an error pauses the reserve (10 minutes); `levity.geminiReserve.monthlyTokenLimit` (default 2,000,000, rough count, not a cost cap) stops it for the month. Sidebar account row, a button on the quota card and `Levity: Remove Gemini reserve`.
- **Ask Gemini via the clipboard** ("To Gemini" button, `Levity: Ask Gemini (via clipboard)`, editor context menu): hands simple questions with project context to the Gemini web app you use yourself, without using agy quota. Levity builds the package locally – question, selection, open file, `@` files, direct imports, problems, git diff of these files, a short project map (tree, languages, frameworks, scripts, important symbols) and `AGENTS.md` / `GEMINI.md` / README – in three levels (*Question only*, *Normal*, *Large*). The preview in the chat shows every part with its token estimate, lets you leave parts out and lists redacted possible secrets (lifted only one by one by you). `.env*`, keys, certificates, credential files, `.gitignore`d files, binaries, dependencies and build output are never included. `levity.gemini.maxTokens` (default 15,000) limits *Normal*; parts are shortened in a fixed order and marked as truncated, the question and selection never. **Copy & open Gemini** copies the package and opens the Gemini web app beside the editor (`levity.gemini.openIn`: VS Code's built-in browser or your normal browser). You paste, send and copy the answer yourself; **Paste answer** reads the clipboard once and shows a "Gemini (external)" card. Answers use a fixed block format with a random package id; incomplete, foreign and plain answers are recognised. Suggested changes are checked (only relative paths inside the workspace, never `.git`, secrets or excluded files; the SEARCH text must occur exactly once) and only applied after you accept the diff, as an undoable edit. Gemini can ask for up to 5 more files (one click packs just those; after the second request Levity suggests asking agy). Follow-up questions in the same Gemini chat send only new or changed parts; **New Gemini chat** sends everything again. **Pass to agy** puts question and answer into the input field without sending. Levity never controls, reads or changes the Gemini page, starts no agy process for it and writes no context file into the project.
- **Quota shown as % used again**: the sidebar bars now fill up as a quota is used, and the time marker shows how much of the window has passed, so you can see at a glance whether you are ahead of the pace. The status bar reads e.g. "42% used" for the most used quota (warning icon from 90 %); its tooltip lists the used share of every active quota.
- **Hide quota groups** (`levity.sidebar.hiddenQuotaGroups`, default empty): hide quota groups in the sidebar and status bar by part of their name, e.g. `["claude", "gpt"]`. Switching models when a quota runs out is not affected.
- **Plain names**: Levity says **Antigravity** instead of `agy`; the program itself is called Antigravity CLI, for example when you install it.
- **Calmer sidebar**: smaller "Today" / "Yesterday" headings with a hairline, tighter session rows, more compact quota rows (reset and forecast times with the full text on hover), and Agent Studio without the explanation text (just a "Create your first agent" link while you have no agents or teams).
- **Account help without a detour**: when Google rejects an account (age check, verification), Levity now only links to Google's own fix and no longer offers "Use another account" next to it. The Gemini reserve setup names Google's Gemini API terms (18+, billing-enabled project in the EEA, Switzerland and the UK), and the Marketplace description says that Levity is unofficial.
- **Fix**: the "available again" time of a quota group with several empty windows (e.g. 5-hour and weekly) now uses the latest reset instead of the earliest.
- **Fix**: mode changes reported by agy (`current_mode_update`) now also update the chat's settings on the extension side.

## 0.7.2 – 2026-12-15

- **Redesigned Usage & Quota card**: switched the sidebar quota display to **% remaining** (matching the status bar) with full-width fuel-gauge bars, a subtle window time-pace marker, inline refresh, automatic hiding of disabled buckets, and clear dual metadata rows showing **both** reset time and projected exhaustion time without truncation.
- **Refreshed left sidebar hierarchy & polish**: promoted **Sessions** directly below Usage, unified spacing and section dividers across Dark, Light, and High Contrast themes, added an inline clear button (`×`) to session search, reduced session hover actions to Pin + overflow menu (`⋯`) so titles stay readable, refined Agent Studio sub-groups and button weight, and aligned MCP/plugins/skills rows with calmer toggles.

## 0.7.1 – 2026-12-14

- **Restored Levity logo in the Activity Bar**: replaced the placeholder feather in `media/activity.svg` with a crisp monochrome vector version of the official Levity logo so it matches the sidebar, tab, and Marketplace icons across light, dark, and high-contrast themes.

## 0.7.0 – 2026-12-14

- **Live activity phase, quiet alert & optional sound**: the chat working indicator now displays the concrete current phase (running tool, active subagents, waiting for approval, thinking) with elapsed time, shows a gentle quiet-for-45s hint with a direct **Cancel** action, and adds opt-in `levity.notificationSound` chimes alongside background notifications.
- **Chat navigation, inline `/` commands & queue control**: added a floating **Scroll to bottom ↓** button (with **New output** badge), a prompt outline dropdown to jump straight to any prompt, inline `/` suggestions anywhere in a message after whitespace (ignoring URLs and file paths), hover actions on prompts (edit & resend, save as template, branch from here) and responses (1-click copy), and an **Interrupt & send now** button on queued messages.
- **Checkpoints & guided diff review**: restore code to before any prompt via per-prompt code checkpoints, and walk through multi-file edits step-by-step in the **Changes** card (*File X of Y*, *Keep & next*, reviewed progress badge, *Undo*).
- **Composer context transparency**: removable `×` chips on `@file` mentions and a context-fullness warning bar at ≥ 75 % with 1-click **Compact (`/compact`)** and **New session**.
- **Sidebar command center**: pin favorite sessions to a dedicated top **Pinned** group, see live status badges (*waiting for approval*, *error*, *running*) directly in the list, and enjoy a calmer sidebar with compact expandable quotas when > 2 buckets exist.
- **Black-box power tools**: clickable file & line jumps in Agent Map and chat subagent cards, a **Dock beside** split button in Agent Map, 1-click **Save as agent / team** from any chat into Agent Studio, and 1-click **PR summary** copy from the chat, Changes card, and Swarm Replay.
- **Bug fixes & reliability**: fixed Windows drive paths (`C:\...`) and relative paths in file links, prevented concurrent multi-queue drains and cancel-timeout turn races, allowed `AgentWatcher` to recover after transient read errors, fixed Agent Studio losing unsaved team drafts on tab switch, improved `Reconnect agy` session re-attachment, fixed `Escape` closing empty `/` or `@` popovers without cancelling active turns, and added 6 new unit tests (131 tests passing).

## 0.6.0 – 2026-12-14

- **First-60-Seconds experience**: preview an interactive **Swarm Replay demo** (`Levity: Preview Swarm Replay Demo`) or explore **Agent Studio** right from the setup assistant and walkthrough, even before installing or signing in to `agy`.
- **1-click starter templates & chat starters**: Agent Studio now includes 4 curated starter agent templates (*Code Reviewer*, *Test Writer*, *Docs Writer*, *Bug Hunter*), and empty chats offer clickable starter prompts plus `@`/`/`/image shortcut hints.
- **Agent Map front & center**: promoted **Open Agent Map** directly into the chat editor title bar (`navigation@0`), added **Open Project Page** to the chat menu, and added a curated localized **What's New** panel with deep links.
- **UX & accessibility polish**: responsive `@container`-aware narrow sidebar overflow menu, crisp monochrome vector activity icon (`activity.svg`), shorter accessible first-run-only splash animation, unambiguous status bar quota label (`{0}% left`), empty-folder session rescue button, 1-click reconnect/retry recovery bar on errors, semantic `<button aria-expanded>` disclosures, and complete 4-language (`en`, `de`, `es`, `zh-cn`) UI localization.
- **Security hardening**: eliminated shell interpolation in terminal login (`shellPath`/`shellArgs`), added strict `insideRoot` & session ID validation across all file/brain/skill/studio paths, blocked `http:` and UNC/SMB paths in links, masked `--header`/`--env` credentials in logs, added workspace MCP secret confirmation, verified process identity before stopping the Remote Control daemon, and added strict SHA-256 CSP + token redaction to standalone HTML Swarm Replay exports.
- **Reliability & performance**: hardened ACP process lifecycle and cancel grace timeout, prevented FIFO eviction of active diff proposals/applied diffs, upgraded `AgentWatcher` with `fs.watch`, 3-tick hysteresis, and cache eviction, switched session full-text search to non-blocking async streaming with `AbortSignal`, reduced host & webview bundle sizes (-42 % host bundle, clean vendor chunks), improved `sideDiff` and large Replay timeline rendering, and expanded Multi-Root workspace support.
- **Release & community readiness**: added `SECURITY.md`, `CONTRIBUTING.md`, `.github/FUNDING.yml`, issue templates, macOS CI coverage, automated GitHub Release & Open VSX tag-release workflows, and 20 new security/contract unit tests (125 tests passing).

## 0.5.2 – 2026-12-11

- Fixed: right after the start animation the sidebar briefly showed "Install agy" before Levity had found agy. It now shows "Loading…" until the check is done.
- New README and Marketplace description: "Open Antigravity's black box" – new animations for the agent views, the Agent Studio and the swarm replay.

## 0.5.1 – 2026-12-11

- Calmer "Levity" wordmark in the sidebar: the colours stay in the logo, the name uses the text colour with a soft fade into violet – easier to read in dark and light themes.

## 0.5.0 – 2026-12-11

- New: **languages** – Spanish and Simplified Chinese join English and German. Levity follows the VS Code display language, or pick one with `levity.language`.
- New: **team builder** in the Agent Studio – the form and a visual board side by side. Members start right away or after other members ("Starts: right away / after ①"), and "Then" / "In parallel" build branches with one click. On the board, drag from a card's port to connect, drag a wire's end to re-wire or cut it, click a wire to delete it or insert a step, and click a port to add a follow-up.
- New: **MCP servers, plugins and skills per agent** – in the Agent Studio, give a custom agent its own selection, either on top of yours or as the only ones it gets.
- New: **Add your own** in the catalog – add any MCP server (URL or command, with headers or environment variables), install a plugin or add skills from a URL, a GitHub address or a folder. Skills are listed in the sidebar.
- New: **project page** – every session in the sidebar has a button that opens its project in a tab (rules, agents and teams, skills, MCP and plugins, permissions, sessions and their brain folders). It replaces the project tree from 0.4.0.
- Starting a team opens a proper dialog for the task, with the members and their order.
- Compact chat: it uses more of the window width, successful terminal blocks are folded to one line, and the running prompt stays pinned at the top while the answer scrolls.
- The agent map has the look of the team builder: dot grid, cards with a colour edge, ports, state chips and model.
- All catalog cards share one look.
- Calmer sidebar with a start animation: the Levity logo appears large when the sidebar first opens (`levity.startAnimation`). Action icons no longer cover session titles on hover.
- Remote Control: reliable start, connect, stop, and status detection for continuing sessions in the browser at `antigravity.google.com` (desktop or phone).

## 0.4.0 – 2026-12-11

- New: **Agents & teams** section in the sidebar – start a team preset with one click (Levity asks for the task), open an agent or team straight in the Agent Studio, or create a new one.
- New: **Project view** below the sidebar – rules (AGENTS.md, GEMINI.md, .agents/rules), agents and teams, skills and workflows, MCP servers, plugins and config files, the agy project with its permissions, and all sessions of the folder with their brain folder: readable logs per agent and subagent, step outputs, scratch files and uploads. No rules yet? One click creates an AGENTS.md.

## 0.3.1 – 2026-12-10

- Fixed: closing a chat while agy was waiting for a permission could make the sidebar show "Webview is disposed" and a Sign-in button.
- Session search shows the match earlier in its snippet, so it stays visible in a narrow sidebar.
- New animations in the README: agent cards and agent map, Agent Studio, swarm replay, "Fix with agy" and the session search.

## 0.3.0 – 2026-12-10

- Installing and updating agy no longer opens a terminal: Levity runs Google's official script in the background and shows a progress bar, the current step and an optional log in the sidebar. If it fails, you can try again or fall back to the terminal.
- Signing in no longer goes through a terminal: "Continue with Google" opens your browser and Levity continues on its own once you are signed in. Gemini Enterprise and Agent Platform are under "Other sign-in options".
- New: sign out and switch account, from the account row in the sidebar or with the commands "Levity: Sign out of agy" and "Levity: Switch agy account".
- The account row shows your plan (e.g. Google AI Pro) and how you signed in.
- More compact sidebar: logo, name and status side by side in one row, with the "New" button next to them; tighter sections and quota bars.
- `levity.openDiffOnEdit` now also opens files agy changed without asking, after the answer, with an **Undo** button in the editor title.
- New: **Swarm replay** – replay a session as a timeline (one lane per agent, steps, messages, play/scrub) and export it as a single shareable HTML file. From the chat's title bar, the session list or "Levity: Replay Session".
- New: **Swarm watchdog** – warns when a subagent loops on the same tool call, stalls for 10 minutes or burns tokens fast, with restart on Flash Lite, stop and agent map (`levity.watchdog`).
- New: **Quota receipt** after each answer – quota used per window and tokens per agent (`levity.quotaReceipts`), plus an optional budget per answer (`levity.answerBudget`).
- New: **Run when quota is back** – keep a message and send it automatically after the quota resets; also offered on quota errors.
- New: **Quota forecast** in the sidebar ("At this pace: empty …").
- New: **Agent Studio** – create and edit custom subagents with a form, and team presets you start in a new chat with one click.
- New: the **context meter** compacts the conversation when clicked (`/compact`) and warns from 80 %.
- New: **full-text search** in the session list – finds words in prompts and answers and shows a snippet.
- New: lines agy changed are **marked in the editor** (gutter and scrollbar) until you edit them, and problems get a **Fix with agy** quick fix (`levity.highlightAgentChanges`, `levity.fixWithAgy`).
- New: **Remote Control** – continue agy sessions in the browser at `antigravity.google.com` (desktop or phone); start and stop it from the sidebar or with "Levity: Remote Control".
- New setting `levity.defaultThinking`: thinking level for new sessions, also those Levity starts for you (team presets, "Fix with agy").
- Clearer help when Google rejects an account ("Eligibility check failed"): verify link, Google account, use another account, check again.
- Review fixes: diff contents and change sets are capped and freed, timers are cleaned up, keyboard access for agent hover cards and pickers, reduced-motion support, copy works everywhere.

## 0.2.2 – 2026-12-10

- Terminal output without agy's filler lines ("Command exited with code 0 … Command output:"); a small badge shows the exit code (✓ 0 / ✗ 1).
- Permissions no longer add a second row: the tool row gets an "allowed" / "denied" badge.
- Paths in tool rows, diffs and subagent cards are shown relative to the workspace; the full path is in the tooltip.
- New sessions switch to a model with quota left when the default model is used up, and say so.
- New sessions get a provisional title from the first message until agy names them.
- Side-by-side diffs right in the chat, like in Claude Code: old on the left, new on the right, changed words highlighted,
  missing lines hatched, unchanged stretches folded.
- "Show diff" opens the whole file instead of just the changed snippet. Optional (`levity.openDiffOnEdit`): when agy asks
  to change a file, also open it in an editor tab with **Accept** / **Reject** in the editor title.
- A file that agy addresses by its short Windows name (`KM-RUF~1`) and its long name is listed once in the changes card.
- Agent hover cards are no longer cut off on the agent map, and open upwards when there is no room below.
- Custom agent definitions show their description and text instead of the raw YAML header.
- Clearer Marketplace name and description, more search keywords; new GIFs and screenshots.
- "Report a problem" (sidebar footer and command palette) opens a GitHub issue with Levity, agy, VS Code and OS versions filled in – nothing is sent automatically.
- File links in agy's answers (`file:///…`) are clickable again instead of showing as raw text.
- The "changed files" card now appears under the answer that made the changes, even when a queued message follows right away.
- Subagents show "waiting" as soon as they finish their turn (agy keeps them "alive", so they looked busy for up to 20 seconds).
- `/usage` card uses the full width and no longer inherits the yellow quota-warning frame.
- The session count in the sidebar matches the visible list (workspace / all / search).
- Catalog: MCP commands show the real workspace folder; category names are capitalised consistently.

## 0.2.0 – 2026-12-10

- Subagents become visible: live cards in the chat (steps, status, tokens, nested agents),
  hover shows the agent's definition (Markdown) and brief.
- New "Agent map" tab: live tree of main agent and subagents, message pulses, message list and full transcript per agent.
- Sidebar badge for running subagents.
- Restart a subagent with a different model (inherit, Flash Lite, Flash, Pro) from its card or the agent map.
- Context bar above the input: active file, selection and VS Code problems as switchable chips; paste or drop images.
- "Changed files" card after each answer with diff per file and undo (per file or all).
- Quota warning before sending when the selected model has no quota left, with a one-click switch.
- Branch session: open a copy of the conversation in a new tab.
- Setup assistant in the sidebar (install, update, sign in) and a getting-started walkthrough.
- Full slash menu: Levity commands (/model, /mode, /effort, /export, /log, /agents, /changes, /prompts, /save,
  /queue, /stop, /usage, /mcp, /login, /settings, /whatsnew, /new, /fork, /help), all agy commands and
  saved prompts – with search, highlighted matches, groups, Tab completion and value completion (e.g. `/model fla`).
- Queued messages are shown as dashed cards below the running answer, each can be edited or removed.
- Tokens and duration under every answer.
- Export the chat as Markdown; command log of every terminal command agy ran in the session.
- Prompt library: save, search, insert and delete reusable prompts.
- Composer border shows the safety mode (accept edits = amber, auto = red, plan = blue).
- Notifications when agy finishes a longer answer or asks for permission while VS Code is in the background (`levity.notifications`).
- Accent colours (`levity.accent`: feather, ocean, forest, sunset, mono).
- Sidebar section for MCP servers (add, enable/disable, remove), plugins (install, enable/disable, uninstall) and schedules (list, open, delete; new ones via agy's /schedule).
- "What's new" after an update.
- Plugins & MCP servers catalog (`/plugins`, sidebar, command palette): agy's official and partner plugins with search,
  categories and developer recommendations, plus recommended MCP servers (Playwright, Context7, Memory, Filesystem …);
  one-click install. Works behind company proxies.
- `/usage` shows the quota as a card in the chat; `/mcp` opens a quick menu (enable, disable, remove, add, catalog).
- Goal mode (`/goal`): goal bar above the input with status (working, paused, reached, cancelled), running time and
  pause / continue / end; agy's hidden completion markers become a clear "Goal reached" line.
- Teamwork (`/teamwork`): the team lead shows up as a "Team" card with its members.
- Swarm (`/swarm`): live swarm panel with goal, members (working / waiting / stopped, model, task) and the message board;
  click a member to filter the board.
- Safer use of agy's undocumented `brain` folder: version check (tested with agy 1.5.27) and a structure check;
  if the format is unknown, the agent views are hidden with a note instead of failing.
- Teamwork and swarm views are marked as experimental.
- Marketplace preparation: icon, preview flag, categories and keywords; README with privacy and "what is unofficial" sections.

## 0.1.0 – unreleased

- First preview: sidebar with account, quota and sessions; chat as editor tab via `agy acp`;
  tool calls, permissions, diffs, model/mode/thinking pickers, slash commands, message queue; English + German.
