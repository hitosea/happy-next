export default {
  meta: {
    title: 'Happy Next — 随时随地，操控你的 AI 编程 Agent',
    description: '在手机、桌面端、浏览器和 Apple Watch 上随时随地操控你的 AI 编程 Agent。免费、开源、端到端加密。',
  },
  nav: {
    docs: '文档',
    github: 'GitHub',
    app: '下载',
  },
  hero: {
    badge: '开源免费',
    title: '随时随地，操控你的\nAI 编程 Agent',
    subtitle: '覆盖移动端、桌面端、网页和 Apple Watch 的 AI 编程 Agent 客户端。\n端到端加密，开源，支持私有化部署。',
    supportedAgents: '现已支持 Claude Code · Codex · Gemini CLI · Antigravity · DeepSeek · Qoder（国际版 / 中国版）',
    cta: '快速开始',
    ctaSecondary: '查看源码',
  },
  howItWorks: {
    title: '三步开始使用',
    step1: {
      title: '安装 CLI',
      description: '在开发机上安装 Happy CLI 包装器。',
      code: 'npm i -g happy-next-cli',
    },
    step2: {
      title: '启动会话',
      description: '通过 happy 启动任意受支持的 Agent（happy claude、happy codex、antigravity、deepseek、qoder、qodercn、gemini）。',
      code: 'happy claude',
    },
    step3: {
      title: '连接任意设备',
      description: '用手机、桌面客户端或浏览器扫描二维码即可安全配对。',
      code: '',
    },
  },
  features: {
    title: '一站式远程掌控',
    subtitle: '远程操控与编排 AI 编程 Agent 所需的一切能力。',
    items: [
      {
        title: '多 Agent 操控',
        description: 'Claude Code、Codex、Antigravity、DeepSeek、Qoder（含中国版）与 Gemini 皆为一等公民，支持动态模型、斜杠命令（/usage、/btw、/fork、/rename）与快捷命令库。',
      },
      {
        title: '子会话与多 Agent 编排',
        description: '将任务委派为一等公民并行子会话树，支持统一 happy CLI 跨会话协作、多机 Shell 执行与端到端加密文件传输。',
      },
      {
        title: '桌面端与直连终端',
        description: '原生体验的 macOS / Windows 客户端，支持托盘常驻、签名自动更新，以及直连本机 daemon 的多标签独立终端窗口。',
      },
      {
        title: '定时任务',
        description: '端到端加密的周期（Cron）或一次性 Agent 任务，支持绑定同一会话、Git 工作树隔离、运行历史与通知策略。',
      },
      {
        title: 'Apple Watch',
        description: '在手腕上查看会话与回复，支持听写、快捷回复及权限通知直接审批，表盘复杂功能实时提示待处理会话数。',
      },
      {
        title: '实时语音助手',
        description: '基于豆包 Seeduplex 3.0 与 Seed-TTS 3.0 实时语音网关，内置 244 种音色与语言筛选、统一悬浮语音条与语音时间线。',
      },
      {
        title: '待发队列与插话',
        description: 'Agent 忙碌时自动排队，支持编辑、暂停草稿与定时发送，并可在回合进行中「插话」而不打断当前任务。',
      },
      {
        title: '代码浏览器与 Git',
        description: '随时浏览文件、查看 Diff、预览图片与离线 Mermaid 图表，直接在移动端暂存、提交或撤销更改。',
      },
      {
        title: '工作区与工具集成',
        description: '基于 Worktree 的多仓库工作流、GitHub PR 协作、DooTask 集成，以及会话级 MCP 工具选择。',
      },
      {
        title: '会话共享与 HTML 预览',
        description: '通过端到端加密邀请或公开链接共享会话，并可在应用内直接预览 /preview-html 生成的交互页面。',
      },
      {
        title: '可操作推送通知',
        description: '需要审批或任务完成时即时提醒，支持直接在通知上允许、拒绝、停止或回复。',
      },
      {
        title: '端到端加密与自托管',
        description: 'TweetNaCl 零知识加密，密钥仅存于你的设备。开源免费，一行 Docker Compose 命令即可私有化部署。',
      },
      {
        title: '移动设备工作台',
        description: '在应用中远程操控任意机器上的 Android 模拟器、iOS 模拟器与 iOS 真机——P2P/局域网直连串流、直接输入、截图，并配备 happy emulator CLI 与跨机审批规则。',
      },
      {
        title: '远程桌面（Computer Use）',
        description: '在统一的远程设备工作台中操控 macOS、Windows 与 Linux 桌面，支持 H.264/WebRTC 直连串流、完整键鼠交互，以及支持单锁多步 batch 执行的 happy computer CLI。',
      },
    ],
  },
  multiAgent: {
    title: '多款 Agent，一个应用',
    subtitle: 'Happy Next 将主流 AI 编程 Agent 视为同等的一等公民，支持直接从机器拉取最新模型并在应用内一键升级 CLI。',
    claude: { name: 'Claude Code', description: 'Anthropic 出品，擅长复杂工程与深度推理。' },
    codex: { name: 'Codex', description: 'OpenAI 命令行编程 Agent，支持代码生成与审查。' },
    gemini: { name: 'Gemini CLI', description: 'Google 终端编程 Agent，支持超长上下文。' },
    antigravity: { name: 'Antigravity', description: 'Google 多模型 Agent（agy），通过 ACP 接入。' },
    deepseek: { name: 'DeepSeek', description: 'DeepSeek Harness（dsh），支持系统沙箱与 1M 上下文。' },
    qoder: { name: 'Qoder / Qoder CN', description: '阿里 Qoder 国际版与中国版 CLI，通过 ACP 接入。' },
    requestLabel: '没有你常用的 Agent？',
    requestCta: '提交新 Agent 支持请求 →',
  },
  download: {
    title: '获取应用',
    subtitle: '覆盖移动端、桌面端、浏览器和手表，随时随地操控你的 AI 编程 Agent。',
    web: { name: 'Web 应用', description: '在浏览器中直接打开，无需安装。', cta: '打开 Web 应用' },
    desktop: { name: 'macOS & Windows', description: '原生体验桌面客户端，支持托盘、快捷键与直连终端。', cta: '下载桌面版' },
    ios: { name: 'iOS & Watch', description: '从 App Store 下载，内置 Apple Watch 伴侣应用。', cta: '打开 App Store' },
    android: { name: 'Android', description: '从 GitHub Releases 下载最新 APK。', cta: '下载 APK' },
    availability: {
      label: '地区可用性：',
      description: 'iOS 版暂未在中国大陆 App Store 上架。中国大陆用户可以使用 Web 应用或桌面客户端。',
      cta: '打开 Web 应用',
    },
  },
  selfHost: {
    title: '一行命令，私有化部署',
    subtitle: '用 Docker Compose 部署完整技术栈：Web 应用、API、语音网关、数据库与对象存储 — 全部包含。',
    code: 'docker-compose up -d',
  },
  openSource: {
    title: '免费且开源',
    subtitle: 'MIT 协议，公开构建，欢迎贡献。',
    cta: '去 GitHub 点 Star',
  },
  footer: {
    product: '产品',
    resources: '资源',
    links: {
      docs: '文档',
      app: 'Web 应用',
      desktop: '桌面客户端（macOS / Windows）',
      appStore: 'App Store（iOS & Watch）',
      android: 'Android APK',
      github: 'GitHub',
      contributing: '参与贡献',
      security: '安全',
      support: '支持',
    },
    copyright: '© 2025-2026 Happy Next Contributors. MIT License.',
  },
} as const;
