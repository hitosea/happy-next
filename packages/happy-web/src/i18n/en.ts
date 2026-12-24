export default {
  meta: {
    title: 'Happy Next — Control your AI coding agents from anywhere',
    description: 'Control your AI coding agents from your phone, desktop, browser, or Apple Watch. Free, open source, end-to-end encrypted.',
  },
  nav: {
    docs: 'Docs',
    github: 'GitHub',
    app: 'Download',
  },
  hero: {
    badge: 'Open Source & Free',
    title: 'Control Your AI Coding Agents\nFrom Anywhere',
    subtitle: 'Mobile, desktop, web, and Apple Watch client for your AI coding agents.\nEnd-to-end encrypted. Open source. Self-hostable.',
    supportedAgents: 'Supports Claude Code · Codex · Antigravity · DeepSeek · Qoder (Intl & CN) · Gemini CLI',
    cta: 'Get Started',
    ctaSecondary: 'View on GitHub',
  },
  howItWorks: {
    title: 'Get Started in 3 Steps',
    step1: {
      title: 'Install CLI',
      description: 'Install the CLI wrapper on your development machine.',
      code: 'npm i -g happy-next-cli',
    },
    step2: {
      title: 'Start a Session',
      description: 'Launch any supported agent via happy (happy claude, happy codex, antigravity, deepseek, qoder, qodercn, gemini).',
      code: 'happy claude',
    },
    step3: {
      title: 'Connect Any Device',
      description: 'Scan the QR code from your phone, desktop app, or browser to pair securely.',
      code: '',
    },
  },
  features: {
    title: 'Everything You Need',
    subtitle: 'A complete toolkit for supervising and orchestrating AI coding agents remotely.',
    items: [
      {
        title: 'Multi-Agent Control',
        description: 'Claude Code, Codex, Antigravity, DeepSeek, Qoder, and Gemini as first-class agents — live models, slash commands (/usage, /btw, /fork, /rename), and Quick Commands.',
      },
      {
        title: 'Subsessions & Orchestrator',
        description: 'Delegate work to first-class parallel subsessions in a collapsible tree, run multi-machine shell commands, and transfer files end-to-end encrypted via the unified happy CLI.',
      },
      {
        title: 'Desktop & Direct Terminal',
        description: 'Native-feeling macOS and Windows apps with tray residency, signed updates, and tabbed terminals connected directly to your local daemon.',
      },
      {
        title: 'Scheduled Tasks',
        description: 'End-to-end encrypted cron or one-off agent runs with bound sessions, Git worktree isolation, run history, and notifications.',
      },
      {
        title: 'Apple Watch',
        description: 'View sessions, read replies, dictate or quick-reply, and approve permissions right from your wrist with a watch face complication.',
      },
      {
        title: 'Voice Assistant',
        description: 'Doubao Seeduplex 3.0 & Seed-TTS 3.0 real-time voice gateway with 244 voices, language filter, unified floating audio dock, and voice timeline.',
      },
      {
        title: 'Pending Queue & Steering',
        description: 'Queue messages while an agent is busy, edit or pause drafts, schedule sends, or steer a message into the running turn without interrupting.',
      },
      {
        title: 'Code Browser & Git',
        description: 'Browse files, inspect diffs, preview images and offline Mermaid diagrams, and stage, commit, or discard changes from anywhere.',
      },
      {
        title: 'Workspaces & Integrations',
        description: 'Multi-repo worktree workspaces, GitHub PR workflows, DooTask integration, and per-session MCP tool configuration.',
      },
      {
        title: 'Sharing & HTML Preview',
        description: 'Share sessions via E2EE friend invite or public link, and preview interactive HTML pages generated via /preview-html right inside the app.',
      },
      {
        title: 'Actionable Notifications',
        description: 'Get notified when an agent needs input, and allow, deny, stop, or reply directly from the notification.',
      },
      {
        title: 'E2EE & Self-Hostable',
        description: 'TweetNaCl zero-knowledge encryption keeps your keys on your devices. Deploy your own stack with one Docker Compose command.',
      },
      {
        title: 'Mobile Device Workbench',
        description: 'Drive Android emulators, iOS Simulators and USB iOS devices on any machine from the app — P2P/LAN direct streaming, input, screenshots, plus the happy emulator CLI and cross-machine approval rules.',
      },
      {
        title: 'Remote Desktop (Computer Use)',
        description: 'Control macOS, Windows and Linux desktops in the unified Remote Devices workbench with H.264/WebRTC direct streaming, full mouse & keyboard input, and the happy computer CLI with batch execution.',
      },
    ],
  },
  multiAgent: {
    title: 'Multiple Agents. One App.',
    subtitle: 'Happy Next treats leading AI coding agents as equal first-class citizens — with live models and CLI updates from your machines.',
    claude: { name: 'Claude Code', description: 'Anthropic\'s coding agent with deep reasoning.' },
    codex: { name: 'Codex', description: 'OpenAI\'s CLI agent for code generation and review.' },
    gemini: { name: 'Gemini CLI', description: 'Google\'s AI agent for the terminal with long context.' },
    antigravity: { name: 'Antigravity', description: 'Google\'s multi-model agentic CLI (agy) over ACP.' },
    deepseek: { name: 'DeepSeek', description: 'DeepSeek Harness (dsh) with OS sandbox and 1M context.' },
    qoder: { name: 'Qoder / Qoder CN', description: 'Qoder\'s international & China CLI builds over ACP.' },
    requestLabel: 'Missing your favorite agent?',
    requestCta: 'Request support for a new agent →',
  },
  download: {
    title: 'Get the App',
    subtitle: 'Available on mobile, desktop, browser, and watch. Control your AI coding agents from anywhere.',
    web: { name: 'Web App', description: 'Open in your browser, no install needed.', cta: 'Open Web App' },
    desktop: { name: 'macOS & Windows', description: 'Native desktop apps with tray, shortcuts, and direct terminal.', cta: 'Download Desktop' },
    ios: { name: 'iOS & Watch', description: 'Download from the App Store, including the Apple Watch app.', cta: 'Open App Store' },
    android: { name: 'Android', description: 'Download the latest APK from GitHub Releases.', cta: 'Download APK' },
    availability: null,
  },
  selfHost: {
    title: 'Self-Host in One Command',
    subtitle: 'Deploy the entire stack with Docker Compose. Web app, API, voice gateway, database, and storage — all included.',
    code: 'docker-compose up -d',
  },
  openSource: {
    title: 'Free & Open Source',
    subtitle: 'MIT licensed. Built in the open. Contributions welcome.',
    cta: 'Star on GitHub',
  },
  footer: {
    product: 'Product',
    resources: 'Resources',
    links: {
      docs: 'Documentation',
      app: 'Web App',
      desktop: 'Desktop (macOS / Windows)',
      appStore: 'App Store (iOS & Watch)',
      android: 'Android APK',
      github: 'GitHub',
      contributing: 'Contributing',
      security: 'Security',
      support: 'Support',
    },
    copyright: '© 2025-2026 Happy Next Contributors. MIT License.',
  },
} as const;
