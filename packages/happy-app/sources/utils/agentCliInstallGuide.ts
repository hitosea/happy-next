import type { AgentCliStatus } from '@/sync/storageTypes';
import { AGENT_CHOICES, isAgentChoice, type AgentChoice } from '@/utils/agentChoice';

export type AgentCliInstallGuide = {
    agent: AgentChoice;
    command: string;
    isWindows: boolean;
    docsUrl: string;
};

type AgentCliInstallSpec = {
    unixCommand: string;
    windowsCommand: string;
    docsUrl: string;
};

const INSTALL_SPECS: Record<AgentChoice, AgentCliInstallSpec> = {
    claude: {
        unixCommand: 'curl -fsSL https://claude.ai/install.sh | bash',
        windowsCommand: 'irm https://claude.ai/install.ps1 | iex',
        docsUrl: 'https://docs.anthropic.com/en/docs/claude-code/getting-started',
    },
    codex: {
        unixCommand: 'npm install -g @openai/codex',
        windowsCommand: 'npm install -g @openai/codex',
        docsUrl: 'https://github.com/openai/codex',
    },
    gemini: {
        unixCommand: 'npm install -g @google/gemini-cli',
        windowsCommand: 'npm install -g @google/gemini-cli',
        docsUrl: 'https://github.com/google-gemini/gemini-cli',
    },
    antigravity: {
        unixCommand: 'curl -fsSL https://antigravity.google/cli/install.sh | bash',
        windowsCommand: 'irm https://antigravity.google/cli/install.ps1 | iex',
        docsUrl: 'https://antigravity.google/docs/getting-started',
    },
    deepseek: {
        unixCommand: 'npm install -g @deepseek-ai/dsh',
        windowsCommand: 'npm install -g @deepseek-ai/dsh',
        docsUrl: 'https://www.npmjs.com/package/@deepseek-ai/dsh',
    },
    qoder: {
        unixCommand: 'curl -fsSL https://qoder.com/install | bash',
        windowsCommand: 'irm https://qoder.com/install.ps1 | iex',
        docsUrl: 'https://qoder.com',
    },
    qodercn: {
        unixCommand: 'curl -fsSL https://qoder.com.cn/install | bash',
        windowsCommand: 'irm https://qoder.com.cn/install.ps1 | iex',
        docsUrl: 'https://qoder.com.cn',
    },
};

/**
 * Supported agent CLIs that are not installed on a machine.
 * Returns an empty list when `reported` is undefined (older daemons that do not report `agentClis`),
 * avoiding falsely marking installed CLIs as not installed.
 */
export function getUninstalledAgentClis(reported: readonly AgentCliStatus[] | undefined): AgentChoice[] {
    if (reported === undefined) return [];
    const installed = new Set<AgentChoice>();
    for (const cli of reported) {
        if (isAgentChoice(cli.agent)) installed.add(cli.agent);
    }
    return AGENT_CHOICES.filter((agent) => !installed.has(agent));
}

/** Install command and docs URL for an agent CLI, tailored to the target machine's platform. */
export function getAgentCliInstallGuide(agent: AgentChoice, platform?: string | null): AgentCliInstallGuide {
    const spec = INSTALL_SPECS[agent];
    const isWindows = platform === 'win32';
    return {
        agent,
        command: isWindows ? spec.windowsCommand : spec.unixCommand,
        isWindows,
        docsUrl: spec.docsUrl,
    };
}
