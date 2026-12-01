import { describe, it, expect, vi } from 'vitest';

vi.mock('@/text', () => ({ t: (key: string) => key }));

import { AGENT_CHOICES } from './agentChoice';
import { getAgentCliInstallGuide, getUninstalledAgentClis } from './agentCliInstallGuide';

describe('getUninstalledAgentClis', () => {
    it('returns an empty list when the daemon has not reported agentClis', () => {
        expect(getUninstalledAgentClis(undefined)).toEqual([]);
    });

    it('returns all supported agent CLIs when none are installed', () => {
        expect(getUninstalledAgentClis([])).toEqual([...AGENT_CHOICES]);
    });

    it('returns only uninstalled CLIs in canonical order and ignores unknown agents', () => {
        const result = getUninstalledAgentClis([
            { agent: 'claude', version: '2.1.0', updatable: true, state: 'idle' },
            { agent: 'antigravity', version: '1.3.0', updatable: true, state: 'idle' },
            { agent: 'unknown-future-agent', version: '0.1.0', updatable: false, state: 'idle' },
        ]);
        expect(result).toEqual(['codex', 'gemini', 'deepseek', 'qoder', 'qodercn']);
    });

    it('returns an empty list when every supported CLI is installed', () => {
        const allInstalled = AGENT_CHOICES.map((agent) => ({
            agent,
            version: '1.0.0',
            updatable: true,
            state: 'idle' as const,
        }));
        expect(getUninstalledAgentClis(allInstalled)).toEqual([]);
    });
});

describe('getAgentCliInstallGuide', () => {
    it('provides valid unix and windows commands and docs URLs for every supported CLI', () => {
        for (const agent of AGENT_CHOICES) {
            const unix = getAgentCliInstallGuide(agent, 'darwin');
            const win = getAgentCliInstallGuide(agent, 'win32');

            expect(unix.agent).toBe(agent);
            expect(unix.isWindows).toBe(false);
            expect(unix.command.length).toBeGreaterThan(0);
            expect(unix.docsUrl).toMatch(/^https:\/\//);

            expect(win.agent).toBe(agent);
            expect(win.isWindows).toBe(true);
            expect(win.command.length).toBeGreaterThan(0);
            expect(win.docsUrl).toBe(unix.docsUrl);
        }
    });

    it('switches shell installer commands for Windows machines', () => {
        expect(getAgentCliInstallGuide('claude', 'linux').command).toContain('install.sh');
        expect(getAgentCliInstallGuide('claude', 'win32').command).toContain('install.ps1');

        expect(getAgentCliInstallGuide('antigravity', 'darwin').command).toContain('antigravity.google/cli/install.sh');
        expect(getAgentCliInstallGuide('antigravity', 'win32').command).toContain('antigravity.google/cli/install.ps1');

        expect(getAgentCliInstallGuide('qoder', 'darwin').command).toContain('qoder.com/install');
        expect(getAgentCliInstallGuide('qoder', 'win32').command).toContain('qoder.com/install.ps1');

        expect(getAgentCliInstallGuide('qodercn', 'darwin').command).toContain('qoder.com.cn/install');
        expect(getAgentCliInstallGuide('qodercn', 'win32').command).toContain('qoder.com.cn/install.ps1');
    });
});
