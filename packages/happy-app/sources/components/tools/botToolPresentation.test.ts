import { describe, expect, it } from 'vitest';
import type { Message } from '@/sync/typesMessage';
import {
    extractBotAskInput,
    formatBotMcpToolDisplay,
    isBotAskUserToolCall,
    resolveBotMcpToolCall,
} from './botToolPresentation';

const helpers = {
    resolveSessionLabel: (id: string) => (id === 'sess-1' ? '读取 README.md 标题（test）' : id),
    resolveMachineLabel: (id: string) => (id === 'mach-test' ? 'test' : id),
};

describe('botToolPresentation', () => {
    it('resolves direct mcp__happy__* names, bare names, and Antigravity call_mcp_tool wrappers', () => {
        const direct = resolveBotMcpToolCall({
            name: 'mcp__happy__session_control',
            input: { sessionId: 'sess-1', action: 'send', message: '跑 vitest' },
            result: [{ type: 'text', text: JSON.stringify({ ok: true, autoTurnCount: 1, maxAutoTurns: 6 }) }],
        });
        expect(direct?.toolName).toBe('session_control');
        expect(direct?.result?.autoTurnCount).toBe(1);

        const lazy = resolveBotMcpToolCall({
            name: 'call_mcp_tool',
            input: {
                ServerName: 'happy',
                ToolName: 'bot_memory',
                Arguments: { action: 'append', target: 'memory', content: '- prefer yarn' },
            },
            result: JSON.stringify({ ok: true, version: 2 }),
        });
        expect(lazy?.toolName).toBe('bot_memory');
        expect(lazy?.args.content).toBe('- prefer yarn');

        const nonHappyLazy = resolveBotMcpToolCall({
            name: 'call_mcp_tool',
            input: { ServerName: 'github', ToolName: 'bot_memory', Arguments: {} },
            result: null,
        });
        expect(nonHappyLazy).toBeNull();
    });

    it('formats human-readable Chinese titles and subtitles for all 8 Bot tools', () => {
        const ctrl = resolveBotMcpToolCall({
            name: 'session_control',
            input: { sessionId: 'sess-1', action: 'send', message: '帮我写入 bot-managed.txt' },
            result: { ok: true, autoTurnCount: 2, maxAutoTurns: 6 },
        })!;
        const disp = formatBotMcpToolDisplay(ctrl, helpers);
        expect(disp.title).toBe('下发会话指令');
        expect(disp.subtitle).toContain('读取 README.md 标题（test）');
        expect(disp.subtitle).toContain('第 2/6 轮');
        expect(disp.targetSessionId).toBe('sess-1');

        const create = resolveBotMcpToolCall({
            name: 'mcp__happy__session_create',
            input: { machineId: 'mach-test', agent: 'deepseek', directory: '/tmp/happy-bot-e2e-test' },
            result: { ok: true, sessionId: 'sess-new' },
        })!;
        const createDisp = formatBotMcpToolDisplay(create, helpers);
        expect(createDisp.title).toBe('新建会话');
        expect(createDisp.subtitle).toBe('test · deepseek · happy-bot-e2e-test');
        expect(createDisp.targetSessionId).toBe('sess-new');
    });

    it('detects bot_ask_user landmark calls and parses ask questions', () => {
        const msg: Message = {
            kind: 'tool-call',
            id: 'm1',
            localId: null,
            createdAt: 1000,
            tool: {
                name: 'call_mcp_tool',
                state: 'completed',
                createdAt: 1000,
                startedAt: 1000,
                completedAt: 1010,
                description: null,
                input: {
                    ServerName: 'happy',
                    ToolName: 'bot_ask_user',
                    Arguments: {
                        itemId: 'item-1',
                        summary: '是否批准发布？',
                        questions: [
                            {
                                id: 'q1',
                                question: '请选择发布策略',
                                options: [{ label: '灰度发布（推荐）' }, { label: '全量发布' }],
                            },
                        ],
                    },
                },
                result: { ok: true, itemId: 'item-1', eventId: 'ev-1' },
            },
            children: [],
        };

        expect(isBotAskUserToolCall(msg)).toBe(true);
        const resolved = resolveBotMcpToolCall(msg.tool)!;
        const ask = extractBotAskInput(resolved);
        expect(ask).toEqual({
            itemId: 'item-1',
            summary: '是否批准发布？',
            questions: [
                {
                    id: 'q1',
                    question: '请选择发布策略',
                    options: [{ label: '灰度发布（推荐）', description: undefined }, { label: '全量发布', description: undefined }],
                },
            ],
        });
    });
});
