# Happy Next

Code on the go — control AI coding agents from your mobile device.

Free. Open source. Code anywhere.

## Installation

```bash
npm i -g happy-next-cli
```

## Usage

### Claude

```bash
happy claude
```

This will:
1. Start a Claude Code session
2. Display a QR code to connect from your mobile device (if not logged in yet)
3. Allow real-time session sharing between Claude Code and your mobile app

### Gemini

```bash
happy gemini
```

Start a Gemini CLI session with remote control capabilities.

**First time setup:** run `gemini` once in a terminal to sign in with your Google account, or set `GEMINI_API_KEY`.

### Antigravity

```bash
happy antigravity
```

Start an Antigravity CLI (`agy`) session with remote control capabilities.

**First time setup:** install the Antigravity CLI and sign in once by running `agy`. Copying, forking and upgrading a session needs Node.js 22.5 or newer.

### DeepSeek

```bash
happy deepseek
```

Start a DeepSeek Harness (`dsh`) session with remote control capabilities.

**First time setup:** install DeepSeek Harness (`npm install -g @deepseek-ai/dsh`) and give it an API key, either `DEEPSEEK_API_KEY` or `dsh web`. Copying, forking and upgrading a session needs Node.js 22.15 or newer.

### Qoder / Qoder CN

```bash
happy qoder
happy qodercn   # China build (alias: happy qoder-cn)
```

Start a Qoder CLI session with remote control capabilities.

**First time setup:** install [Qoder CLI](https://qoder.com) and sign in once with `qodercli login` (or `qoderclicn login` for the China build).

## Commands

### Main Commands

- `happy claude [args]` – Start Claude Code session (use `happy claude -- <args>` to pass arguments verbatim)
- `happy codex` – Start Codex mode
- `happy gemini` – Start Gemini CLI session
- `happy antigravity` – Start Antigravity CLI session
- `happy deepseek` – Start DeepSeek Harness session
- `happy qoder` – Start Qoder CLI session
- `happy qodercn` – Start Qoder CN CLI session (alias: `happy qoder-cn`)

### Utility Commands

- `happy login [--force]` – Authenticate with Happy (shortcut for `happy auth login`)
- `happy logout` – Log out and clear local data (shortcut for `happy auth logout`)
- `happy auth` – Manage authentication (`login` / `logout` / `status`)
- `happy notify` – Send a push notification to your devices
- `happy daemon` – Manage background service
- `happy doctor` – System diagnostics & troubleshooting
- `happy update` – Upgrade Happy CLI to the latest version

### Gemini Subcommands

```bash
happy gemini                      # Start Gemini session
happy gemini model set <model>    # Set default model
happy gemini model get            # Show current model
happy gemini project set <id>     # Set Google Cloud Project ID (for Workspace accounts)
happy gemini project get          # Show current Google Cloud Project ID
```

**Available models:** `gemini-2.5-pro`, `gemini-2.5-flash`, `gemini-2.5-flash-lite`

## Options

### Claude Options

- `-m, --model <model>` - Claude model to use (default: sonnet)
- `-p, --permission-mode <mode>` - Permission mode: auto, default, or plan
- `--claude-env KEY=VALUE` - Set environment variable for Claude Code
- `--claude-arg ARG` - Pass additional argument to Claude CLI

### Global Options

- `-h, --help` - Show help
- `-v, --version` - Show version

## Environment Variables

### Happy Configuration

- `HAPPY_SERVER_URL` - Custom server URL (default: https://api.happy-next.com)
- `HAPPY_WEBAPP_URL` - Custom web app URL (default: https://app.happy-next.com)
- `HAPPY_HOME_DIR` - Custom home directory for Happy Next data (default: ~/.happy-next)
- `HAPPY_DISABLE_CAFFEINATE` - Disable macOS sleep prevention (set to `true`, `1`, or `yes`)
- `HAPPY_EXPERIMENTAL` - Enable experimental features (set to `true`, `1`, or `yes`)

### Gemini Configuration

- `GEMINI_MODEL` - Override default Gemini model
- `GOOGLE_CLOUD_PROJECT` - Google Cloud Project ID (required for Workspace accounts)

## Gemini Authentication

### Personal Google Account

Personal Gmail accounts work out of the box once signed in with the Gemini CLI:

```bash
gemini
happy gemini
```

### Google Workspace Account

Google Workspace (organization) accounts require a Google Cloud Project:

1. Create a project in [Google Cloud Console](https://console.cloud.google.com/)
2. Enable the Gemini API
3. Set the project ID:

```bash
happy gemini project set your-project-id
```

Or use environment variable:
```bash
GOOGLE_CLOUD_PROJECT=your-project-id happy gemini
```

**Guide:** https://goo.gle/gemini-cli-auth-docs#workspace-gca

## Contributing

Interested in contributing? See [CONTRIBUTING.md](CONTRIBUTING.md) for development setup and guidelines.

## Requirements

- Node.js >= 20.0.0

### For Claude

- Claude CLI installed & logged in (`claude` command available in PATH)

### For Gemini

- Gemini CLI installed (`npm install -g @google/gemini-cli`)
- Google account signed in via `gemini` (or `GEMINI_API_KEY` set)

## License

MIT
