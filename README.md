<div align="center"><img src="/.github/logotype-dark.png" width="400" title="Happy Next" alt="Happy Next"/></div>

<h1 align="center">
  Control your AI coding agents from anywhere
</h1>

<h4 align="center">
End-to-end encrypted mobile, web, and desktop client for your AI coding agents.
</h4>

<p align="center">
  Supports <strong>Claude Code</strong> · <strong>Codex</strong> · <strong>Gemini CLI</strong> · <strong>Antigravity</strong> · <strong>DeepSeek</strong> · <strong>Qoder</strong> (Intl &amp; CN)
</p>

<div align="center">
  
[🖥️ **Web App**](https://app.happy-next.com/) • [📱 **App Store**](https://apps.apple.com/us/app/happy-next/id6758196715) • [📦 **APK Download**](https://github.com/hitosea/happy-next/releases/latest) • [📚 **Documentation**](docs/README.md) • [🇨🇳 **中文**](README.zh-CN.md)

</div>

<img width="5178" height="2364" alt="Happy Next Overview" src="/.github/header.png" />

<h3 align="center">
Step 1: Download App
</h3>

<div align="center">
<a href="https://apps.apple.com/us/app/happy-next/id6758196715"><img src="https://tools.applemediaservices.com/api/badges/download-on-the-app-store/black/en-us?size=250x83" height="39" alt="Download on the App Store" /></a>
&nbsp;&nbsp;
<a href="https://github.com/hitosea/happy-next/releases/latest"><img src="/.github/badge-github-apk.svg" height="39" alt="Get it on GitHub" /></a>
</div>

<h3 align="center">
Step 2: Install CLI on your computer
</h3>

```bash
npm i -g happy-next-cli
```

<h3 align="center">
Step 3: Sign in and start your AI coding agent with `happy`
</h3>

```bash
# Pair this machine with your Happy account (prints a QR code):
happy login

# Launch any supported agent CLI:
happy claude
happy codex
happy gemini
happy antigravity
happy deepseek
happy qoder
happy qodercn   # China build (alias: happy qoder-cn)
```

Running `happy login` (or starting your first agent session) prints a QR code for device pairing.

- Scan the QR code with the app you downloaded in Step 1 (or open [app.happy-next.com](https://app.happy-next.com/) in a browser).
- Prerequisite: install the CLI for whichever AI coding agent(s) you want to control (e.g. `claude`, `codex`, `gemini`, `agy`, `dsh`, `qodercli`, or `qoderclicn`).

<div align="center"><img src="/.github/mascot.png" width="200" title="Happy Next" alt="Happy Next"/></div>

## 🤖 Supported Agents

| Agent | Native CLI | Happy Command | Notes |
|-------|------------|---------------|-------|
| **Claude Code** | `claude` | `happy claude` | Anthropic's coding agent |
| **Codex** | `codex` | `happy codex` | OpenAI's coding agent |
| **Gemini CLI** | `gemini` | `happy gemini` | Google's terminal coding agent |
| **Antigravity** | `agy` | `happy antigravity` | Google's multi-model agent over ACP |
| **DeepSeek** | `dsh` | `happy deepseek` | DeepSeek Harness over ACP |
| **Qoder / Qoder CN** | `qodercli` / `qoderclicn` | `happy qoder` / `happy qodercn` | International & China builds over ACP |

> Missing your favorite agent? [**Request support for a new agent →**](https://github.com/hitosea/happy-next/issues/new?template=feature_request.md&title=feat%3A%20support%20%3Cagent-name%3E)

## 🔥 Why Happy Next?

- 🎛️ **Remote control for multiple AI coding agents** - Claude, Codex, Gemini, Antigravity, DeepSeek, Qoder, and more as first-class citizens
- 🤖 **Orchestrator** - Define multi-agent task DAGs, auto-schedule execution, and inspect linked run history
- ⚡ **Instant device handoff** - Take back control with a single keypress
- 🔔 **Push notifications** - Know when your agent needs attention, and answer permission requests from the notification
- ⌚ **Apple Watch** - Sessions, messages and replies on your wrist, with a complication counting the sessions that need you
- 🔐 **E2EE + self-host option** - Encrypted by default, one-command Docker deployment
- 🎙️ **Voice assistant** - Volcano (Doubao) real-time gateway with streaming speech, native iOS voice calls, and selectable voice timbre / speech rate
- 🧰 **Multi-repo workspaces** - Worktree-based multi-repo flows with branch selection and PR creation
- 📁 **Code browser & git management** - Browse files, view diffs, stage/commit/discard from your phone
- 📋 **DooTask integration** - Task management with real-time chat and one-click AI sessions
- 📨 **Pending message queue** - Messages queued and auto-dispatched when CLI is ready
- ⏰ **Scheduled tasks** - End-to-end encrypted recurring or one-off agent tasks on your machines, with run history
- 📱 **Native mobile UX** - Platform-native bottom tabs and headers on iOS / Android, iPad windowed-mode polish
- 🖥️ **Desktop apps** - Native-feeling macOS and Windows clients with tray residency, notifications, shortcuts, and signed updates

## How does it work?

On your computer, start your AI coding agent through the `happy` wrapper (for example `happy claude`, `happy codex`, `happy gemini`, `happy antigravity`, `happy deepseek`, `happy qoder`, or `happy qodercn`). When you want to control your coding agent from your phone, it seamlessly hands off to remote mode. To switch back to your computer, just press any key on your keyboard.

## What’s new in Happy Next

Happy Next is a major evolution of the original Happy. Here are the highlights:

### Desktop Apps (macOS + Windows)
- Direct-download clients for macOS 12+ Universal, Windows x64, and Windows ARM64
- Click the macOS sidebar title to return to the session home screen
- Native window sizing and restoration, frameless macOS title-bar integration with stable traffic-light placement and a refined sidebar header, an integrated Windows title bar whose logo returns to Sessions, refined fullscreen/title-bar interactions, multi-monitor bounds protection, and theme-correct startup with a native startup logo
- Tray residency, close-to-tray behavior, single-instance activation, clean plain-text native notifications with consistent app icons that reliably restore the app and open the corresponding session, and unified Dock/taskbar unread indicators
- Native application menus, search and navigation shortcuts, optional launch at sign-in, and a global show/hide shortcut
- Signed automatic updates are checked periodically and when the app regains focus, download quietly in the background, and wait for the user to install and restart
- Desktop diagnostics, rotating local logs, WebKit storage maintenance, automatic macOS WKWebView recovery when WebContent terminates under memory pressure, upload retry recovery, microphone/camera support, native context menus, reliable theme-isolated HTML preview windows, CSP-compatible code editing, system-browser external links, and restricted native capabilities

- Terminals open in a dedicated desktop window with a tab bar of their own, titled by the directory the shell is in
- Terminals on this computer are reached directly through the local daemon rather than the server, so typing is immediate and an open terminal keeps working while the server is down, falling back to the server when the daemon can't be reached; a tab's tooltip adds "(direct)" when connected directly
- The macOS title bar is a compact toolbar
- Desktop & web navigation puts terminal and remote-device toggles in the top-right header, groups Inbox, Scheduled Tasks, DooTask, GitHub, and Settings in the bottom-left rail with unified icons, and lets you right-click All, Shared, or any machine in the rail to mark items read

### Remote Devices Workbench (Desktop & Mobile)
- Unified **Remote Devices** panel combining remote desktop control (macOS, Windows, Linux), mobile devices (Android AVDs, iOS Simulators, USB iOS devices), and remote terminal in one place
- Real-time desktop streaming via cloud relay, LAN direct WebSocket, or WebRTC P2P (with dynamic ICE server sync), using native H.264 on macOS, FFmpeg H.264 on Windows/Linux, and JPEG fallback
- Full-display mouse and keyboard interaction with hover cursor tracking, physical keyboard mapping, native Tauri desktop fullscreen (with macOS traffic-light clearance in fullscreen viewers), macOS Spotlight/double-click launch, and a dedicated macOS permissions status row on the machine page
- Remote device sessions support Antigravity and DeepSeek alongside Claude, Codex, Qoder, and Gemini
- New `happy computer` CLI for local or remote (`--machine`) desktop automation with accessibility tree snapshots, default-off screenshots (opt in with `--screenshot`), and locked multi-step `batch` execution
- Control Android emulators (AVDs), iOS Simulators and USB-connected iOS devices from any online Mac or Linux machine in an independent device panel that stays connected across sessions and projects
- Direct input forwarding — tap, drag, scroll, text input, Home/Back/Recents — plus rotate, screenshot capture with copy/save, an activity log, and device lifecycle controls (attach, detach, power off)
- Five stream quality tiers (Smooth, Standard, HD, Ultra 60fps and Native), with a JPEG fallback when H.264/WebCodecs is unavailable and automatic recovery while switching quality
- LAN direct and WebRTC P2P streaming tried first with automatic fallback to the end-to-end-encrypted cloud relay, shown by a route badge (LAN Direct / P2P Direct / Cloud Relay)
- `happy emulator` drives emulators and physical devices locally or on a remote machine (`--machine`) — status, devices, start/attach/stop/shutdown, quality, screenshot, tap/swipe/type/button, rotate, app install/launch/terminate/uninstall/list, permissions, open-url, clipboard, logs, crashes and exec

### Apple Watch
- Allow, allow for this session, deny, stop or reply straight from a permission notification on iPhone or the watch
- A watch app lists your sessions in the app's order with their avatars and pinned ones first, opens a session on its latest messages with earlier ones a tap away, and replies by dictation or a quick reply; stopping a task asks first
- A watch face complication counts the sessions waiting for approval and those working

### Orchestrator
- Define task dependency graphs (DAGs) with per-task model and working directory
- Auto-schedule execution across Claude, Codex, Gemini, Antigravity, DeepSeek, Qoder, and Qoder CN agents
- Real-time status badges, an activity count that includes queued (not just running) tasks, and status-colored progress bars
- Clear task execution history, streamlined run navigation, and direct links from Orchestrator messages to their runs
- Follow up on completed tasks via session resume
- MCP tool integration with auto-filled working directory
- Happy CLI auto-installs one `orchestrator` skill and `/orchestrator` command (`$orchestrator` in Codex) for every agent on startup — fan a task out to parallel or dependency-ordered agents straight from the CLI, naming the providers in plain language or letting the commander pick
- Built-in `/preview-html` slash command — generate a self-contained HTML document from the CLI and preview it directly in the app
- Runs and tasks show how long they take, run filters are simplified to All, Active, Completed, Failed and Cancelled, and a task's result is just the agent's final message, followed live while it runs
- A resumed task reports back to the session that sent the follow-up, and the run is listed in both sessions
- `orchestrator_exec` runs shell commands on one or every online machine, with long output saved on the machine
- Orchestrator tasks are end-to-end encrypted — the server never sees a task's title, prompt, command, working directory or target machines — and only go to machines whose CLI can open them
- `orchestrator_transfer` copies files and directories between machines, streamed end-to-end encrypted
- Search runs by title and filter them by status, agent and machine, each run showing its agent's icon
- Text on the orchestrator pages can be selected and copied on web and desktop
- Opened from a conversation, the run filter lists only the machines and executor kinds its runs used
- Delegated child tasks run as first-class subsessions in a collapsible session tree with optional parent auto-report, cascade archiving, and offline read/resume, powered by the unified `happy` platform CLI (`happy subsession`, `happy session`, `happy exec`, `happy transfer`, `happy schedule`, `happy context`, `happy emulator`)
- Cross-machine authorization rules: ordered firewall-style rules match source/target machine, agent and capability (exec, transfer, session, schedule) with allow, ask or deny actions plus a default action; "ask" raises an interactive approval request in the app, and rules are managed in Settings → Cross-machine permissions

### Pending Message Queue
- Messages sent while the CLI is busy are queued server-side and auto-dispatched
- Queue panel UI with image count badges and send-now option
- Edit a queued message before it sends, or pause it / save it as a draft instead of dispatching
- Reconnect sync and concurrent dispatch safety, and the next queued message goes out as soon as the turn ends
- Steer a queued message into the running turn without interrupting it (Claude, Codex, Qoder, Antigravity and DeepSeek), next to "send now (interrupt)"; the queue is a floating stack above the composer with a per-message menu
- Schedule a message to send later from the composer's add menu — in 30 minutes, in an hour, after the usage limit resets, or at a time you pick
- Editing a scheduled message and rescheduling it share one flow, and the scheduled message button and the web edit sheet stay in place while you use them

### Scheduled Tasks
- Create recurring (cron with timezone) or one-off tasks that start an agent session on a chosen machine, end-to-end encrypted so the server never sees the prompt
- Task list, detail and run history in the app, plus a schedule toggle on the new session screen
- Optional Git worktree isolation per run, follow-ups into an existing session, and DooTask context with auto-pause
- Bound sessions: a task can keep every run in one session — an online session always takes the run as a follow-up, a busy one is skipped instead of starting a second process, and a hibernated, disconnected, or archived session is revived in place under the same session ID; the detail page shows the bound session with a Reset, changing the machine, agent, directory or session mode releases it, and archiving a session with active linked tasks offers to pause them
- Task list and history: tasks use adaptive timeline grouping (Today / Upcoming / Later) with status tabs (All / Active / Paused / Completed) and pagination, plus one-click mark-all-read; scheduled sessions carry an alarm badge that opens their task, deleting a task offers to archive its sessions, and run history loads ten at a time with "Load more"
- Retention: a task keeps at most 200 finished runs — older than 90 days are dropped, while the newest 20 always stay — and each task picks its notifications (always, on error or never)
- From a session: create a task on a session's info page and it continues in that session by default; the info page also lists the tasks a session is bound to or came from
- Agents can create and manage scheduled tasks from the chat with `scheduled_task_*` tools
- Runs time out after a period of inactivity (60 minutes by default); the detail page shows the offline policy, the session mode (including `new_archive` to auto-archive each run's session), and the model with its reasoning effort and context window
- Viewed state (unseen run indicators) syncs across devices

### Multi-Agent Support
- Every supported agent is a first-class citizen with session resume, duplicate/fork, and history
- Multi-agent history page with per-provider tabs, device and agent filter dropdowns
- Per-agent model selection and context window display
- ACP and App-Server (JSON-RPC) backends for Codex, running the machine's own Codex CLI, with fast mode
- Codex archive actions synchronize with native history, show archived state consistently, and support restoring archived sessions when continuing work
- Reliable Codex duplication and forking, with clear active-session conflict errors
- Codex interactive questions and approval requests render in the app, including choices, custom Other values, free-form text, and masked sensitive answers
- Claude Opus 4.8 support with empty thinking block filtering for clean 4.x rendering
- Streamlined model picker: one entry per Claude model at its full context window, reasoning-effort presets side by side on wide screens, and Claude defaults to High effort; the context bar follows the window Claude Code actually uses
- Pick the context window a Claude or Qoder session runs with — 200K, 1M or a custom size — when creating a session or in model settings
- Switching a Claude session to bypass permissions takes effect: Claude launches with the capability, a model or permission-mode switch Claude refuses or does not answer restarts the session in the new mode, and every message re-asserts the permission mode; as root outside a sandbox Claude stays in default and the switch is refused and reverted
- Qoder CLI over ACP, with the account's models and reasoning efforts, permission modes and plan mode, and context usage for Gemini and Qoder sessions
- Qoder and Qoder CN are two separate agents — a new session starts on either build when a machine has both, each with its own models; a session keeps its build when copied, resumed, upgraded, forked or duplicated, and history, recent sessions and session names tell them apart
- "Don't ask again" on a shell command picks which programs or subcommands it covers across supported agents
- Every agent's models come from its own CLI on the machine, so a new model shows up as soon as the CLI offers it; the list is kept per machine and asked again until the machine answers, and Claude, Codex and Gemini also take a typed model ID
- The model picker groups a CLI's models under their provider when it reports more than one — a single official DeepSeek route stays flat — and refreshes the list when you open it, so a newly offered model shows up without a reload
- The settings popover explains each permission mode and AI vendor, and model descriptions follow the app language, including Simplified and Traditional Chinese
- Codex's "Approve for Me" mode routes approvals to Codex's own reviewer, and orchestrator tools that act — running commands, sending messages, transferring files, cancelling tasks — ask for permission under every agent
- Codex warns before an account's quota runs out, and no longer drops a generated image, a finished plan, hook runs or review decisions; its own title, `/model` switches, warnings, `/review` markers and sleeps reach the session
- Qoder's plan appears as TodoWrite steps
- Antigravity CLI (`happy antigravity`) is a fifth agent over ACP, with the account's models and thinking levels, permission modes (including Auto where the CLI's terminal sandbox is available) and plan mode, resume, copy, fork (also from a message) and upgrade, usage stats, and orchestrator tasks (`antigravity`) with a live preview
- DeepSeek Harness (`happy deepseek`) is a sixth agent over ACP, with the models and thought levels `dsh` lists, its permission modes, image attachments, usage stats, review, resume, copy, duplicate, fork (also from a message), CLI updates, and orchestrator tasks (`deepseek`)
- Every multi-agent picker, history tab, usage view, orchestrator list, watch name and CLI output follows one consistent order: Claude, Codex, Antigravity, DeepSeek, Qoder, Qoder CN, Gemini
- Antigravity, Qoder and DeepSeek sessions receive Happy's system prompt natively; Antigravity reports context compaction with a summary and resets its context usage, and its task list shows as a checklist with skipped and failed steps marked
- `/` commands and `$` skills are badged by scope (project, user, plugin, built-in) for every agent; DeepSeek sessions also list the skills under the project's `.dsh/skills` and `.agents/skills` and your home directory's `skills` folders
- Native client slash commands (`/fork`, `/rename`, `/plan`, `/default`, `/model`, `/effort`, `/resume`, `/context`, `/new`, `/compact`, `/usage` for account quota across Codex/Antigravity/Claude/DeepSeek, and `/btw` for side questions without interrupting Claude or Codex), plus native `/compact` for DeepSeek and Qoder, per-step ACP context streaming, and optional Claude idle pre-compaction (54 min) and subprocess release (60 min) controls
- Global and repo-scoped Quick Commands library accessible from chat, new-session composer (`/` autocomplete), terminal, Workspace (mobile), and Settings (tablet/desktop), supporting reusable prompts and terminal commands with optional auto-submit

### Voice Assistant (Happy Voice)
- Voice gateway auth now uses short-lived tokens for improved security
- Volcano (火山引擎 / Doubao) real-time gateway powering speech-to-text, LLM, and text-to-speech, replacing the earlier LiveKit / ElevenLabs stack
- Native in-call voice on iOS with streaming text-to-speech, connection state gated on room-state changes, and the microphone guarded during a call
- Selectable voice timbre and speech rate; multilingual replies default to the seed-tts-2.0 voice
- Smarter LLM text cleaning before speech — trivial short text skips cleaning to cut latency, with localized in-call announcements
- Voice assistant configuration syncs across devices via end-to-end-encrypted user settings
- Microphone mute, voice message send confirmation, "thinking" indicator
- Context-aware voice: app state is injected into the voice LLM automatically
- Read any AI reply aloud with a one-tap voice button in the message footer — true streaming text-to-speech starts playback as audio is synthesized, and starts sooner because the voice gateway token is cached and the audio route switches while the stream is prepared, backed by a global read-aloud queue and a draggable floating player so you can line up messages and control playback from anywhere; the button shows bouncing equalizer bars while a reply plays and becomes a stop button on web hover; a v4 text-cleanup prompt with a digest mode keeps the meaning, speaks `<options>` choices and skips paths, hashes and URLs instead of spelling them out, condensing long messages for smoother narration
- Manage sessions by voice — start, switch, and message a session through dedicated voice tools with a single session-settings mode parameter, clearer titles, and an auto-close countdown on the session-picker cancel button
- Upgraded to Doubao Seeduplex 3.0 and Seed-TTS 3.0 with 244 voices and a language filter, a unified floating audio dock, and a voice timeline view
- iOS read-aloud streams as HLS, so a reconnect mid-playback resumes instead of restarting from the beginning

### GitHub Integration
- Browse connected repositories and move between GitHub-backed work from the app
- Connect your GitHub account and browse repositories, issues, and pull requests
- Create, comment on, close, and reopen issues and pull requests from the app
- Start an AI session with issue or pull request context, and return to linked sessions from the detail page
- GitHub lists use Octicons, and the repository list is cached locally so returning to it is instant
- List totals are cached with a spinner while they refresh, and issue and pull request comments get a scroll-to-bottom button
- DooTask and GitHub share one context card when starting a session, and disconnecting moves to each list's header

### Multi-Repo Worktree Workspaces
- Create, switch, and archive multi-repo workspaces from the app
- Per-repo branch selection, settings, and scripts
- Aggregated git status across repos
- Auto-generate workspace `CLAUDE.md` / `AGENTS.md` with `@import` refs
- Worktree merge and PR creation with target branch selection
- AI-powered PR code review with results posted as GitHub comments

### Code Browser & Git Management
- Securely preview images and supported files, with downloads up to 100 MiB
- Full file browser with search, Monaco editor viewing/editing
- Commit history with branch selector (local + remote)
- Git changes page: stage, unstage, commit, discard
- Per-file diff stats (+N/-N) for Claude, Codex, and Gemini
- Image preview with sharing support
- Commits list tags the commit at the upstream branch tip
- Copy the current browser breadcrumb path directly from the navigation bar
- Loading feedback for bulk git actions while the operation runs
- Opening Files from git status focuses the relevant changed files
- The folder picker holds still when going into or out of a folder, with a back button beside home
- Long paths in the file list are shortened in the middle, so their start and end stay readable
- Session owners can open files outside the session workspace in read-only view over the machine daemon, with home-directory paths shortened to `~/` and a cleaner file viewer header
- Inline audio and video playback inside the file viewer, plus clickable directory links in chat ("Browse files") that open straight into the file browser

### Session Sharing
- Share sessions with friends via direct invite or public link
- End-to-end encrypted: NaCl Box (direct) and token-derived keys (public links)
- Real-time sync of messages, git status, and voice chat across shared users
- Access control with view, edit, and admin permission levels
- "All / Shared with me / Shared by me" filter tabs and share indicator in session list
- Public share web viewer for link-based access, with paginated message loading so long shared conversations open faster
- Recipients of a shared session can upload chat images, and a failed send names the real reason
- Public share pages fold tool runs like active sessions, and tool/diff action buttons stay visible on touch devices instead of relying on hover

### DooTask Integration
- Task list with filters, search, pagination, and status workflows
- Task detail with HTML rendering, assignees, files, sub-tasks
- Real-time WebSocket chat (Slack-style layout, emoji reactions, voice playback, images/video)
- One-click AI session launch from any task (MCP server passthrough)
- Create tasks and projects directly from the app with cross-platform date picker
- Globalized WebSocket connection with real-time task updates and persistent server-side connection
- DooTask recents merged into the main inbox with persistent cache and silent background refresh
- Session avatars on DooTask-related sessions, chat header adapts to dialog type
- Empty chats show a consistently centered empty state
- DooTask devices are identified as Happy Next, with a simpler connection login and cross-device connection sync
- The task list is cached per filter and refreshed in the background
- Tap any image in a chat to browse every image in it; messages offer select-copy, and copy takes a long message's full text
- A one-to-one chat's details show the other person's card — avatar, online status, title, department and email

### Self-Hosting
- One-command `docker-compose up` (Web + API + Voice + Postgres + Redis + MinIO)
- Custom server shortcut button in desktop settings for quick server configuration
- Service discovery for API and voice config endpoints
- Default API endpoint racing chooses the fastest official config endpoint when no custom/self-host server is configured
- Separate origins architecture (no path reverse proxy)
- `.env.example` with full configuration reference
- Runtime env var injection for Docker builds
- Zero-cost nginx `/healthz` endpoint for load-balancer / uptime probes
- The server image runs database migrations automatically on container start (set `SKIP_DB_MIGRATIONS=true` to opt out)

### Sync & Reliability
- v3 messages API with seq-based sync, batch writes, and cursor pagination
- HTTP outbox for reliable delivery when WebSocket is unavailable
- Server-confirmed message sending with retry and message receipt tracking
- Fixes for cursor skip, outbox race, message duplication/loss
- Chat reducer no longer synthesizes out-of-order completed-permission messages
- Message send hardened for flaky networks; draft restore is suppressed while a send is in flight
- Session loading reliability: 60s message-fetch timeout, bounded incremental catch-up with tail-jump on large gaps, thinking-state reconciliation on resume, recovery from permanent load failure, refresh indicator across the entire retry loop, and chunked base64 encoding to avoid stack overflow on very large payloads
- Persistent local message cache shows existing conversation history faster when reopening sessions
- Session draft rewritten as a single source of truth — fewer cases of drafts vanishing or reappearing
- The app picks up updates between store releases from Happy's server, checking at launch and each time it returns to the foreground; once one is downloaded, the inbox offers to restart into it from any screen

### Chat & Session UX
- Image attachment, clipboard paste (web), and desktop drag-and-drop in new or active sessions, and any other file can be dropped or pasted on web too; image support in drafts and high-quality pass-through up to 1568px preserve text sharpness in code/UI screenshots, while multi-image previews stay on the selected image
- Session titles seeded from the first user message for new sessions (until an AI summary takes over)
- Slash command results surface even when the agent emits no assistant message (e.g. unknown commands no longer blank out)
- Slash-command autocomplete shows each command's source scope (repo / user / plugin / system) and kind; after selecting a root command, suggestions stay limited to its matching subcommands instead of mixing in skills for free-form arguments; session capabilities are stored separately from metadata and sync live so command and skill lists stay fresh
- `/duplicate` command to fork a session from any message, including directly from an AI reply, with more reliable user-message target resolution
- Sending shows an optimistic "Processing…" status immediately, plus a "refreshing" indicator while the message list reloads
- Message pagination, unread blue dot indicator, compact list view
- Conversation minimap panel — tap to jump to any part of a long conversation at a glance, populated from the offline message cache so the overview is available even before messages finish loading or while offline
- Minimap overlay placement is polished for smoother long-conversation navigation
- Web conversation list rebuilt as a model-driven virtualized list — jumping to a message centers instantly (with a subtle shake when you're already there) and history loads on demand as you scroll; scrolling is stabilized so gestures don't jump, scroll-to-bottom lands on the true bottom, and a proxy scrollbar replaces the distorted native one for an honest scroll position
- Context usage tooltip on the context indicator showing token-count breakdown details
- Resizable sidebar on web — drag the edge to adjust width
- New session defaults now pick the best available machine automatically
- New session: an MCP tools row picks which MCP servers the session gets — DooTask over its dedicated `dtp_` personal access token, GitHub's MCP server, 33 curated templates from Context7 to Figma, custom HTTP or STDIO servers, and a paste-a-JSON import; the selection is remembered and travels with the session
- Per-machine session tabs (sessions grouped by the machine they run on), each tab showing a stable status dot — orange when a session on that machine needs permission, reflecting the live thinking state — while the aggregate 'all' tab stays dot-free; session preview expand/collapse, metadata caching
- Collapsible project folders group related sessions, with folder state retained locally
- Machine tabs remain visible when shared sessions are present, and the Shared by me list refreshes after sharing changes
- Recent session history pagination for faster initial load
- Session rename with lock (prevent AI auto-update), search in history
- Session-info quick actions for common session tasks
- Seven session color markers can be assigned or cleared from session menus for quick visual organization across session lists
- Options click-to-send / long-press-to-fill, scroll-to-bottom button
- "Always show context size" defaults to on so usage is visible without opening session details
- Per-message action bar with copy, fork-from-here (with progress spinner), read-aloud, and full timestamp on web hover / native tap
- Web desktop: hover-to-show copy button on chat messages and right-click on options reusing the mobile long-press behavior
- Mobile text selection: in-app selection page uses browser-native long-press with static syntax highlighting (Lezer) for reliable first-tap selection on Android
- Pull-to-refresh, inset dividers, Agent tool display with robot icon
- Subagent cards work with Claude Code's renamed Agent tool — the card lists the tools it ran, up to five with a "Show all N tools" toggle, and the detail page lists every tool between input and output
- Tool input/output formatted as key-value pairs instead of raw JSON
- Unrecognized tool calls render as a generic 'other' block with a dynamic title and icon, instead of an empty placeholder
- Agent event messages strip ANSI escape codes from child-CLI stderr so subprocess banner color sequences no longer leak into the chat as raw `[90m…[0m`
- `preview_html` tool for full-page HTML preview, with supported tool messages opening previews directly, plus colon-separated MCP tool naming
- Codex in-progress plan steps remain visible while a session is running
- CLI hot-upgrade support mid-session
- Path picker with directory autocomplete via remote machine listing (web + mobile)
- Session header unified across iOS / Android / web with left-aligned title, machine name shown before the project name in the subtitle, new-session button on the header right, and a header title in the session info screen
- Shared audio and video files play inline (audio) or fullscreen (video) across native and web, with unified card styles, live save progress, and bidirectional cache reuse between preview and save
- Desktop project headers include a direct new-session action
- Consistent back-button and header-action alignment across session and machine screens
- Long user messages (>20k characters) collapse to a preview with a Show More toggle; text selection inside messages on web is fixed
- Installed Codex skills appear in slash-command autocomplete; short-screen empty states and initial web-message layout are more reliable
- Codex interactive questions support choices, custom Other values, free-form text, and masked sensitive answers
- Session rename and mark-as-read / mark-as-unread from the session context menu, with the acting row ringed so the menu's target stays unambiguous
- On iOS, long-press menus on sessions and files no longer leave a blank row or a black block behind, a file's menu no longer opens the file as it appears, and the lifted row has rounded corners
- A long press on either of the chat header's buttons opens a menu — session details, delegations, the session's CLI upgrade, a new session here or elsewhere, a terminal and archiving
- Session color markers are drawn as a bar down the row edge, so a column of them can be scanned and unmarked rows reserve no space; the compact list now marks every session state
- Compact list view is stored per platform, so the denser desktop list and the mobile list keep their own setting
- A new session is no longer offered from a session shared with you
- Assistant turns carry a timer above the reply — counting up while the turn runs and reading as a duration once it settles (hover on web, tap on native)
- The conversation minimap marks AskUserQuestion calls, HTML previews, and `send_file` deliverables with leading tool/attachment icons, keeps compaction summaries off the rail, smooths Safari scrolling via fixed-height virtualization, and auto-restores row hover and preview cards once scrolling settles
- In-progress AskUserQuestion answers survive scrolling away, new messages, and reloads as drafts
- Images opened by file-reading tools render as previews, and `preview_html` can read a document from a file path
- Thinking and image placeholder rows are hidden, and "show thinking messages" now defaults to off for new users
- The conversation minimap reaches prompts and questions a device never paged in, walking older marked messages from the server; hovering the rail opens a card listing every landmark, and hovering a row previews it in full. The card sits beside the rail, follows the pointer as you scrub, scrolls on its own draggable thumb, and moves the rail with it
- A device that hides thinking keeps the turn's thinking off the server, saving bandwidth and CPU
- A usage-limit reset names its timezone, and the navigation scroll edge stays soft on iOS 27

- A turn's process folds into one line — how long it took and how many tool calls it hid — that opens on a tap, with the line naming what the agent is doing while the turn runs; a settled turn's summary stays unfolded when the agent ends on a checklist tick, a title change or a reasoning step
- A compacted conversation's summary collapses to a single tap-to-view line, however short it is
- The landmark minimap rail is summoned by a swipe in from the right edge on touch — slide to pick a mark, release to jump — with a card previewing the mark under your finger
- The composer's standalone abort button is gone: the round button becomes a stop button while the agent is busy and there is nothing to send, and Escape aborts on a double press
- A local session's folder can be revealed in Finder, or in Explorer on Windows, from a session menu now split into sections

- A plan proposal shows folded at the shape of a proposal — marked on the landmark rail and kept out of the turn's fold — and submitting one sends it as the request it is
- A step waiting on a permission stays out of the fold, so the question is never folded away
- The fold line holds the position it was tapped at on web and native alike, instead of snapping when the page settles around it

- On iOS a glass composer floats over every chat screen, docked to the keyboard, so new messages, short chats, and empty states stay in step as it opens and closes
- The native message list runs on LegendList for smoother scrolling, follows new messages to the end even in bursts, and starts short chats at the top
- An open session is no longer marked read while the window is unfocused or idle, and archived sessions stay offline
- Customizable session avatars, fullscreen markdown table viewer without streaming row-height jitter, message stashing from the composer add menu, web conversation minimap pagination, unified session naming with pinned manual renames (`happy session rename`), stacked in-session jump navigation, and direct session deep-linking from push notifications

- The session list is scoped by machine — a machine rail beside the list on tablets and desktop, a machine switcher sheet on phones — with shared sessions folded into their own sections and machines reorderable by dragging in Settings
- Projects are named by their directory, with the machine or parent directory added only where two projects would read the same, and a setting brings back full paths
- A turn's steps fold in runs between the agent's words, so narration, questions and permissions stay on screen, and folded lines show running delegated tasks
- Long-running tool times read as mm:ss and HH:mm:ss, the web minimap sits at the right edge, and the web chat list no longer jumps while scrolling
- Text selection previews open as code, JSON or markdown to match the source, and the web session history preview supports text selection, smooth scrolling and timestamps
- Claude's built-in slash commands show their descriptions, and the header's connection status keeps its color on Android and the web

- Attach files to a message from the add menu; the agent reads them on the session's machine, and they show as cards with typed, colored file icons that open in the file viewer
- Pin sessions to the top of the list, including in the sharing views, and hover a session on web for a card to rename, locate, pin or archive it
- The session list lies flat on the background: in the all machines view each machine heads its sessions with a pinned band, rows are inset and rounded, a session marked with a colour is tinted with it, and the selected one gets a bar at the list's edge
- Double-tap the sessions tab, or tap the shown machine on the rail, to jump to the next session that wants a look
- Copy, read aloud and long-press take a reply split across several blocks as one whole
- The new session wizard and the remaining English strings follow the app language
- Machines get preset avatars, can be reordered by dragging in the sidebar from its right-click menu, and idle machines can be hidden from the rail and the switcher
- The machine page opens a terminal in the machine's home directory, and its recent sessions link to that machine's full session history

- Qoder CLI is a fourth agent (`happy qoder`) in two builds, Qoder and Qoder CN, each with its own account's models and reasoning efforts, permission modes and plan mode, session history, resume, forks and `/duplicate`, image input and context usage
- The command palette searches every machine's message history, groups hits by session, keeps a search history, and shows its commands as tiles when idle
- A terminal panel docks along the bottom of the app on web and desktop, holding every shell under whatever page is open
- On iOS, terminal tabs can be dragged along the tab strip into a new order, and long-pressing an inactive tab no longer switches to it
- The new session screen gathers session type, machine, path and repos into one card, picks the agent from an AI tab, and offers `/` command and `$` skill autocomplete, file attachments and scheduled send before the session starts
- Recall sent messages with ArrowUp/ArrowDown, and `/` and `$` suggestions rank by match quality and recent use
- Sessions with scheduled messages are marked in the list with a countdown in the hover card, and the list sorts by last message time
- Turns fold on iOS and Android as on web, the previous turn slides shut when you send, thinking folds like a tool call, and automatic compaction is announced like a manual `/compact`
- Every bottom sheet shares one look and returns to its place when the keyboard hides

- Copying or resuming a session brings over only what was said, with a divider naming where it came from, and archived sessions (Codex included) can be forked, with a banner offering resume in place of the composer
- A turn an agent starts on its own, such as a background task reporting in, gets its own place in the chat across supported agents
- Read aloud picks up where a flaky network cut it off, retrying through an outage of up to 30 seconds
- The reset time in a Claude usage-limit notice opens the schedule sheet
- Session list rows tell when a session last moved, a project's header opens its card, and machines fold in the all machines view

- On phones the session list opens a search page over sessions, machines, pages, actions and messages, with recent searches, and every search field shares the iOS system look on every platform
- The session list's "+" starts a new session on a tap and opens its menu on a long press — as does the CLI update beside it, whose row is in that menu — and menus show an icon on each row
- Scheduled messages offer finer relative times, from 10 minutes to 5 hours
- A copied Claude session's context bar reads right from the start

- Session rows no longer swipe; archive and delete stay in the long-press and right-click menu, and the inbox deletes an update and handles friend requests and friends from the same kind of menu
- The image viewer moves between images with the arrow keys on web and desktop, previous and next buttons on the web, and a tap on a pagination dot
- The command palette marks archived sessions with an Archived badge

- Photos, videos, files, text and links shared from another app open in a new or online session's composer, nothing sent; on iOS you pick the session right in the share sheet
- Long text in the composer opens on a full page of its own, with a send button at the bottom
- The Library entry takes videos too, uploaded to the session's machine as files

- A running delegated task on a folded line is named by the chat header's own icon
- Pending message details keep the dark theme background
- Claude now shows the notices it sends — information, retries, refusals and model fallbacks, denied permissions with a reason, killed agents — keeps its Task card and session title in step, and reports rate-limit warnings once per window
- Orchestrator runs, tasks and attempts hang off one continuous timeline with status dots; folded lines are cut in the middle so the part that tells two steps apart stays visible
- The session hover card stamps the agent's mark faintly beside the title, and commit details, session info and Settings open directly on the page instead of white cards
- The fifth avatar pair is ice-white on a slate disc, and 43 thin-line icons no longer fade at small sizes
- Antigravity, DeepSeek, Qoder and Gemini file edits fold into one-line file rows (tap to open the diff), ACP tool rows keep their step descriptions on folded lines, and unrecognized tools (plus Claude's NotebookEdit) fold to one line across every agent
- Session info carries a "Session resources" row listing every image, file, HTML preview and failed tool result in the session, with a count; the history stays end-to-end encrypted, the app reads it once, and the server tags resource rows so later visits read only the tagged rows plus anything newer
- The session info page puts short values (host, versions, model, path, times) on the right, and a long press on either session ID opens a menu to copy the Happy ID, the agent ID, or both with labels
- Agents can show images and send files in the chat — an image opens full screen from its thumbnail, the viewer pages through pictures still loading, and a file arrives as a row you can open or download, kept for offline use
- A pending AskUserQuestion opens in a panel docked over the composer, collapsible to a pill above it, with keyboard answering on web (digits pick options, arrows move and page, Enter advances or submits); answers from agents using Happy's MCP tool show up correctly, and `send_file` rows stay out of folded tool runs
- The phone's bottom tabs gather Tools, Records & Stats and Integrations into one Workspace tab
- Usage statistics are rebuilt from each agent's local logs on the machine in hourly buckets, so totals stay correct after reconnects and re-syncs; the agent filter scrolls horizontally, and the usage view supports historical daily navigation, chart drill-down, viewport-fit 30-day charts, and silent cached refresh
- Mermaid diagrams render offline, open full screen with zoom, and keep their size when you scroll back
- Up to 20 images can be staged per message, and the iOS picker exports large selections without stalling
- `file://` links and line-range anchors open the file at those lines, and links whose text contains brackets render correctly
- Folded turns and segments show running todo progress (e.g. 3/7) and tool or thinking icons
- Terminal actions sit in the header, and the tab strip hides when only one tab is open
- The machine page lists uninstalled agent CLIs with install guides, and further CLI updates queue while one is installing
- Zoomed images pan in any direction in the image viewer, with momentum and edge resistance, and pinching stays under your fingers
- File previews align markdown tables, honor `<br>` line breaks, and zoom Mermaid diagrams offline
- HTML previews from session resources and `preview_html` open on the web, in a sandboxed frame
- Tapping any uploaded, agent-sent, or markdown image in a session opens the viewer across every loaded image in the conversation so you can swipe through them
- Opening a gallery from a tapped image starts on that image, and only the pages around it render, so a long conversation's gallery opens faster
- A faded-out conversation minimap hover card no longer catches clicks on web, so the scroll-to-bottom button works whether or not the card has been shown
- "Update all" on the machine page includes Happy CLI, queueing it behind agent CLI updates before restarting the daemon
- Language settings use the same device-locale detection as app startup with shorter `简体中文` / `繁體中文` labels
- Chat images fit the conversation width at their true proportions — no cropping, no stretching — and a very thin or small image keeps a comfortable tap target
- Per-session Do Not Disturb: toggle notification mute from session info or the session context menu to silence push and desktop notifications for that session; new subsessions default to muted
- Subsessions folding and actions: long subsession lists expand in batches of 10 with "+more" counts, live status dots, and compact 1px thread connector lines; expanded branches persist locally, and the context menu can expand all subsessions, mark them read, or archive them
- Project settings: a per-project hub (from the session list, session info, new session screen or Settings) edits agent-native host files — Claude project memory, instruction and rule files, directory trust, local permissions, repo MCP and skills — and E2E-encrypted session defaults (default agent, MCP overrides, env vars) applied automatically to new sessions
- Custom project display names synced across devices, with unified project naming everywhere
- Session hibernation (idle & manual), seamless in-place CLI upgrades & in-place session revival: daemon-managed remote sessions hibernate automatically after extended inactivity (controlled by a separate 90-minute idle hibernation toggle) or on demand from Session Info to free memory down to 0 MB, stay listed with a green online dot (labeled "Online · Hibernated" in session info and hover cards) while waking transparently in place on new messages, scheduled runs, callbacks, or cross-session reads; hibernated, offline, and archived sessions can inspect git status, files, tool diffs, and tool outputs directly via the machine daemon without waking; upgrading a session's Happy CLI or resuming a disconnected/archived session restores it in place under the original session ID (including automatic Codex unarchive) while Duplicate continues to fork
- `#` session mention autocomplete in chat, in-session `Cmd+F` / `Ctrl+F` floating find bar (searching loaded and archived messages with match highlighting and jump navigation), DND-bypassing inbox notices from agents (`happy notify`) anchored to session messages so opening a notice jumps straight to the linked message (with focus/reshow jump guards), focused inbox display (hiding read notices and showing up to 5 unread inline plus a header bell badge), a dedicated Notification History screen (All / Unread / Read filters, pagination, mark all read, clear read, mark unread, confirmed delete, and live cross-device sync), plus one-click mark-all-read context menus for unread sessions, inbox, and scheduled tasks
- Enriched session hover cards with inline two-step archive confirmation and GPU-accelerated hover motion, status dots on collapsed project and machine group headers, experimental global daemon CLI auto-update toggle, and Chinese in-app changelog support

### CLI
- `happy update` self-upgrade, `happy --version` with all agent versions
- Agent CLIs: Claude Code, Codex, Gemini, Antigravity, DeepSeek, Qoder and Qoder CN are checked for new versions with Happy CLI and updated from the machine page's CLI Versions group or the update marks
- Daemon auto-start on boot (`happy daemon enable/disable`), restart command
- Unified system prompt injection for Codex and Gemini
- Message receipt tracking with legacy compatibility
- Permission-mode switches from the app forward synchronously to the running Claude subprocess (no longer wait until the next message)
- Stop/ESC interrupts now keep the Claude and Codex backends warm so the next message resumes instantly instead of cold-restarting; Gemini's interrupt feedback now matches Claude/Codex with a `[Request interrupted by user]` marker
- Switching model or toggling plan mode hot-swaps on the already-warm Claude subprocess instead of cold-restarting, so changes apply instantly mid-session
- Switching a session from remote back to local cleans up terminal stdin so leftover raw-mode input no longer leaks into the terminal
- Multiline skill metadata parses correctly, and enabled Codex plugin skills are discovered consistently
- Happy CLI v0.9.1 bundles Codex v0.155.1 with current App-Server interaction support
- Stale archived Codex session index entries are cleaned up
- Resume Codex sessions from a scrolling picker, by session ID, or from the latest session, with working-directory selection
- Codex exits cleanly without leaving the terminal hanging

- Terminals run on the machine rather than in the app: each shell lives in a forked worker of its own so a misbehaving shell cannot take the daemon down, output streams as its own event rather than riding RPC, and the server relays the frames with the control bytes inside the opaque payload escaped
- Where tmux is installed those shells outlive the daemon — the next daemon attaches to what the last one left, so a restart costs the connection and not the session
- Automatic compaction summaries are flagged the same way manual ones are, and Happy's own UI tools are never put to the user as permission questions

- Happy CLI v0.9.2 bundles Codex v0.155.1; terminal shells start with better defaults and handle input more predictably, and a cold Codex download no longer reads as a failed handshake
- The Codex model list gains GPT-6-Astra's Ultra effort and drops the models OpenAI retired (GPT-5.4, GPT-5.4-Mini, GPT-5.2), while a session already running on a retired model keeps the model and effort it was created with

- Happy CLI v0.10.0 bundles Codex v0.159.1, follows the server's model catalog, and drops the deprecated OpenClaw integration
- New Codex sessions start on Codex v0.159.3, and archiving a Codex session goes through the running app-server daemon

- Happy CLI v0.11.0 keeps Codex fast mode off unless a delegated task asks for it, and counts messages correctly in Claude, Codex and Gemini history lists; new Codex sessions start on Codex v0.160.1

- Happy CLI v0.12.0 sends attached files to the agent, keeps session profiles separate per agent, and no longer misreports not-logged-in on `sudo happy update`; new Codex sessions start on Codex v0.162.0
- New Codex sessions start on Codex v0.162.1

- Happy CLI v0.13.0 adds Qoder, checks for new releases on its own and installs them when you ask from the app, upgrades a root-owned global install through passwordless sudo, archives each session's messages for search, and sends Gemini's and Qoder's reasoning as one thinking message

- Happy CLI v0.14.0 adds `orchestrator_transfer` and encrypted orchestrator tasks, forks archived Codex sessions, keeps Qoder's model list cached, and a daemon started from inside a session no longer makes new sessions resume it; new Codex sessions start on Codex v0.163.0

- Happy CLI v0.15.0 serves terminals to the desktop app on the same computer over a local, token-protected connection

- Happy CLI v0.16.0 fixes Codex's "Approve for Me" mode, asks before orchestrator tools act, carries a copied session's context window, and marks each message as text or other so the watch loads only text

- Happy CLI v0.16.1 describes the orchestrator and `preview_html` tools more accurately, so agents pick the right working directory and prefer a file path for HTML previews

- Happy CLI v0.18.0 shows what Codex used to drop — generated images, plans, hook runs, review decisions, warnings, thread metadata, `/review` markers and sleeps — warns before a Codex quota runs out, and shows Qoder's plan as steps
- Happy CLI v0.19.0 surfaces the notices Claude already sends, keeps the Task card and session title in step, and classifies 76 Claude system subtypes so an upgrade fails a test instead of dropping them
- Happy CLI v0.20.0 keeps a turn's thinking off the server when the device that opened it hides thinking, and stamps landmarks on messages so the minimap can reach older ones
- Happy CLI v0.20.1 keeps subagent cards working after Claude Code renamed Task to Agent, so a subagent's prompt and later messages stay under its card
- Happy CLI v0.21.0 separates Qoder and Qoder CN into two agents, lets an orchestrator task run on Qoder CN, and makes a Claude session's switch to bypass permissions take effect; new Codex sessions start on Codex v0.171.0
- Happy CLI v0.22.0 adds Antigravity as a fifth agent, lists every agent's models from its own CLI, updates agent CLIs alongside itself, and runs the machine's own Codex instead of a pinned version; turns a Qoder background task starts reach the app
- Happy CLI v0.23.0 adds DeepSeek Harness (`dsh`) as a sixth agent over ACP, adds Antigravity's Auto permission mode, orders every agent list consistently, and trims ACP agents' Edit and Write inputs so diffs open on tap
- Happy CLI v0.24.0 lets agents show images and send files in the chat, with shared-file storage and thumbnails, and tags resource records for the session resources page
- Happy CLI v0.25.0 runs scheduled tasks on the machine, rebuilds usage from local agent logs, unifies the orchestrator skill, badges command scopes, stages up to 20 images, and keeps large ACP edit diffs out of the session
- Happy CLI v0.26.0 keeps the appended system prompt (including DooTask context) when sessions are spawned, copied, resumed or forked, so Antigravity, Qoder and DeepSeek no longer restart on the first message; scheduled task runs time out on inactivity
- Happy CLI v0.27.0 adds mid-turn steering for Antigravity and DeepSeek, discovers local skills for DeepSeek Harness sessions, keeps ACP JSON-RPC errors instead of collapsing them into a startup failure, and runs scheduled tasks in one bound session under the task's notification policy
- Happy CLI v0.28.0 adds the session MCP tools selector to new sessions — DooTask over a dedicated `dtp_` personal access token, GitHub's MCP server, 33 curated templates, and custom HTTP or STDIO servers injected with the session
- Happy CLI v0.29.0 queues Happy CLI updates behind agent CLI updates during "Update all", lets session owners read external files over the machine daemon, clears pending DeepSeek permission requests when a tool call finishes, and generalizes multi-agent copy
- Happy CLI v0.31.0 adds the `happy emulator` command for local or remote (`--machine`) Android emulator, iOS Simulator and USB iOS device control (input, screenshot, rotate, app lifecycle, logs, crashes, exec), `happy session mute` / `happy subsession mute` for notification Do Not Disturb, cross-machine authorization rule enforcement with interactive approval, and WebRTC DataChannel P2P direct terminal streaming
- Happy CLI v0.33.0 adds two-stage idle session hibernation (60m subprocess stop + 30m idle → 0 MB outer process exit) with transparent in-place wake, seamless in-place session CLI upgrades preserving active Codex/Claude state, in-place revival for disconnected and archived sessions (including automatic Codex unarchive), and slimmer CLI startup memory usage
- Happy CLI v0.33.1 serves persisted tool diff details and tool outputs directly over the machine daemon for hibernated, offline, and archived sessions without waking them, hardens hibernation snapshot fidelity and archive/worktree lifecycle handling, and fixes Antigravity `/compact` turn state rendering
- Happy CLI v0.34.0 adds `happy notify` for DND-bypassing inbox notices, `happy session mark-read/stop/archive` and `happy schedule` ops commands, an experimental global CLI auto-update coordinator, an independent idle-hibernation toggle, in-place revival for bound scheduled-task sessions, macOS keychain unlock and Spotlight app launching, and ACP bold-heading message chunk fixes
- Happy CLI v0.35.1 syncs `modelMode` via session metadata and inherits the parent session's current model when spawning same-agent subsessions
- Happy CLI v0.36.0 anchors `happy notify` inbox notices to session messages automatically (with optional `--message-id`, `--message-seq`, and `--message-local-id` flags) so opening a notice jumps straight to the linked message
- Happy CLI v0.36.1 adds manual session hibernation support (including Gemini sessions) via Session Info RPC, and falls back to `get_context_usage` when Claude streaming token usage reports zero

### Bug Fixes & Stability
- 255+ bug fixes: message sending reliability, session lifecycle, Markdown rendering, navigation, voice, DooTask, sharing
- Push tokens remain bound to only the active account and are cleaned up reliably during logout
- DooPush mobile notifications with registration cleanup when switching accounts or signing out
- Security: shell command injection fix, plan mode permission handling
- Performance: payload trimming for mobile, lazy-load diffs, rendering optimization, incremental session catch-up on open
- Web and desktop keep large caches in IndexedDB, and a write that would exceed the browser's storage quota evicts expendable caches instead of breaking the app
- Android no longer hangs at startup from oversized update logs, and the web text shimmer no longer stalls in WebKit
- iOS: header-right buttons no longer scroll lists back to the top
- Bottom-sheet inputs keep their state inside the sheet, so text is no longer duplicated under the IME
- Desktop badge count ignores archived or offline permission requests, and shared session read state refreshes reliably
- Desktop software updater reads the current version from diagnostics
- Mobile "all machines" project sorting matches the desktop machine order
- Fixed iOS and Android push notification navigation (APNs `trigger.payload` extraction and Android OEM notification taps) so tapping a session or notice notification opens the target directly
- Broad Web/Safari and Android performance optimizations (patching `react-native-unistyles` web DOM/Fiber retention, smoother session list and native tab rendering, and eliminating Android push retry storms), plus hiding CLI upgrade prompts on hibernated sessions

### UI & Polish
- Native platform-feel mobile UX: iOS / Android use the platform-native bottom tab bar and native header on home, chat, and inbox screens
- Inbox-first bottom tab order, "Session" tab label, dedicated navigation icons (no more brutalist placeholders)
- iOS polish: chevron-only back button, header avatar geometry/clipping fixes, centered native header title, centralized status bar controller, stable action menus while the keyboard is visible, conflict-free image opening after dismissing the keyboard, and duplicate sheets without white overlays
- iOS 26 fixes: scroll-edge fade suppression, full-screen translucent chat overlay with keyboard, prompt modal presentation
- iPad / Mac windowed-mode polish: sidebar header reserves space for window controls, fixed session header resize, top-tab insets, list divider rendering, and windowed keyboard overlap
- Web: bottom tab bundling fix, session header navigation fix, path autocomplete focus handling
- Refreshed Happy Next logos, favicons, splash screens, notification assets, and mobile/desktop icons
- Adaptive system-theme updates now apply reliably across app and desktop authentication windows
- iOS scanner camera-permission flow proceeds directly from its explanation to the system request, with the unused motion permission removed
- Dark mode fixes throughout the app
- i18n improvements (Chinese Simplified/Traditional, CJK input handling)
- Markdown rendering: tables, inline code, nested fences, clickable file paths
- Keyboard handling, loading states, navigation stability, icon font preloading
- iOS: the first tap after typing works again, and the composer's buttons answer on the first tap with the keyboard up
- Text is set in the system font, so Chinese takes the same weights as Latin, and the inbox, DooTask and GitHub lists lie flat like the session list

Full changelog: [docs/changes-from-happy.md](docs/changes-from-happy.md)

- The status row marks the session's vendor with a small logo in front of the model label, derived from the same source as the model list
- The desktop sidebar, welcome screen and settings draw the brand wordmark from the outlined SVG logos

- iOS 26: floating buttons and the action menu use Liquid Glass, and every bottom sheet floats as a Liquid Glass card, centered at a readable width in wide windows; header, row, long-press, picker, filter, and attachment menus open as native iOS menus; and every screen sits under the soft scroll-edge header with connection status in its subtitle
- Pressed session rows, task cards, and GitHub rows highlight like the other lists
- Terminals open from the Features group in Settings, and the HTML preview takes the page's own title
- Terminals also open from a session's quick actions, are drawn with xterm.js on the web with CJK text, spaces and styled runs kept on their cells, open in a popup window in desktop browsers, stay mounted while recently shown, and show a hollow cursor when unfocused
- The empty-session placeholder shows on web and desktop in every language, the iOS new session card spacing is even, and the DooTask error banner floats above the tab bar
- Every date and time picker uses one circular wheel on iOS
- Bottom tab badges come in multiple colors, Sessions shows a status dot, and VoiceOver reads badge counts
- The sidebar machine rail uses circular tiles with a floating footer, and a crowded input status row truncates instead of overlapping
- Unified 12pt top content spacing below headers, a polished project sidebar and settings view, and a cleaner project settings layout
- Settings → Usage no longer duplicates live account quotas (quota remains available via `/usage` in chat)

## 📦 Project Components

- **[Happy App](packages/happy-app)** - Web UI + mobile client (Expo)
- **[Happy CLI](packages/happy-cli)** - Command-line wrapper for AI coding agents
- **[Happy Server](packages/happy-server)** - Backend server for encrypted sync
- **[Happy Voice](packages/happy-voice)** - Voice gateway (Volcengine/Doubao-based)
- **[Happy Wire](packages/happy-wire)** - Shared wire types and schemas

## Self-host (Docker Compose)

See the **[Self-Hosting Guide](docs/self-host.md)** for complete setup instructions.

## Compatibility note

Happy Next intentionally changed client KDF labels as part of the rebrand. Treat this as a **new generation**: do not expect encrypted data created by older clients to be readable by Happy Next (and vice versa).

## 🏠 Who We Are

We build Happy Next because we want to supervise coding agents from anywhere (web/mobile) without giving up control, privacy, or the option to self-host.

## 📚 Documentation & Contributing

- **[Documentation](docs/README.md)** - Learn how Happy Next works (protocol, deployment, self-host, architecture)
- **[CONTRIBUTING.md](CONTRIBUTING.md)** - Development setup and contributing guidelines
- **[SECURITY.md](SECURITY.md)** - Security vulnerability reporting policy
- **[SUPPORT.md](SUPPORT.md)** - Support and troubleshooting

## License

MIT License - see [LICENSE](LICENSE) for details.
